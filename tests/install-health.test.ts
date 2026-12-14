/**
 * `src/install-health.ts` + the `intent update` bookkeeping it reads:
 * the setup check for the calling agent, the Codex hook heartbeat rule, the once-per-day
 * gate, and `last_intent_update` being recorded only when the output carried a block.
 *
 * Hermetic: `os.homedir()` is mocked to a tmpdir, `ORBITMAP_CONFIG_HOME` points at another
 * tmpdir (the CLI state lives there), installs are laid out by hand in tmpdirs. The real
 * home is never read or written; the network is mocked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

const { MARKER_START, MARKER_END, SKILLS } = await import('../src/agent-instructions.js');
const { writeEmitInstructionsHook } = await import('../src/commands/setup-agent.js');
const { readState, patchState } = await import('../src/cli-state.js');
const {
  checkInstallHealth,
  isCodexHookInactive,
  printInstallHealthNotices,
  CODEX_HOOK_INACTIVE_LINE,
  setupIncompleteLine,
} = await import('../src/install-health.js');
const { createAdapter } = await import('../src/adapters/factory.js');
const { CloudAdapter } = await import('../src/adapters/cloud.js');
const { intentUpdateCommand } = await import('../src/commands/intent.js');

let home: string;
let configHome: string;
let project: string;
const ENV_KEYS = ['ORBITMAP_CONFIG_HOME', 'XDG_CONFIG_HOME', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_HOME'];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  home = mkdtempSync(join(tmpdir(), 'orbitmap-health-home-'));
  configHome = mkdtempSync(join(tmpdir(), 'orbitmap-health-cfg-'));
  project = mkdtempSync(join(tmpdir(), 'orbitmap-health-proj-'));
  fakeHomedir.dir = home;
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;
  delete process.env['XDG_CONFIG_HOME'];
  delete process.env['CLAUDECODE'];
  delete process.env['CODEX_THREAD_ID'];
  delete process.env['CODEX_HOME'];
});

afterEach(() => {
  vi.restoreAllMocks();
  fakeHomedir.dir = '';
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of [home, configHome, project]) rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

// --- Laying out installs by hand --------------------------------------------------

function writeSkills(skillsDir: string): void {
  for (const skill of SKILLS) {
    mkdirSync(join(skillsDir, skill.name), { recursive: true });
    writeFileSync(join(skillsDir, skill.name, 'SKILL.md'), `# ${skill.name}\n`, 'utf-8');
  }
}

function writeBlock(file: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `# Mine\n\n${MARKER_START}\nbody\n${MARKER_END}\n`, 'utf-8');
}

type Part = 'skills' | 'block' | 'hook';
const ALL: Part[] = ['skills', 'block', 'hook'];

/** Claude Code at user scope: ~/.claude/{skills,CLAUDE.md,settings.json}. */
function claudeUser(parts: Part[] = ALL, root = home): void {
  if (parts.includes('skills')) writeSkills(join(root, '.claude', 'skills'));
  if (parts.includes('block')) writeBlock(join(root, '.claude', 'CLAUDE.md'));
  if (parts.includes('hook')) writeEmitInstructionsHook(join(root, '.claude', 'settings.json'));
}

/** Claude Code at project scope: <dir>/.claude/skills, <dir>/CLAUDE.md, <dir>/.claude/settings.json. */
function claudeProject(dir: string, parts: Part[] = ALL): void {
  if (parts.includes('skills')) writeSkills(join(dir, '.claude', 'skills'));
  if (parts.includes('block')) writeBlock(join(dir, 'CLAUDE.md'));
  if (parts.includes('hook')) writeEmitInstructionsHook(join(dir, '.claude', 'settings.json'));
}

/** Codex at user scope: <codexHome>/{skills,AGENTS.md,hooks.json}. */
function codexUser(codexHome: string, parts: Part[] = ALL): void {
  if (parts.includes('skills')) writeSkills(join(codexHome, 'skills'));
  if (parts.includes('block')) writeBlock(join(codexHome, 'AGENTS.md'));
  if (parts.includes('hook')) writeEmitInstructionsHook(join(codexHome, 'hooks.json'));
}

// --- checkInstallHealth -------------------------------------------------------------

