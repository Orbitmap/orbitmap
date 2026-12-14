/**
 * `orbitmap emit-instructions` — the hook heartbeat.
 *
 * Codex ignores the hook entry's `if` filter, so the relay runs after every Codex Bash
 * call and its Bash `tool_response` shape is unverified. The heartbeat therefore keys on
 * the payload's `tool_input` naming `orbitmap intent update` — not on a relayed block —
 * and the agent comes from `transcript_path` (resolved Codex home → codex, `~/.claude` →
 * claude), with `turn_id` (Codex-only) as the fallback. Nothing else touches the state.
 *
 * Hermetic: `os.homedir()` is mocked to a tmpdir and `ORBITMAP_CONFIG_HOME` points at
 * another; homes are also injected through the command's deps.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { emitInstructionsCommand, heartbeatAgent } = await import(
  '../src/commands/emit-instructions.js'
);
const { readState, stateWritePath } = await import('../src/cli-state.js');

const NOW = new Date('2026-10-09T10:00:00.000Z');
const STDOUT_WITH_BLOCK =
  'Intent updated: X [IN-1] (plan)\n\nInstructions (phase validation):\n  Validate the phase.';

let home: string;
let configHome: string;
const savedEnv = {
  ORBITMAP_CONFIG_HOME: process.env['ORBITMAP_CONFIG_HOME'],
  XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbitmap-hb-home-'));
  configHome = mkdtempSync(join(tmpdir(), 'orbitmap-hb-cfg-'));
  fakeHomedir.dir = home;
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;
  delete process.env['XDG_CONFIG_HOME'];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  fakeHomedir.dir = '';
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(configHome, { recursive: true, force: true });
});

function run(payload: Record<string, unknown>, env: NodeJS.ProcessEnv = {}): Promise<void> {
  return emitInstructionsCommand(Readable.from([JSON.stringify(payload)]), {
    env,
    homeDir: home,
    now: () => NOW,
  });
}

const claudePayload = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  transcript_path: join(home, '.claude', 'projects', 'p', 'session.jsonl'),
  tool_input: { command: 'orbitmap intent update IN-1 --status plan' },
  tool_response: { stdout: STDOUT_WITH_BLOCK, stderr: '' },
  ...extra,
});

const codexPayload = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  turn_id: 'turn-1',
  transcript_path: join(home, '.codex', 'sessions', '2026', '10', '09', 'rollout-x.jsonl'),
  tool_input: { command: ['bash', '-lc', 'orbitmap intent update IN-1 --status plan'] },
  tool_response: 'whatever shape',
  ...extra,
});

describe('emit-instructions heartbeat — per agent', () => {
  it('Claude Code: transcript under ~/.claude → hook_heartbeat.claude', async () => {
    await run(claudePayload());
    expect(readState().hook_heartbeat).toEqual({ claude: NOW.toISOString() });
  });

  it('Codex: transcript under ~/.codex → hook_heartbeat.codex, whatever tool_response is', async () => {
    await run(codexPayload({ turn_id: undefined }));
    expect(readState().hook_heartbeat).toEqual({ codex: NOW.toISOString() });
  });

  it('Codex: transcript under a custom CODEX_HOME', async () => {
    const codexHome = join(home, 'elsewhere');
    await run(
      codexPayload({ turn_id: undefined, transcript_path: join(codexHome, 'sessions', 'r.jsonl') }),
      { CODEX_HOME: codexHome },
    );
    expect(readState().hook_heartbeat).toEqual({ codex: NOW.toISOString() });
  });

  it('Codex: null transcript_path, turn_id present → codex', async () => {
    await run(codexPayload({ transcript_path: null }));
    expect(readState().hook_heartbeat).toEqual({ codex: NOW.toISOString() });
  });

  it('keeps the other agent\'s heartbeat', async () => {
    await run(claudePayload());
    await run(codexPayload());
    expect(readState().hook_heartbeat).toEqual({
      claude: NOW.toISOString(),
      codex: NOW.toISOString(),
    });
  });

  it('writes even when no block was relayed (Codex output shape unknown)', async () => {
    await run(codexPayload({ tool_response: { unexpected: true } }));
    expect(readState().hook_heartbeat?.codex).toBe(NOW.toISOString());
  });

  it('accepts tool_input as a plain string', async () => {
    await run(claudePayload({ tool_input: 'npx orbitmap intent update IN-1 --status build' }));
    expect(readState().hook_heartbeat?.claude).toBe(NOW.toISOString());
  });
});

describe('emit-instructions heartbeat — no write', () => {
  it.each([
    ['a different command', { tool_input: { command: 'orbitmap task update TS-1 --status done' } }],
    ['ls', { tool_input: { command: 'ls -la' } }],
    ['no tool_input', { tool_input: undefined }],
  ])('%s → state file untouched', async (_label, extra) => {
    await run(claudePayload(extra));
    await run(codexPayload(extra));
    expect(existsSync(stateWritePath())).toBe(false);
  });

  it('transcript outside both homes and no turn_id → no write (never a guess)', async () => {
    await run(claudePayload({ transcript_path: '/somewhere/else/session.jsonl' }));
    await run(claudePayload({ transcript_path: null }));
    await run(claudePayload({ transcript_path: 'relative/session.jsonl' }));
    expect(existsSync(stateWritePath())).toBe(false);
  });

  it('malformed JSON → silent, no write', async () => {
    await emitInstructionsCommand(Readable.from(['{ nope']), { homeDir: home, env: {} });
    expect(existsSync(stateWritePath())).toBe(false);
  });

  it('the relay still prints when the heartbeat is written', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
    await run(claudePayload());
    expect(logs).toHaveLength(1);
    expect(readState().hook_heartbeat?.claude).toBe(NOW.toISOString());
  });
});

describe('heartbeatAgent', () => {
  it('a transcript under ~/.claude wins over a stray turn_id', () => {
    expect(
      heartbeatAgent(
        { transcript_path: join(home, '.claude', 's.jsonl'), turn_id: 't' },
        { env: {}, homeDir: home },
      ),
    ).toBe('claude');
  });

  it('a path that merely starts with the home prefix is not under it', () => {
    expect(
      heartbeatAgent({ transcript_path: `${join(home, '.claude')}-backup/s.jsonl` }, { env: {}, homeDir: home }),
    ).toBeNull();
  });
});
