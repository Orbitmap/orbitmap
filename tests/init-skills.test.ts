/**
 * `orbitmap init` — the skill installation step.
 *
 * `init` installs the OrbitMap skills as part of setup, never as a hidden second command.
 * Which agents:
 *
 *   1. `--agent <type>` — exactly that one: no question, no TTY needed.
 *   2. otherwise Claude Code AND Codex (`DEFAULT_AGENTS`) — never a question about the
 *      agent, never a guess from the directory's contents.
 *
 * One scope covers every agent installed: `--scope`, else ONE question on a TTY, else
 * `user`. Setup then ends with the no-agent notice when neither agent is on the machine.
 *
 * **Hermetic by construction**, like `tests/init-local.test.ts`: `os.homedir()` is mocked to
 * a tmpdir *and* `ORBITMAP_CONFIG_HOME` points inside it, `XDG_CONFIG_HOME` and `CODEX_HOME`
 * are cleared, agent presence is stubbed (the machine running the suite may well have
 * `claude` and `codex`), and the network is mocked. Nothing here reads or writes the
 * developer's real `~/.orbitmap`, `~/.claude` or `~/.codex`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { area, mockCloudApi } from './support/cloud-api-mock.js';
import type { AgentPresence } from '../src/agent-presence.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));
const presenceStub = vi.hoisted(() => ({ value: undefined as AgentPresence | undefined }));

vi.mock('../src/agent-presence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/agent-presence.js')>();
  return {
    ...actual,
    detectInstalledAgents: (): AgentPresence => {
      if (!presenceStub.value) throw new Error('test forgot to stub agent presence');
      return presenceStub.value;
    },
  };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand } = await import('../src/commands/init.js');
const {
  AGENT_MENU_ORDER,
  CODEX_HOOK_FOLLOW_UP,
  agentConfigFile,
  agentTypeNames,
  parseAgentType,
  setupAgentCommand,
} = await import('../src/commands/setup-agent.js');
type AgentType = import('../src/commands/setup-agent.js').AgentType;
const { credentialsPath, ORBITMAP_DIR } = await import('../src/paths.js');
const { SKILLS, MARKER_START, MARKER_END, buildSkillFile } = await import(
  '../src/agent-instructions.js'
);

const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
] as const;

const OFF = { terminal: false, desktop: false, marker: false };
const NO_AGENTS: AgentPresence = { claude: { ...OFF }, codex: { ...OFF }, cursor: { ...OFF } };
const CLAUDE_ONLY: AgentPresence = { claude: { ...OFF, terminal: true }, codex: { ...OFF }, cursor: { ...OFF } };
const CODEX_ONLY: AgentPresence = { claude: { ...OFF }, codex: { ...OFF, terminal: true }, cursor: { ...OFF } };
/** Claude Code plus Cursor's desktop app — Cursor joins the default install. */
const CLAUDE_AND_CURSOR: AgentPresence = { ...CLAUDE_ONLY, cursor: { ...OFF, desktop: true } };

const NO_AGENT_NOTICE = 'No Claude Code or Codex found on this machine.';
const SCOPE_QUESTION = 'Where should the OrbitMap skills be installed?';
const SCOPE_HINT =
  '  If OrbitMap gets in the way in a folder, run `orbitmap off` there.\n' +
  '  To keep it out of every folder by default, choose 2.';

const API_KEY = 'orbitmap_init_skills_test_key';

/** The skill files `setup-agent` installs for Claude Code. */
const SKILL_FILES = SKILLS.map((s) => join('.claude', 'skills', s.name, 'SKILL.md'));

/** The same skills at Codex's project location. */
const CODEX_SKILL_FILES = SKILLS.map((s) => join('.agents', 'skills', s.name, 'SKILL.md'));

/** Every file any agent type could write, for "nothing was installed" assertions. */
const ALL_AGENT_FILES = [
  ...new Set(AGENT_MENU_ORDER.map((a) => agentConfigFile(a))),
  '.claude',
];

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
let openStreams: Readable[];

const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;

function projectDir(): string {
  return join(home, 'project');
}

function output(): string {
  return logs.join('\n');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

/**
 * Replace `process.stdin` with a scripted stream.
 *
 * `tty: true` is what reaches the interactive branches at all — `resolveSkillAgent` keys
 * off `process.stdin.isTTY`, and the plain `Readable` used elsewhere in the suite leaves it
 * `undefined`, so every other test lands on the scripted branch.
 */
function scriptStdin(lines: string[], { tty = false }: { tty?: boolean } = {}): void {
  const stream = Readable.from([lines.map((l) => `${l}\n`).join('')]);
  if (tty) (stream as unknown as { isTTY: boolean }).isTTY = true;
  openStreams.push(stream);
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

/**
 * A stdin that is **not** a TTY and never produces a line or ends.
 *
 * This is the guard: if any scripted path ever asks a question, the
 * question never resolves and the test times out instead of silently passing.
 */
function stdinThatNeverAnswers(): void {
  const stream = new Readable({ read() { /* never pushes, never ends */ } });
  (stream as unknown as { isTTY: undefined }).isTTY = undefined;
  openStreams.push(stream);
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

/** A fresh, marker-free working directory (also `chdir`s into it). */
function freshDir(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  process.chdir(dir);
  return dir;
}

/** `path → sha256(content)` for every file under `dir`, sorted — the whole generated tree. */
function hashTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
        out.push(`${relative(dir, full).split('\\').join('/')}  ${digest}`);
      }
    }
  };
  walk(dir);
  return out.sort();
}