describe('checkInstallHealth — missing parts per agent', () => {
  it('a complete Claude Code user install is healthy', () => {
    claudeUser();
    expect(checkInstallHealth('claude', project, home, {})).toEqual([]);
  });

  it('nothing installed: every part is missing', () => {
    expect(checkInstallHealth('claude', project, home, {})).toEqual([
      'skills',
      'instructions block',
      'hook entry',
    ]);
    expect(checkInstallHealth('codex', project, home, {})).toEqual([
      'skills',
      'instructions block',
      'hook entry',
    ]);
  });

  it.each([
    [['block', 'hook'] as Part[], ['skills']],
    [['skills', 'hook'] as Part[], ['instructions block']],
    [['skills', 'block'] as Part[], ['hook entry']],
  ])('Claude Code with only %j reports %j', (parts, expected) => {
    claudeUser(parts);
    expect(checkInstallHealth('claude', project, home, {})).toEqual(expected);
  });

  it('any one of the six SKILL.md files counts as skills present', () => {
    claudeUser(['block', 'hook']);
    const first = SKILLS[0]!.name;
    mkdirSync(join(home, '.claude', 'skills', first), { recursive: true });
    writeFileSync(join(home, '.claude', 'skills', first, 'SKILL.md'), 'x', 'utf-8');
    expect(checkInstallHealth('claude', project, home, {})).toEqual([]);
  });

  it('checks only the calling agent: a Claude install says nothing about Codex', () => {
    claudeUser();
    expect(checkInstallHealth('claude', project, home, {})).toEqual([]);
    expect(checkInstallHealth('codex', project, home, {})).toEqual([
      'skills',
      'instructions block',
      'hook entry',
    ]);
  });

  it('Codex is checked under CODEX_HOME when it is set', () => {
    const codexHome = join(home, 'custom-codex');
    codexUser(codexHome, ['skills', 'block']);
    expect(checkInstallHealth('codex', project, home, { CODEX_HOME: codexHome })).toEqual([
      'hook entry',
    ]);
    // Without CODEX_HOME the same files are invisible: ~/.codex is empty.
    expect(checkInstallHealth('codex', project, home, {})).toHaveLength(3);
  });

  it('unknown caller → nothing to check', () => {
    expect(checkInstallHealth('unknown', project, home, {})).toEqual([]);
  });
});

describe('checkInstallHealth — scope follows the block', () => {
  it('a project install carrying the block is checked at project scope, not user scope', () => {
    claudeUser(); // complete at user scope…
    claudeProject(project, ['skills', 'block']); // …but this directory reads its own copy
    expect(checkInstallHealth('claude', project, home, {})).toEqual(['hook entry']);
  });

  it('the project block is found from a subdirectory (walk-up)', () => {
    claudeProject(project);
    const sub = join(project, 'packages', 'web');
    mkdirSync(sub, { recursive: true });
    expect(checkInstallHealth('claude', sub, home, {})).toEqual([]);
  });

  it('project skills without a project block fall back to user scope', () => {
    claudeProject(project, ['skills', 'hook']);
    expect(checkInstallHealth('claude', project, home, {})).toEqual([
      'skills',
      'instructions block',
      'hook entry',
    ]);
  });

  it('cwd = home with CODEX_HOME = home: the overlapping install is checked once, as user scope', () => {
    codexUser(home);
    // As a project-scope install at `home`, `.agents/skills` and `.codex/hooks.json` would
    // read as missing — the user-scope paths are the ones Codex reads here.
    expect(checkInstallHealth('codex', home, home, { CODEX_HOME: home })).toEqual([]);
  });

  it('dedupes by realpath: CODEX_HOME through a symlink to home', () => {
    codexUser(home);
    const link = join(project, 'codex-link');
    symlinkSync(home, link);
    expect(checkInstallHealth('codex', home, home, { CODEX_HOME: link })).toEqual([]);
  });
});

// --- The hook heartbeat rule --------------------------------------------------------

describe('isCodexHookInactive', () => {
  const AT = '2026-10-09T10:00:00.000Z';
  const LATER = new Date('2026-10-09T10:03:00.000Z');

  it('codex update, no heartbeat at all, older than 2 minutes → inactive', () => {
    expect(isCodexHookInactive({ last_intent_update: { at: AT, caller: 'codex' } }, LATER)).toBe(true);
  });

  it('heartbeat written after the update → active', () => {
    const state = {
      last_intent_update: { at: AT, caller: 'codex' as const },
      hook_heartbeat: { codex: '2026-10-09T10:00:01.000Z' },
    };
    expect(isCodexHookInactive(state, LATER)).toBe(false);
  });

  it('heartbeat older than the update → inactive', () => {
    const state = {
      last_intent_update: { at: AT, caller: 'codex' as const },
      hook_heartbeat: { codex: '2026-10-08T09:00:00.000Z', claude: '2026-10-09T11:00:00.000Z' },
    };
    expect(isCodexHookInactive(state, LATER)).toBe(true);
  });

  it('within the 2-minute grace → not yet judged', () => {
    const state = { last_intent_update: { at: AT, caller: 'codex' as const } };
    expect(isCodexHookInactive(state, new Date('2026-10-09T10:01:59.000Z'))).toBe(false);
  });

  it.each(['claude', 'unknown'] as const)('last update by %s → no verdict on Codex', (caller) => {
    expect(isCodexHookInactive({ last_intent_update: { at: AT, caller } }, LATER)).toBe(false);
  });

  it('no recorded update → nothing to judge', () => {
    expect(isCodexHookInactive({}, LATER)).toBe(false);
  });
});

// --- printInstallHealthNotices (the `context` epilogue) ------------------------------

