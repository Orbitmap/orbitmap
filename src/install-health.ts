/**
 * Install health for the agent driving the CLI — printed by
 * `context`, after its own output, at most once per day per check:
 *
 * - **Setup** — the calling agent's OrbitMap install (skills, instructions block, hook
 *   entry) at whichever scope carries the block. Catches a Codex the setup never saw
 *   (custom `CODEX_HOME`, installed later) and a half-removed install.
 * - **Codex hook** — `intent update` remembers when its output carried an Instructions
 *   block (`last_intent_update`), the relay hook leaves a heartbeat when it fires after one
 *   (`hook_heartbeat`). A Codex update with no heartbeat after it means the hook was never
 *   trusted in `/hooks`.
 *
 * Read-only apart from the once-per-day bookkeeping in the CLI state; no network. Every
 * line goes to stderr so `context --json` stays parseable, and nothing here can fail the
 * command.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { MARKER_END, MARKER_START_PREFIX } from './agent-instructions.js';
import { patchState, readState, type CliState } from './cli-state.js';
import {
  agentLabel,
  detectInstall,
  resolveInstallTarget,
  type SkillScope,
} from './commands/setup-agent.js';
import { detectCaller, type Caller } from './version.js';

/** One missing piece of an install, in the words the notice prints. */
export type InstallPart = 'skills' | 'instructions block' | 'hook entry';

/** How long after an `intent update` the hook gets to leave its heartbeat. */
export const HOOK_GRACE_MS = 2 * 60 * 1000;

/** The fixed hook line. */
export const CODEX_HOOK_INACTIVE_LINE =
  '[orbitmap] The OrbitMap hook is not active in Codex. Fix: run /hooks inside Codex and ' +
  'trust `orbitmap emit-instructions`.';

/** The fixed setup line. */
export function setupIncompleteLine(caller: 'claude' | 'codex', parts: readonly InstallPart[]): string {
  return (
    `[orbitmap] OrbitMap setup for ${agentLabel(caller)} is incomplete ` +
    `(missing: ${parts.join(', ')}). Fix: npx orbitmap setup-agent`
  );
}

function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function carriesBlock(file: string): boolean {
  try {
    if (!existsSync(file)) return false;
    const content = readFileSync(file, 'utf-8');
    return content.includes(MARKER_START_PREFIX) && content.includes(MARKER_END);
  } catch {
    return false;
  }
}

/**
 * The scope (and root directory) whose install the calling agent actually reads: the
 * nearest directory from `cwd` upwards whose project-scope config file carries the
 * OrbitMap block (agents inherit `CLAUDE.md` / `AGENTS.md` from parent directories), else
 * the user scope. A project candidate whose config file is the user-scope one under
 * another name (same realpath — e.g. `CODEX_HOME` pointing at the home directory and the
 * CLI run from there) is that same user install and is checked once, as user.
 */
function resolveCheckedScope(
  agent: 'claude' | 'codex',
  cwd: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): { scope: SkillScope; dir: string } {
  const userConfig = realOrResolved(resolveInstallTarget(agent, 'user', cwd, homeDir, env).configPath);

  let dir = path.resolve(cwd);
  for (;;) {
    const target = resolveInstallTarget(agent, 'project', dir, homeDir, env);
    if (carriesBlock(target.configPath) && realOrResolved(target.configPath) !== userConfig) {
      return { scope: 'project', dir };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { scope: 'user', dir: path.resolve(cwd) };
}

/**
 * What the calling agent's OrbitMap install is missing — skills (none of the six
 * `SKILL.md` files), the instructions block, the relay hook entry — at whichever scope
 * carries the block (user scope when none does). `unknown` caller → `[]`: there is no
 * agent to check for.
 */
export function checkInstallHealth(
  caller: Caller,
  cwd: string = process.cwd(),
  homeDir: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): InstallPart[] {
  if (caller !== 'claude' && caller !== 'codex') return [];

  const { scope, dir } = resolveCheckedScope(caller, cwd, homeDir, env);
  const install = detectInstall(dir, caller, scope, homeDir, env);

  const missing: InstallPart[] = [];
  if (install === null || install.skillDirs.length === 0) missing.push('skills');
  if (install === null || install.configPath === null) missing.push('instructions block');
  if (install === null || install.settingsPath === null) missing.push('hook entry');
  return missing;
}

function parseTime(value: string | undefined): number | null {
  if (value === undefined) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * True when the last `intent update` that printed an Instructions block ran in Codex, is
 * older than {@link HOOK_GRACE_MS}, and the Codex hook has left no heartbeat since it.
 * The hook fires right after the command, so a working hook's heartbeat is always newer
 * than `last_intent_update.at`.
 */
export function isCodexHookInactive(state: CliState, now: Date): boolean {
  const update = state.last_intent_update;
  if (update === undefined || update.caller !== 'codex') return false;
  const at = parseTime(update.at);
  if (at === null || now.getTime() - at < HOOK_GRACE_MS) return false;
  const heartbeat = parseTime(state.hook_heartbeat?.codex);
  return heartbeat === null || heartbeat < at;
}

/** The once-per-day key: the UTC calendar day of `now`. */
export function dayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export interface HealthCheckDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  now?: Date;
  log?: (line: string) => void;
}

/**
 * The `context` epilogue: the setup line for the calling agent (key `setup:<agent>`) and
 * the Codex hook line (key `hook:codex`), each at most once per day. Never throws.
 */
export async function printInstallHealthNotices(deps: HealthCheckDeps = {}): Promise<void> {
  try {
    const env = deps.env ?? process.env;
    const now = deps.now ?? new Date();
    const log = deps.log ?? ((line: string) => console.error(line));
    const today = dayKey(now);
    const state = readState();
    const notified = state.notified ?? {};
    const printed: Record<string, string> = {};

    const caller = detectCaller(env);
    if (caller === 'claude' || caller === 'codex') {
      const key = `setup:${caller}`;
      if (notified[key] !== today) {
        const missing = checkInstallHealth(
          caller,
          deps.cwd ?? process.cwd(),
          deps.homeDir ?? homedir(),
          env,
        );
        if (missing.length > 0) {
          log(setupIncompleteLine(caller, missing));
          printed[key] = today;
        }
      }
    }

    if (notified['hook:codex'] !== today && isCodexHookInactive(state, now)) {
      log(CODEX_HOOK_INACTIVE_LINE);
      printed['hook:codex'] = today;
    }

    if (Object.keys(printed).length > 0) await patchState({ notified: printed });
  } catch {
    // Health notices are advisory — `context` must never fail because of them.
  }
}