function expectClaudeInstalled(dir: string): void {
  for (const file of SKILL_FILES) {
    expect(existsSync(join(dir, file)), `missing ${file}`).toBe(true);
  }
  const hook = readFileSync(join(dir, 'CLAUDE.md'), 'utf-8');
  expect(hook).toContain(MARKER_START);
  expect(hook).toContain(MARKER_END);
}

/** A project-scope Codex install: `.agents/skills` + the block in `AGENTS.md`. */
function expectCodexInstalled(dir: string): void {
  for (const file of CODEX_SKILL_FILES) {
    expect(existsSync(join(dir, file)), `missing ${file}`).toBe(true);
  }
  const block = readFileSync(join(dir, 'AGENTS.md'), 'utf-8');
  expect(block).toContain(MARKER_START);
  expect(block).toContain(MARKER_END);
}

/** Both default agents installed at user scope, inside the faked home. */
function expectBothInHome(): void {
  for (const skill of SKILLS) {
    expect(existsSync(join(home, '.claude', 'skills', skill.name, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.codex', 'skills', skill.name, 'SKILL.md'))).toBe(true);
  }
  expect(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8')).toContain(MARKER_START);
  expect(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf-8')).toContain(MARKER_START);
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** No trace of the removed agent questions — the menu, the [Y/n] confirm, the skip entry. */
function expectNoAgentQuestion(): void {
  expect(output()).not.toContain('Install the OrbitMap skills for:');
  expect(output()).not.toContain('No coding agent config found');
  expect(output()).not.toContain('[0] Skip');
  expect(output()).not.toContain('[Y/n]');
  expect(output()).not.toContain('Detected');
}

/**
 * Nothing at all was installed — no agent config file, no skill directory, in the given
 * directory *or* in the (faked) home directory. The home half matters now that `user` is
 * the default scope: a skipped install must not quietly write to `~` instead.
 */
function expectNoAgentFiles(dir: string): void {
  for (const file of ALL_AGENT_FILES) {
    expect(existsSync(join(dir, file)), `unexpected ${file}`).toBe(false);
  }
  expectNothingInHome();
}

/** No OrbitMap traces in any of the personal agent config directories. */
function expectNothingInHome(): void {
  for (const dir of ['.claude', '.gemini', '.codex']) {
    expect(existsSync(join(home, dir)), `unexpected ~/${dir}`).toBe(false);
  }
}

/** A cloud API that reports one area in one workspace — enough for the skills step, which
 *  runs identically whatever the workspace layout turns out to be. */
function mockContext(entry?: { name: string; id: string }): ReturnType<typeof vi.spyOn> {
  return mockCloudApi({
    areas: entry ? [area(entry.id, { name: entry.name })] : [],
    agent: { name: 'Test Agent', slug: 'test-agent' },
  });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-init-skills-')));
  home = join(root, 'home');
  mkdirSync(projectDir(), { recursive: true });
  fakeHomedir.dir = home;
  presenceStub.value = CLAUDE_ONLY;

  originalCwd = process.cwd();
  process.chdir(projectDir());

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env['ORBITMAP_CONFIG_HOME'] = join(home, ORBITMAP_DIR);

  openStreams = [];
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  // The questions themselves go through `process.stdout.write` (readline), not `console.log`,
  // so they only show up in `output()` if this is captured too.
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array): boolean => {
    logs.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write);
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'stdin', realStdin);
  for (const stream of openStreams) stream.destroy();
  process.chdir(originalCwd);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fakeHomedir.dir = '';
  presenceStub.value = undefined;
  rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

// ── 1. `--agent <type>`: one complete install, no detection, no TTY ───────────

describe('init --agent <type> — the complete one-command install', () => {
  it('cloud (--key): installs the skills in a directory with NO marker at all', async () => {
    const dir = freshDir('cloud-agent');
    stdinThatNeverAnswers();
    mockContext({ name: 'My App', id: 'my-app' });

    await initCommand({ scope: 'project', key: API_KEY, area: 'my-app', agent: 'claude' });

    expectClaudeInstalled(dir);
    // The rest of the cloud setup still happened.
    expect(readJson(join(dir, ORBITMAP_DIR, 'config.json'))['agent']).toBe('test-agent');
    expect(readJson(credentialsPath())['agents']).toEqual({ 'test-agent': { api_key: API_KEY } });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('local (--local): installs the skills in a directory with NO marker at all', async () => {
    const dir = freshDir('local-agent');
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-local-agent'), agent: 'claude' });

    expectClaudeInstalled(dir);
    expect(existsSync(join(root, 'ws-local-agent', 'workspace.yml'))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it.each(AGENT_MENU_ORDER)('installs for exactly the requested type: %s', async (agent) => {
    const dir = freshDir(`only-${agent}`);
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, `ws-only-${agent}`), agent });

    const configFile = agentConfigFile(agent as AgentType);
    expect(readFileSync(join(dir, configFile), 'utf-8')).toContain(MARKER_START);

    // No other agent's file was created, and only Claude gets the skill directory.
    for (const other of ALL_AGENT_FILES) {
      if (other === configFile) continue;
      if (other === '.claude') {
        expect(existsSync(join(dir, '.claude'))).toBe(agent === 'claude');
        continue;
      }
      expect(existsSync(join(dir, other)), `unexpected ${other} for --agent ${agent}`).toBe(false);
    }
    if (agent === 'claude') expectClaudeInstalled(dir);
  });
});

// ── 2. An invalid `--agent` value ────────────────────────────────────────────

describe('init --agent — an unknown value fails loudly but keeps the setup', () => {
  it('cloud: reports it, exits 1, and leaves config + credentials in place', async () => {
    const dir = freshDir('bad-agent-cloud');
    stdinThatNeverAnswers();
    mockContext({ name: 'My App', id: 'my-app' });

    await initCommand({ scope: 'project', key: API_KEY, area: 'my-app', agent: 'clod' });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('unknown agent type "clod"');
    expect(output()).toContain(agentTypeNames());

    // Deliberate: a bad value on an add-on flag must NOT undo what already succeeded.
    expect(readJson(join(dir, ORBITMAP_DIR, 'config.json'))['agent']).toBe('test-agent');
    expect(readJson(credentialsPath())['agents']).toEqual({ 'test-agent': { api_key: API_KEY } });
    // …but nothing was installed on a guess either.
    expectNoAgentFiles(dir);
  });

  it('local: reports it, exits 1, and leaves the scaffolded workspace in place', async () => {
    const dir = freshDir('bad-agent-local');
    const ws = join(root, 'ws-bad-agent');
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: ws, agent: 'vscode' });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('unknown agent type "vscode"');
    expect(existsSync(join(ws, 'workspace.yml'))).toBe(true);
    expectNoAgentFiles(dir);
  });

  it('never falls back to detection when the value is bad', async () => {
    const dir = freshDir('bad-agent-detected');
    writeFileSync(join(dir, 'CLAUDE.md'), '# hand written\n', 'utf-8');
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-bad-detected'), agent: 'nope' });

    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf-8')).toBe('# hand written\n');
    expect(existsSync(join(dir, '.claude'))).toBe(false);
  });
});

// ── 3. The shared parser ─────────────────────────────────────────────────────

describe('parseAgentType — one parser for both init and setup-agent', () => {
  it('accepts every menu value', () => {
    for (const agent of AGENT_MENU_ORDER) {
      expect(parseAgentType(agent)).toBe(agent);
    }
    expect(AGENT_MENU_ORDER).toEqual(['claude', 'gemini', 'codex', 'cursor', 'windsurf', 'generic']);
  });

  it('is case-insensitive and trims surrounding whitespace', () => {
    expect(parseAgentType('CLAUDE')).toBe('claude');
    expect(parseAgentType('  Gemini  ')).toBe('gemini');
    expect(parseAgentType('\tWindSurf\n')).toBe('windsurf');
  });

  it('rejects near-misses and empty input', () => {
    for (const value of ['', '   ', 'claude-code', 'claude code', 'gpt', 'copilot', 'CLAUDE.md', '1']) {
      expect(parseAgentType(value), `expected ${JSON.stringify(value)} to be rejected`).toBeNull();
    }
  });

  it('setup-agent rejects exactly what init rejects, with the same list', async () => {
    freshDir('setup-agent-bad');
    stdinThatNeverAnswers();

    await setupAgentCommand({ scope: 'project', agent: 'clod' });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('Unknown agent type "clod"');
    expect(output()).toContain(agentTypeNames());
    expectNoAgentFiles(process.cwd());
  });
});

// ── 4. No `--agent`: Claude Code AND Codex, never a question about the agent ──

describe('init without --agent, scripted — installs both, never prompts', () => {
  it('local: both agents at user scope, and it does not hang', { timeout: 10_000 }, async () => {
    const dir = freshDir('scripted-local');
    stdinThatNeverAnswers();

    // If this ever asks a question again, the stdin above never answers and the test
    // times out — which is the whole point of the guard.
    await initCommand({ local: true, workspace: join(root, 'ws-scripted') });

    expectBothInHome();
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    expect(output()).not.toContain('Skills not installed');
    expect(output()).not.toContain(SCOPE_QUESTION);
    expectNoAgentQuestion();
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('cloud: same, and the cloud setup itself still succeeds', { timeout: 10_000 }, async () => {
    const dir = freshDir('scripted-cloud');
    stdinThatNeverAnswers();
    mockContext({ name: 'My App', id: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app' });

    expectBothInHome();
    // No Cursor on this machine (CLAUDE_ONLY) → no Cursor install.
    expect(existsSync(join(home, '.cursor'))).toBe(false);
    expectNoAgentQuestion();
    expect(existsSync(join(dir, ORBITMAP_DIR, 'config.json'))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('local: Cursor on the machine joins Claude Code and Codex, still without a question', async () => {
    freshDir('scripted-local-cursor');
    presenceStub.value = CLAUDE_AND_CURSOR;
    stdinThatNeverAnswers();

    await initCommand({ local: true, workspace: join(root, 'ws-scripted-cursor') });

    expectBothInHome();
    for (const skill of SKILLS) {
      expect(existsSync(join(home, '.cursor', 'skills', skill.name, 'SKILL.md'))).toBe(true);
    }
    expectNoAgentQuestion();
  });

  it('--agent claude with Cursor on the machine installs Claude Code only', async () => {
    const dir = freshDir('only-claude-cursor-present');
    presenceStub.value = CLAUDE_AND_CURSOR;
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-only-claude'), agent: 'claude' });

    expectClaudeInstalled(dir);
    expect(existsSync(join(dir, '.cursor'))).toBe(false);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    expectNothingInHome();
    expect(existsSync(join(home, '.cursor'))).toBe(false);
  });

  it('--scope project puts both in the project and nothing in home', async () => {
    const dir = freshDir('scripted-project');
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-scripted-project') });

    expectClaudeInstalled(dir);
    expectCodexInstalled(dir);
    expectNothingInHome();
  });

  it('what the directory already holds does not pick the agent', async () => {
    const dir = freshDir('scripted-marker');
    writeFileSync(join(dir, '.windsurfrules'), '# rules\n', 'utf-8');
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-scripted-marker') });

    // The marker file is not touched, and Claude Code + Codex are installed as everywhere.
    expect(readFileSync(join(dir, '.windsurfrules'), 'utf-8')).toBe('# rules\n');
    expectClaudeInstalled(dir);
    expectCodexInstalled(dir);
  });

  it('--agent codex installs Codex only', async () => {
    const dir = freshDir('only-codex-bare');
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-only-codex'), agent: 'codex' });

    expectCodexInstalled(dir);
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(dir, '.claude'))).toBe(false);
    expectNothingInHome();
  });
});

// ── 5. Interactive: one scope question, no agent question ────────────────────

describe('init without --agent, interactive — exactly one question: the scope', () => {
  it('asks the scope once, naming both folders, and never asks about the agent', async () => {
    const dir = freshDir('tty-one-question');
    scriptStdin(['2'], { tty: true });

    await initCommand({ local: true, workspace: join(root, 'ws-tty-one') });

    expect(count(output(), SCOPE_QUESTION)).toBe(1);
    expect(output()).toContain('Global (~/.claude and ~/.codex)');
    expectNoAgentQuestion();
    // The one answer applied to both agents.
    expectClaudeInstalled(dir);
    expectCodexInstalled(dir);
    expectNothingInHome();
  });

  it('Enter installs both globally', async () => {
    const dir = freshDir('tty-enter');
    scriptStdin([''], { tty: true });

    await initCommand({ local: true, workspace: join(root, 'ws-tty-enter') });

    expectBothInHome();
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
  });

  it('an existing .claude directory is not a [Y/n] question', async () => {
    const dir = freshDir('tty-existing-claude');
    mkdirSync(join(dir, '.claude'), { recursive: true });
    scriptStdin(['2'], { tty: true });

    await initCommand({ local: true, workspace: join(root, 'ws-tty-existing') });

    expectNoAgentQuestion();
    expectClaudeInstalled(dir);
    expectCodexInstalled(dir);
  });

  it('--agent codex names only the Codex folder in the question', async () => {
    freshDir('tty-codex-only');
    scriptStdin([''], { tty: true });

    await initCommand({ local: true, workspace: join(root, 'ws-tty-codex'), agent: 'codex' });

    expect(output()).toContain('Global (~/.codex)');
    expect(output()).not.toContain('~/.claude and');
    expect(existsSync(join(home, '.codex', 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(home, '.claude'))).toBe(false);
  });
});

// ── 6. What is on the machine decides the closing messages, never the install ─

describe('init — the no-agent notice and the Codex hook step', () => {
  it('neither agent on the machine: both are still installed, then the notice', async () => {
    freshDir('presence-none');
    presenceStub.value = NO_AGENTS;
    stdinThatNeverAnswers();

    await initCommand({ local: true, workspace: join(root, 'ws-presence-none') });

    expectBothInHome();
    expect(output()).toContain(NO_AGENT_NOTICE);
    expect(output()).toContain('https://claude.com/download');
    expect(output()).toContain('https://chatgpt.com/codex');
    expect(output()).not.toContain(CODEX_HOOK_FOLLOW_UP);
  });

  it('the Codex hook step appears only when Codex is on the machine', async () => {
    freshDir('presence-codex');
    presenceStub.value = CODEX_ONLY;
    stdinThatNeverAnswers();
    await initCommand({ local: true, workspace: join(root, 'ws-presence-codex') });
    expect(count(output(), CODEX_HOOK_FOLLOW_UP)).toBe(1);

    logs = [];
    freshDir('presence-no-codex');
    presenceStub.value = CLAUDE_ONLY;
    stdinThatNeverAnswers();
    await initCommand({ local: true, workspace: join(root, 'ws-presence-no-codex') });
    expect(output()).not.toContain(CODEX_HOOK_FOLLOW_UP);
    // The hook itself is written either way — only the message depends on presence.
    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(true);
  });

  it('--no-skills prints no notice: nothing was installed for it to point at', async () => {
    freshDir('presence-noskills');
    presenceStub.value = NO_AGENTS;
    stdinThatNeverAnswers();

    await initCommand({ local: true, workspace: join(root, 'ws-presence-noskills'), skills: false });

    expect(output()).not.toContain(NO_AGENT_NOTICE);
  });
});

// ── 7. `--no-skills` on every one of the four resolution paths ───────────────

describe('--no-skills is a complete opt-out on every path', () => {
  it('with --agent given', async () => {
    const dir = freshDir('noskills-flag');
    stdinThatNeverAnswers();

    await initCommand({
      local: true,
      workspace: join(root, 'ws-noskills-flag'),
      agent: 'claude',
      scope: 'project',
      skills: false,
    });

    expectNoAgentFiles(dir);
    expect(output()).not.toContain('Skills not installed');
  });

  it('with an agent config already in the directory', async () => {
    const dir = freshDir('noskills-detected');
    writeFileSync(join(dir, '.cursorrules'), '# cursor\n', 'utf-8');
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-noskills-detected'), skills: false });

    expect(readFileSync(join(dir, '.cursorrules'), 'utf-8')).toBe('# cursor\n');
    expect(existsSync(join(dir, '.claude'))).toBe(false);
  });

  it('interactive — not even the scope question is asked', async () => {
    const dir = freshDir('noskills-menu');
    scriptStdin(['1'], { tty: true });

    await initCommand({ local: true, workspace: join(root, 'ws-noskills-menu'), skills: false });

    expect(output()).not.toContain(SCOPE_QUESTION);
    expectNoAgentFiles(dir);
  });

  it('scripted without --agent — and no "skills not installed" nag', async () => {
    const dir = freshDir('noskills-scripted');
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-noskills-scripted'), skills: false });

    expectNoAgentFiles(dir);
    expect(output()).not.toContain('Skills not installed');
  });

  it('also opts out on the cloud path', async () => {
    const dir = freshDir('noskills-cloud');
    stdinThatNeverAnswers();
    mockContext({ name: 'My App', id: 'my-app' });

    await initCommand({ scope: 'project', key: API_KEY, area: 'my-app', agent: 'claude', skills: false });

    expectNoAgentFiles(dir);
    expect(existsSync(join(dir, ORBITMAP_DIR, 'config.json'))).toBe(true);
  });
});

// ── 8. Idempotence ──────────────────────────────────────────────────────────

describe('idempotence — "identical input leaves the tree byte-identical"', () => {
  it('bare init → bare init → bare setup-agent all agree', async () => {
    const dir = freshDir('idempotent');
    const ws = join(root, 'ws-idempotent');
    stdinThatNeverAnswers();

    // 1. From nothing at all: `init` CREATES CLAUDE.md and AGENTS.md.
    await initCommand({ scope: 'project', local: true, workspace: ws });
    expectClaudeInstalled(dir);
    expectCodexInstalled(dir);
    const afterFirst = hashTree(dir);
    expect(afterFirst.some((line) => line.startsWith('CLAUDE.md'))).toBe(true);
    expect(afterFirst.some((line) => line.startsWith('AGENTS.md'))).toBe(true);
    // One SKILL.md per skill, plus every reference file a skill ships (see SkillDef.references).
    const skillFileCount = SKILLS.reduce(
      (n, s) => n + 1 + Object.keys(s.references ?? {}).length,
      0,
    );
    expect(afterFirst.filter((line) => line.includes('.claude/skills/'))).toHaveLength(skillFileCount);
    expect(afterFirst.filter((line) => line.includes('.agents/skills/'))).toHaveLength(skillFileCount);

    // 2. A bare re-run changes nothing.
    await initCommand({ scope: 'project', local: true, workspace: ws });
    expect(hashTree(dir)).toEqual(afterFirst);

    // 3. And the command `init` subsumes writes the very same bytes.
    await setupAgentCommand({ scope: 'project' });
    expect(hashTree(dir)).toEqual(afterFirst);
  });

  it.each(AGENT_MENU_ORDER)(
    'init creating %s from nothing writes exactly what setup-agent would',
    async (agent) => {
      const viaInit = freshDir(`parity-init-${agent}`);
      stdinThatNeverAnswers();
      await initCommand({ scope: 'project', local: true, workspace: join(root, `ws-parity-${agent}`), agent });

      const viaSetup = freshDir(`parity-setup-${agent}`);
      await setupAgentCommand({ scope: 'project', agent });

      // Compare only the agent files: the local `init` also scaffolds a workspace pointer,
      // which `setup-agent` has no business writing.
      const agentOnly = (tree: string[]): string[] =>
        tree.filter((line) => !line.startsWith(`${ORBITMAP_DIR}/`) && !line.startsWith('.gitignore'));

      expect(agentOnly(hashTree(viaInit))).toEqual(agentOnly(hashTree(viaSetup)));
      expect(agentOnly(hashTree(viaSetup)).length).toBeGreaterThan(0);
    },
  );
});

// ── 8b. Multi-file skills: SKILL.md + references/* ───────────────

describe('multi-file skills — a skill is SKILL.md plus optional references/*', () => {
  it('a skill with references installs every reference file, content + trailing newline', async () => {
    const dir = freshDir('refs-install');
    stdinThatNeverAnswers();

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-refs'), agent: 'claude' });

    const withRefs = SKILLS.filter((s) => Object.keys(s.references ?? {}).length > 0);
    // The execute skill ships `references/worker-contract.md` — the case this exists for.
    expect(withRefs.map((s) => s.name)).toContain('orbitmap-execute');
    for (const skill of withRefs) {
      for (const [rel, content] of Object.entries(skill.references!)) {
        const file = join(dir, '.claude', 'skills', skill.name, ...rel.split('/'));
        expect(existsSync(file), `missing ${skill.name}/${rel}`).toBe(true);
        // The value carries no trailing newline; the installer appends exactly one.
        expect(readFileSync(file, 'utf-8')).toBe(`${content}\n`);
      }
    }
  });

  it('re-init overwrites a stale reference file', async () => {
    const dir = freshDir('refs-overwrite');
    stdinThatNeverAnswers();
    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-refs-ow'), agent: 'claude' });

    const skill = SKILLS.find((s) => Object.keys(s.references ?? {}).length > 0)!;
    const rel = Object.keys(skill.references!)[0]!;
    const file = join(dir, '.claude', 'skills', skill.name, ...rel.split('/'));
    writeFileSync(file, 'stale content from an older CLI\n', 'utf-8');
    const before = hashTree(dir);

    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-refs-ow'), agent: 'claude' });

    expect(readFileSync(file, 'utf-8')).toBe(`${skill.references![rel]!}\n`);
    expect(hashTree(dir)).not.toEqual(before);
  });

  it('a skill without references still installs exactly one file — SKILL.md, same bytes as ever', async () => {
    const dir = freshDir('refs-none');
    stdinThatNeverAnswers();
    await initCommand({ scope: 'project', local: true, workspace: join(root, 'ws-refs-none'), agent: 'claude' });

    const bare = SKILLS.find((s) => !s.references)!;
    expect(bare).toBeDefined();
    const skillDir = join(dir, '.claude', 'skills', bare.name);
    const files = hashTree(skillDir).map((line) => line.split('  ')[0]);
    expect(files).toEqual(['SKILL.md']);
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf-8')).toBe(buildSkillFile(bare));
  });
});

// ── 8. Install scope: user (default) vs project (explicit) ───────────────────

/**
 * Agent skills do NOT traverse directories: a `<cwd>/.claude/skills/` is
 * invisible to a session started in a sibling or child repository, while `CLAUDE.md` IS
 * inherited downwards. Installing at project scope would hand sub-directories a hook
 * that tells them to load skills they cannot see — worse because one workspace
 * legitimately spans several area directories and a single `init` covers only
 * one of them. The default scope is therefore `user`.
 *
 * These tests never touch the real home directory: `node:os`'s `homedir` is mocked to
 * `<tmp>/home` for the whole file (see the top of this file), and every assertion below
 * is against that fake.
 */

/** The user-scope Claude memory file, inside the faked home. */
function userClaudeMd(): string {
  return join(home, '.claude', 'CLAUDE.md');
}

/** The five user-scope skill files, inside the faked home. */
function userSkillFiles(): string[] {
  return SKILLS.map((s) => join(home, '.claude', 'skills', s.name, 'SKILL.md'));
}

describe('skill install scope', () => {
  it('defaults to user scope: skills land in ~/.claude, not in the project', async () => {
    freshDir('scope-default');
    stdinThatNeverAnswers();

    await initCommand({ local: true, workspace: join(root, 'ws-scope-default'), agent: 'claude' });

    for (const file of userSkillFiles()) {
      expect(existsSync(file), `missing ${file}`).toBe(true);
    }
    expect(existsSync(userClaudeMd())).toBe(true);
    expect(readFileSync(userClaudeMd(), 'utf-8')).toContain(MARKER_START);
  });

  it('a user-scope install writes NOTHING into the project directory except the Bash allowlist entry', async () => {
    const dir = freshDir('scope-user-clean');
    stdinThatNeverAnswers();

    await initCommand({
      local: true,
      workspace: join(root, 'ws-scope-user-clean'),
      agent: 'claude',
      scope: 'user',
    });

    // The local workspace pointer is `init`'s own business; no *agent* config file, and no
    // skills directory, may appear in the project.
    for (const file of ALL_AGENT_FILES) {
      if (file === '.claude') continue;
      expect(existsSync(join(dir, file)), `unexpected ${file} in the project`).toBe(false);
    }
    expect(existsSync(join(dir, '.claude', 'skills'))).toBe(false);
    // Claude Code's permissions are project-scoped only, so the Bash allowlist entry still
    // lands here even though skills and the hook went to the user scope.
    expect(readJson(join(dir, '.claude', 'settings.json'))).toEqual({
      permissions: { allow: ['Bash(orbitmap *)'] },
    });
  });

  it('--scope project keeps everything in the project and leaves home untouched', async () => {
    const dir = freshDir('scope-project');
    stdinThatNeverAnswers();

    await initCommand({
      local: true,
      workspace: join(root, 'ws-scope-project'),
      agent: 'claude',
      scope: 'project',
    });

    expectClaudeInstalled(dir);
    expectNothingInHome();
  });

  it.each(['windsurf', 'generic'] as const)(
    '%s has no user-level location — falls back to project, and says so',
    async (agent) => {
      const dir = freshDir(`scope-fallback-${agent}`);

      await setupAgentCommand({ agent, scope: 'user' });

      expect(existsSync(join(dir, agentConfigFile(agent)))).toBe(true);
      expectNothingInHome();
      expect(output()).toContain('no personal (user-level) instructions file');
    },
  );

  it('an unknown --scope is reported, exits 1, and installs nothing', async () => {
    const dir = freshDir('scope-bad');
    stdinThatNeverAnswers();

    await initCommand({
      local: true,
      workspace: join(root, 'ws-scope-bad'),
      agent: 'claude',
      scope: 'global',
    });

    expect(process.exitCode).toBe(1);
    expectNoAgentFiles(dir);
  });
});

// ── 9. Idempotence of the user-scope install ─────────────────────────────────

describe('user-scope install is idempotent and does not clobber', () => {
  it('re-running leaves ~/.claude and ~/.codex byte-identical', async () => {
    const homeTrees = (): string[][] => [hashTree(join(home, '.claude')), hashTree(join(home, '.codex'))];

    freshDir('scope-idem-a');
    stdinThatNeverAnswers();
    await setupAgentCommand({});
    const first = homeTrees();

    freshDir('scope-idem-b');
    stdinThatNeverAnswers();
    await setupAgentCommand({});
    const second = homeTrees();

    expect(second).toEqual(first);
    expect(first[0]!.length).toBeGreaterThan(0);
    expect(first[1]!.length).toBeGreaterThan(0);
  });

  it('preserves a hand-written ~/.claude/CLAUDE.md and never duplicates the block', async () => {
    freshDir('scope-idem-existing');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(userClaudeMd(), '# My personal memory\n\nPersonal notes.\n', 'utf-8');

    await setupAgentCommand({ agent: 'claude' });
    const first = readFileSync(userClaudeMd(), 'utf-8');
    expect(first).toContain('Personal notes.');
    expect(first.split(MARKER_START)).toHaveLength(2);

    await setupAgentCommand({ agent: 'claude' });
    const second = readFileSync(userClaudeMd(), 'utf-8');
    expect(second).toEqual(first);
    expect(second.split(MARKER_START)).toHaveLength(2);
    expect(second).toContain(MARKER_END);
  });

  it('does not touch unrelated files already in ~/.claude', async () => {
    freshDir('scope-idem-unrelated');
    mkdirSync(join(home, '.claude', 'skills', 'my-own-skill'), { recursive: true });
    const mine = join(home, '.claude', 'skills', 'my-own-skill', 'SKILL.md');
    writeFileSync(mine, 'my own skill\n', 'utf-8');
    const settings = join(home, '.claude', 'settings.json');
    writeFileSync(settings, '{"theme":"dark"}', 'utf-8');

    await setupAgentCommand({ agent: 'claude' });

    expect(readFileSync(mine, 'utf-8')).toBe('my own skill\n');
    // settings.json is not left untouched — setup-agent appends the
    // emit-instructions hook entry there. Unrelated keys must
    // survive verbatim; our entry is the only addition.
    const written = JSON.parse(readFileSync(settings, 'utf-8'));
    expect(written.theme).toBe('dark');
    expect(JSON.stringify(written.hooks?.PostToolUse ?? [])).toContain('orbitmap emit-instructions');
  });
});

// ── 10. The hook never outlives the skills' visibility ───────────────────────

describe('hook / skill scope consistency', () => {

  it('the hook and the skills always land in the same scope', async () => {
    // project: both here, neither in home
    const dir = freshDir('hook-same-scope');
    await setupAgentCommand({ agent: 'claude', scope: 'project' });
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(true);
    expectNothingInHome();

    // user: both in home, neither here
    const dir2 = freshDir('hook-same-scope-user');
    await setupAgentCommand({ agent: 'claude', scope: 'user' });
    expect(existsSync(userClaudeMd())).toBe(true);
    expect(existsSync(join(home, '.claude', 'skills', 'orbitmap', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(dir2, 'CLAUDE.md'))).toBe(false);
  });
});

// ── 10b. `init` ASKS where the skills go ─────────────────────────────────────

/**
 * Installing into `~` is a real side effect outside the project, so onboarding must not
 * make that choice silently. Interactively, `init` asks — recommending global, since that
 * is the option that actually fixes skills invisible from sibling directories — but project is one keystroke away.
 * An explicit `--scope` is never prompted over, and a scripted run never asks at all.
 */
describe('init asks which scope, interactively', () => {
  /** Answer the scope question — the only one there is. */
  function answer(lines: string[]): void {
    scriptStdin(lines, { tty: true });
  }

  it('shows the question with both options and their consequences', async () => {
    freshDir('ask-scope-shown');
    answer(['1']);

    await initCommand({ local: true, workspace: join(root, 'ws-ask-shown') });

    expect(output()).toContain('Where should the OrbitMap skills be installed?');
    expect(output()).toContain('every session and subagent sees the skills, in any directory');
    expect(output()).toContain('writes into your home directory');
    expect(output()).toContain('only sessions started in this directory can load the skills');
    expect(output()).toContain(SCOPE_HINT);
    // One empty line separates option 2 from the hint.
    expect(output()).toContain('can load the skills\n\n' + SCOPE_HINT);
  });

  it('empty input takes the recommended global default', async () => {
    const dir = freshDir('ask-scope-enter');
    answer(['']); // Enter = global

    await initCommand({ local: true, workspace: join(root, 'ws-ask-enter') });

    expectBothInHome();
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
  });

  it('answering 2 installs at project scope instead', async () => {
    const dir = freshDir('ask-scope-two');
    answer(['2']);

    await initCommand({ local: true, workspace: join(root, 'ws-ask-two') });

    expectClaudeInstalled(dir);
    expectCodexInstalled(dir);
    expectNothingInHome();
  });

  it('accepts the word "project" as well as the number', async () => {
    const dir = freshDir('ask-scope-word');
    answer(['project']);

    await initCommand({ local: true, workspace: join(root, 'ws-ask-word') });

    expectClaudeInstalled(dir);
    expectNothingInHome();
  });

  it('re-asks on an unusable answer rather than guessing', async () => {
    const dir = freshDir('ask-scope-retry');
    answer(['sideways', '2']);

    await initCommand({ local: true, workspace: join(root, 'ws-ask-retry') });

    expect(output()).toContain('Please enter 1 or 2.');
    expectClaudeInstalled(dir);
  });

  it('an explicit --scope suppresses the question entirely', async () => {
    const dir = freshDir('ask-scope-explicit');
    answer([]); // a TTY, but no question may be asked at all

    await initCommand({
      local: true,
      workspace: join(root, 'ws-ask-explicit'),
      scope: 'project',
    });

    expect(output()).not.toContain('Where should the OrbitMap skills be installed?');
    expectClaudeInstalled(dir);
    expectNothingInHome();
  });

  it('--agent plus --scope is fully non-interactive', async () => {
    const dir = freshDir('ask-scope-both-flags');
    stdinThatNeverAnswers();

    await initCommand({
      local: true,
      workspace: join(root, 'ws-ask-both'),
      agent: 'claude',
      scope: 'project',
    });

    expect(output()).not.toContain('Where should the OrbitMap skills be installed?');
    expectClaudeInstalled(dir);
  });

  it('never asks without a TTY, and says which scope it used', { timeout: 10_000 }, async () => {
    freshDir('ask-scope-scripted');
    stdinThatNeverAnswers();

    await initCommand({ local: true, workspace: join(root, 'ws-ask-scripted'), agent: 'claude' });

    expect(output()).not.toContain('Where should the OrbitMap skills be installed?');
    // A scripted run must never be silent about having written to the home directory.
    expect(output()).toContain('Installed at user scope');
    for (const file of userSkillFiles()) expect(existsSync(file)).toBe(true);
  });
});

// ── 11. Migrating off an older project-scope install ─────────────────────────

/**
 * The upgrade hazard of moving the default to user scope: someone who ran the old `init`
 * ends up with skills in BOTH `./.claude/skills/` and `~/.claude/skills/`, and the
 * project copy silently WINS in that directory — so the upgrade would leave them running
 * stale skill text with no signal at all.
 *
 * A user-scope install therefore detects the leftover and says so. Interactive: offers to
 * remove it, default yes. Non-interactive: removes nothing, names the paths and the fix.
 * Removal only ever touches the five skill dirs this CLI wrote and its own marker block.
 */
describe('user-scope install detects an older project-scope install', () => {
  /** Put a real project-scope install in `dir` (the pre-upgrade state). */
  async function givenProjectInstall(dir: string): Promise<void> {
    await setupAgentCommand({ agent: 'claude', scope: 'project' });
    expectClaudeInstalled(dir);
  }

  it('warns, names the exact paths, and deletes nothing when non-interactive', async () => {
    const dir = freshDir('stale-scripted');
    await givenProjectInstall(dir);
    stdinThatNeverAnswers();
    logs = [];

    await setupAgentCommand({ agent: 'claude', scope: 'user' });

    expect(output()).toContain('older PROJECT-scope install');
    expect(output()).toContain(join('.claude', 'skills', 'orbitmap'));
    expect(output()).toContain('CLAUDE.md');
    expect(output()).toContain('--clean-project');
    // Nothing removed.
    expectClaudeInstalled(dir);
  });

  it('interactive: offers removal, defaults to yes, and cleans up on Enter', async () => {
    const dir = freshDir('stale-tty-yes');
    await givenProjectInstall(dir);
    scriptStdin([''], { tty: true });
    logs = [];

    await setupAgentCommand({ agent: 'claude', scope: 'user' });

    for (const file of SKILL_FILES) {
      expect(existsSync(join(dir, file)), `${file} should be gone`).toBe(false);
    }
    // The hook block was the whole file, so the file this CLI created goes too.
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
    // The user-scope install is intact.
    for (const file of userSkillFiles()) expect(existsSync(file)).toBe(true);
  });

  it('interactive: n keeps everything and says the project copy still wins', async () => {
    const dir = freshDir('stale-tty-no');
    await givenProjectInstall(dir);
    scriptStdin(['n'], { tty: true });
    logs = [];

    await setupAgentCommand({ agent: 'claude', scope: 'user' });

    expectClaudeInstalled(dir);
    expect(output()).toContain('keep loading the project-level copy');
  });

  it('--clean-project removes it without a TTY and without asking', async () => {
    const dir = freshDir('stale-clean-flag');
    await givenProjectInstall(dir);
    stdinThatNeverAnswers();

    await setupAgentCommand({ agent: 'claude', scope: 'user', cleanProject: true });

    for (const file of SKILL_FILES) {
      expect(existsSync(join(dir, file)), `${file} should be gone`).toBe(false);
    }
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
  });

  it("cleanup spares the user's own skill and their own .claude files", async () => {
    const dir = freshDir('stale-spares-own');
    await givenProjectInstall(dir);

    const ownSkill = join(dir, '.claude', 'skills', 'my-own-skill', 'SKILL.md');
    mkdirSync(join(dir, '.claude', 'skills', 'my-own-skill'), { recursive: true });
    writeFileSync(ownSkill, 'my own project skill\n', 'utf-8');
    const settings = join(dir, '.claude', 'settings.json');
    writeFileSync(settings, '{"theme":"dark"}', 'utf-8');

    stdinThatNeverAnswers();
    await setupAgentCommand({ agent: 'claude', scope: 'user', cleanProject: true });

    // Ours gone…
    for (const file of SKILL_FILES) expect(existsSync(join(dir, file))).toBe(false);
    // …theirs untouched, and `.claude` itself survives because it is not empty. The Bash
    // allowlist entry is added regardless of scope, beside the user's own key —
    // this `setupAgentCommand` call is itself a real user-scope install, not just a cleanup.
    expect(readFileSync(ownSkill, 'utf-8')).toBe('my own project skill\n');
    expect(readJson(settings)).toEqual({
      theme: 'dark',
      permissions: { allow: ['Bash(orbitmap *)'] },
    });
    expect(existsSync(join(dir, '.claude', 'skills'))).toBe(true);
  });

  it('cleanup strips only our block from a CLAUDE.md that has other content', async () => {
    const dir = freshDir('stale-spares-md');
    writeFileSync(join(dir, 'CLAUDE.md'), '# House rules\n\nAlways run the tests.\n', 'utf-8');
    await givenProjectInstall(dir);
    stdinThatNeverAnswers();

    await setupAgentCommand({ agent: 'claude', scope: 'user', cleanProject: true });

    const kept = readFileSync(join(dir, 'CLAUDE.md'), 'utf-8');
    expect(kept).toContain('Always run the tests.');
    expect(kept).not.toContain(MARKER_START);
    expect(kept).not.toContain(MARKER_END);
  });

  it('says nothing when there is no project-scope install to migrate off', async () => {
    freshDir('stale-none');
    stdinThatNeverAnswers();

    await setupAgentCommand({ agent: 'claude', scope: 'user' });

    expect(output()).not.toContain('older PROJECT-scope install');
  });

  it('a project-scope install is never treated as stale by itself', async () => {
    const dir = freshDir('stale-not-self');
    await givenProjectInstall(dir);
    logs = [];

    await setupAgentCommand({ agent: 'claude', scope: 'project' });

    expect(output()).not.toContain('older PROJECT-scope install');
    expectClaudeInstalled(dir);
  });

  it('init reports the leftover too, but never removes it unprompted', async () => {
    const dir = freshDir('stale-via-init');
    await givenProjectInstall(dir);
    stdinThatNeverAnswers();
    logs = [];

    await initCommand({ local: true, workspace: join(root, 'ws-stale-init'), agent: 'claude' });

    expect(output()).toContain('older PROJECT-scope install');
    expectClaudeInstalled(dir);
  });
});
