/**
 * `orbitmap emit-instructions` — the hook relay.
 *
 * Reads a Claude Code or Codex hook payload (JSON) on stdin, lifts an Instructions block
 * out of the tool's output — `tool_response.stdout` (Claude Code), or `tool_response`
 * as a plain string or `tool_response.output` (Codex, whose Bash `tool_response` shape is
 * unverified) — (marker contract pinned by tests/intent-instructions.test.ts:
 * header `/^Instructions \(/` at column 0, body lines indented two spaces, interior
 * blank lines allowed) and re-emits it as hook `additionalContext` so it lands at
 * instruction tier instead of data tier.
 *
 * Deliberately dumb: no network, no adapter, and the only OrbitMap knowledge is which
 * invocation it relays for (below) — a new producer of the marker must be added to that
 * check. The command runs on every matching Bash call, so it must do no work beyond
 * parse → grep → print. On any problem (malformed JSON, missing fields, no block) it exits 0 silently:
 * a hook that throws is worse than one that says nothing.
 *
 * One side job: a hook HEARTBEAT, so `context` can tell a Codex
 * user whose hook was never trusted. Codex ignores the hook entry's `if` filter and runs
 * this after every Bash call, so the hot path stays parse → grep → print: the state file is
 * touched only when the payload's `tool_input` names `orbitmap intent update`.
 *
 * The relay itself is gated on the payload too. Because Codex skips the `if` filter, the
 * hook also sees `cat`, `grep` and any other Bash call whose output may hold text someone
 * else wrote; a block is re-emitted only when `tool_input` is a single plain
 * `orbitmap intent update …` invocation — the command the hook is registered for — with no
 * second command chained, piped or substituted into it.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { resolveCodexHome } from '../agent-presence.js';
import { patchState } from '../cli-state.js';

/**
 * Extracts the Instructions block from a tool's stdout, or null when there is none.
 *
 * Rule: the block starts at the first line matching /^Instructions \(/ and extends over
 * every following line that begins with two spaces. A blank line is part of the block
 * only when a later two-space-indented line follows it before the block ends (interior
 * blank lines belong to the body); the block ends at the first line that is neither
 * blank nor two-space-indented, and a trailing run of blank lines is excluded.
 */
export function extractInstructionsBlock(stdout: string): string | null {
  const lines = stdout.split('\n');
  const start = lines.findIndex((line) => /^Instructions \(/.test(line));
  if (start === -1) return null;

  let end = start + 1; // exclusive index just past the last confirmed block line
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('  ')) {
      end = i + 1; // confirms this line and any blank run before it
    } else if (line !== '') {
      break; // neither blank nor indented — the block is over
    }
    // blank line: tentatively skipped; included only if a later indented line confirms it
  }
  return lines.slice(start, end).join('\n');
}

async function readStream(input: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The tool's output text, whichever shape the agent sent: Claude Code's
 * `{ stdout }`, or — for Codex, whose Bash `tool_response` is typed "any" in its schema —
 * a plain string or `{ output }`. `null` for anything else.
 */
function toolOutput(toolResponse: unknown): string | null {
  if (typeof toolResponse === 'string') return toolResponse;
  if (typeof toolResponse !== 'object' || toolResponse === null) return null;
  const record = toolResponse as { stdout?: unknown; output?: unknown };
  if (typeof record.stdout === 'string') return record.stdout;
  if (typeof record.output === 'string') return record.output;
  return null;
}

/**
 * The shell command text of a Bash `tool_input`: a plain string, `{ command: string }`
 * (Claude Code), or `{ command: string[] }` (Codex) — `[shell, '-c'|'-lc', script]` gives the
 * script, any other array its arguments joined by spaces. `null` for anything else.
 */
function toolCommand(toolInput: unknown): string | null {
  if (typeof toolInput === 'string') return toolInput;
  if (typeof toolInput !== 'object' || toolInput === null) return null;
  const command = (toolInput as { command?: unknown }).command;
  if (typeof command === 'string') return command;
  if (!Array.isArray(command) || !command.every((part) => typeof part === 'string')) return null;
  const parts = command as string[];
  if (parts.length === 3 && /^-l?c$/.test(parts[1]!)) return parts[2]!;
  return parts.join(' ');
}

/**
 * The relayed invocation: `orbitmap` (optionally through `npx`, with or without a version such as
 * `orbitmap@latest`, and after `ORBITMAP_*=value` assignments only: any other variable, such as
 * `PATH`, could swap the program), any global flags, then
 * `intent update` — what the hook entry's `if` filter (`Bash(orbitmap intent update *)`) names.
 */
const RELAY_COMMAND_RE = /^\s*(?:ORBITMAP_[A-Z0-9_]*=[\w.,:\/@-]*\s+)*(?:npx\s+(?:(?:-y|--yes)\s+)?)?orbitmap(?:@[\w.-]+)?(?:\s+--?[\w-]+(?:[=\s][^\s-]\S*)?)*\s+intent\s+update(?:\s|$)/;

/**
 * True when `command` runs exactly one program: outside quotes it holds no `;`, `&`, `|`,
 * `<`, `>`, newline or backtick, and nowhere a `$(` substitution or a `$'…'` string. A standalone `2>&1` is
 * allowed — it only merges the same command's stderr.
 */
function isSingleCommand(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '`' || (ch === '$' && command[i + 1] === '(')) return false;
    // `$'…'` (ANSI-C quoting) has its own escape rules: a `\'` inside it does not end the string.
    if (ch === '$' && command[i + 1] === "'") return false;
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (
      command.startsWith('2>&1', i) &&
      /\s/.test(command[i - 1] ?? '') &&
      /^(?:\s|$)/.test(command.slice(i + 4, i + 5))
    ) {
      i += 3;
      continue;
    }
    if (/[;&|<>\n\r]/.test(ch)) return false;
  }
  return quote === null;
}