describe('printInstallHealthNotices', () => {
  const DAY1 = new Date('2026-10-09T12:00:00.000Z');
  const DAY1_LATER = new Date('2026-10-09T18:00:00.000Z');
  const DAY2 = new Date('2026-10-10T08:00:00.000Z');

  async function run(env: NodeJS.ProcessEnv, now: Date, cwd = project): Promise<string[]> {
    const lines: string[] = [];
    await printInstallHealthNotices({ env, now, cwd, homeDir: home, log: (l) => lines.push(l) });
    return lines;
  }

  it('prints the locked setup line for the calling agent, once per day', async () => {
    claudeUser(['skills']);
    const env = { CLAUDECODE: '1' };
    expect(await run(env, DAY1)).toEqual([
      '[orbitmap] OrbitMap setup for Claude Code is incomplete (missing: instructions block, hook entry). Fix: npx orbitmap setup-agent',
    ]);
    expect(readState().notified?.['setup:claude']).toBe('2026-10-09');
    expect(await run(env, DAY1_LATER)).toEqual([]);
    expect(await run(env, DAY2)).toHaveLength(1);
  });

  it('the Codex label and its own once-per-day key', async () => {
    await patchState({ notified: { 'setup:claude': '2026-10-09' } });
    expect(await run({ CODEX_THREAD_ID: 'thread-1' }, DAY1)).toEqual([
      setupIncompleteLine('codex', ['skills', 'instructions block', 'hook entry']),
    ]);
    expect(setupIncompleteLine('codex', ['skills'])).toBe(
      '[orbitmap] OrbitMap setup for Codex is incomplete (missing: skills). Fix: npx orbitmap setup-agent',
    );
    expect(readState().notified).toEqual({ 'setup:claude': '2026-10-09', 'setup:codex': '2026-10-09' });
  });

  it('unknown caller → no setup line', async () => {
    expect(await run({}, DAY1)).toEqual([]);
    expect(readState()).toEqual({});
  });

  it('a healthy install prints nothing and records nothing', async () => {
    claudeUser();
    expect(await run({ CLAUDECODE: '1' }, DAY1)).toEqual([]);
    expect(readState()).toEqual({});
  });

  it('prints the locked hook line when a Codex update left no heartbeat — once per day', async () => {
    codexUser(join(home, '.codex'));
    await patchState({ last_intent_update: { at: '2026-10-09T11:00:00.000Z', caller: 'codex' } });
    const env = { CODEX_THREAD_ID: 'thread-1' };
    expect(await run(env, DAY1)).toEqual([
      '[orbitmap] The OrbitMap hook is not active in Codex. Fix: run /hooks inside Codex and trust `orbitmap emit-instructions`.',
    ]);
    expect(CODEX_HOOK_INACTIVE_LINE).toContain('/hooks');
    expect(readState().notified?.['hook:codex']).toBe('2026-10-09');
    expect(await run(env, DAY1_LATER)).toEqual([]);
  });

  it('no hook line when the heartbeat came after the update', async () => {
    codexUser(join(home, '.codex'));
    await patchState({
      last_intent_update: { at: '2026-10-09T11:00:00.000Z', caller: 'codex' },
      hook_heartbeat: { codex: '2026-10-09T11:00:02.000Z' },
    });
    expect(await run({ CODEX_THREAD_ID: 'thread-1' }, DAY1)).toEqual([]);
  });
});

// --- intent update records last_intent_update ---------------------------------------

describe('intent update → last_intent_update', () => {
  const API_URL = 'https://test.orbitmap.ai/api/agent';
  const BLOCK = 'Instructions (phase validation):\n  IN-fff777 moved design → plan.';

  function mockUpdate(extra: Record<string, unknown>): void {
    vi.spyOn(globalThis, 'fetch').mockImplementation((async () =>
      new Response(
        JSON.stringify({
          data: {
            id: 'id-1',
            intent_number: 'fff777',
            display_number: 'IN-fff777',
            name: 'Cut onboarding time in half',
            outcome: null,
            design: null,
            plan: null,
            status: 'plan',
            workspace_id: 'w',
            orbit_id: null,
            mission_id: null,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          ...extra,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as never);
  }

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(createAdapter).mockImplementation(
      async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
    );
  });

  it('records { at, caller } when the output carried an Instructions block', async () => {
    process.env['CODEX_THREAD_ID'] = 'thread-1';
    mockUpdate({ instructions: { rule: 'phase_validation', text: BLOCK } });
    const before = Date.now();
    await intentUpdateCommand('IN-fff777', { json: false, status: 'plan' } as never);
    const recorded = readState().last_intent_update;
    expect(recorded?.caller).toBe('codex');
    expect(Date.parse(recorded!.at)).toBeGreaterThanOrEqual(before - 1000);
  });

  it('an update without an Instructions block is not recorded', async () => {
    process.env['CODEX_THREAD_ID'] = 'thread-1';
    mockUpdate({});
    await intentUpdateCommand('IN-fff777', { json: false, status: 'plan' } as never);
    expect(readState().last_intent_update).toBeUndefined();
  });

  it('--json output carries no relayable block → not recorded', async () => {
    process.env['CODEX_THREAD_ID'] = 'thread-1';
    mockUpdate({ instructions: { rule: 'phase_validation', text: BLOCK } });
    await intentUpdateCommand('IN-fff777', { json: true, status: 'plan' } as never);
    expect(readState().last_intent_update).toBeUndefined();
  });
});