/** True when the Bash call this hook follows is one the relay is registered for. */
export function isRelayedInvocation(toolInput: unknown): boolean {
  const command = toolCommand(toolInput);
  return command !== null && RELAY_COMMAND_RE.test(command) && isSingleCommand(command);
}

/** The command whose hook firing counts as a heartbeat — what the hook entry exists for. */
const HEARTBEAT_COMMAND = 'orbitmap intent update';

export interface HeartbeatDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => Date;
}

function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isUnder(file: string, dir: string): boolean {
  const candidates = [
    [path.resolve(file), path.resolve(dir)],
    [realOrResolved(file), realOrResolved(dir)],
  ];
  return candidates.some(([f, d]) => {
    const rel = path.relative(d, f);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

/**
 * Which agent sent this payload: a `transcript_path` under the resolved Codex home →
 * `codex`, under `~/.claude` → `claude`; failing both, a `turn_id` (Codex's PostToolUse
 * schema requires it, Claude Code sends none) → `codex`. Anything else → `null`, and no
 * heartbeat is written: a guess would hide a dead hook. Codex may send a `null`
 * `transcript_path` (in-memory thread), which is why `turn_id` counts too.
 */
export function heartbeatAgent(
  payload: { transcript_path?: unknown; turn_id?: unknown },
  deps: HeartbeatDeps = {},
): 'claude' | 'codex' | null {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const transcript = payload.transcript_path;
  if (typeof transcript === 'string' && transcript !== '' && path.isAbsolute(transcript)) {
    if (isUnder(transcript, resolveCodexHome(env, home))) return 'codex';
    if (isUnder(transcript, path.join(home, '.claude'))) return 'claude';
  }
  if (payload.turn_id !== undefined && payload.turn_id !== null) return 'codex';
  return null;
}

/**
 * Record `hook_heartbeat[agent] = now` when this hook run followed an `orbitmap intent
 * update` call (the payload's `tool_input`, in whatever shape the agent sent it, names the
 * command). No throttle: one small atomic write per intent update.
 */
async function recordHeartbeat(
  payload: { tool_input?: unknown; transcript_path?: unknown; turn_id?: unknown },
  deps: HeartbeatDeps,
): Promise<void> {
  if (payload.tool_input === undefined) return;
  const input =
    typeof payload.tool_input === 'string' ? payload.tool_input : JSON.stringify(payload.tool_input);
  if (typeof input !== 'string' || !input.includes(HEARTBEAT_COMMAND)) return;

  const agent = heartbeatAgent(payload, deps);
  if (agent === null) return;
  const now = (deps.now ?? (() => new Date()))();
  await patchState({ hook_heartbeat: { [agent]: now.toISOString() } });
}

export async function emitInstructionsCommand(
  input: NodeJS.ReadableStream = process.stdin,
  deps: HeartbeatDeps = {},
): Promise<void> {
  let payload: {
    hook_event_name?: unknown;
    tool_response?: unknown;
    tool_input?: unknown;
    transcript_path?: unknown;
    turn_id?: unknown;
  };
  try {
    const parsed = JSON.parse(await readStream(input)) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return;
    payload = parsed as typeof payload;
  } catch {
    return; // Silent by design — never break the hook chain. Exit code stays 0.
  }

  try {
    const eventName = payload.hook_event_name;
    const stdout = toolOutput(payload.tool_response);
    if (
      typeof eventName === 'string' &&
      stdout !== null &&
      stdout !== '' &&
      isRelayedInvocation(payload.tool_input)
    ) {
      const block = extractInstructionsBlock(stdout);
      if (block !== null) {
        console.log(
          JSON.stringify({
            hookSpecificOutput: { hookEventName: eventName, additionalContext: block },
          }),
        );
      }
    }
  } catch {
    // Silent by design.
  }

  try {
    await recordHeartbeat(payload, deps);
  } catch {
    // A heartbeat that cannot be written only means `context` may warn once — never fail.
  }
}
