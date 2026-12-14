/**
 * `orbitmap setup-agent` without `--agent` — no picker.
 *
 * The command never guesses an agent from the directory and shows no agent menu: a bare
 * `setup-agent` installs
 * the OrbitMap skills for Claude Code AND Codex (`DEFAULT_AGENTS`), plus Cursor when Cursor is
 * on the machine, at ONE scope — asked once when a human is watching, `user` when
 * scripted. `--agent <type>` still installs
 * exactly one agent, including the four outside the default (and silent about it).
 *
 * It then tells a machine with neither agent what to install, and prints the one manual
 * Codex hook step only when Codex is actually on the machine.
 *
 * Hermetic: `os.homedir()` is mocked to a tmpdir, `CODEX_HOME` is cleared, and agent
 * presence is stubbed — this suite never depends on whether the machine running it has
 * `claude` or `codex` installed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentPresence } from '../src/agent-presence.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));
const presenceStub = vi.hoisted(() => ({ value: undefined as AgentPresence | undefined }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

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

const {
  CODEX_HOOK_FOLLOW_UP,
  agentConfigFile,
  agentLabel,
  setupAgentCommand,
} = await import('../src/commands/setup-agent.js');
const { SKILLS } = await import('../src/agent-instructions.js');

const OFF = { terminal: false, desktop: false, marker: false };
const NONE: AgentPresence = { claude: { ...OFF }, codex: { ...OFF }, cursor: { ...OFF } };
const CLAUDE_ONLY: AgentPresence = { claude: { ...OFF, terminal: true }, codex: { ...OFF }, cursor: { ...OFF } };
const CODEX_ONLY: AgentPresence = { claude: { ...OFF }, codex: { ...OFF, desktop: true }, cursor: { ...OFF } };

const NO_AGENT_NOTICE = 'No Claude Code or Codex found on this machine.';

let root: string;
let home: string;
let dir: string;
let logs: string[];
let openStreams: Readable[];
let originalCwd: string;
let savedCodexHome: string | undefined;
const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;

function output(): string {
  return logs.join('\n');
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/**
 * Replace `process.stdin` with a scripted, TTY stream. Each line is pushed on its own tick:
 * `setup-agent`'s `prompt()` opens a fresh readline interface per question, and two answers
 * in one chunk could be swallowed by the closing one.
 */
function scriptStdin(lines: string[]): void {
  const queue = [...lines];
  const stream = new Readable({
    read() {
      const line = queue.shift();
      if (line === undefined) {
        this.push(null);
        return;
      }
      setImmediate(() => this.push(`${line}\n`));
    },
  });
  (stream as unknown as { isTTY: boolean }).isTTY = true;
  openStreams.push(stream);
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

/** Not a TTY and never answers — any question would hang the test instead of passing. */
function stdinThatNeverAnswers(): void {
  const stream = new Readable({ read() { /* never pushes, never ends */ } });
  (stream as unknown as { isTTY: undefined }).isTTY = undefined;
  openStreams.push(stream);
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

function expectSkillsIn(skillsDir: string): void {
  for (const skill of SKILLS) {
    expect(existsSync(join(skillsDir, skill.name, 'SKILL.md')), `missing ${skill.name} in ${skillsDir}`).toBe(true);
  }
}

function expectNoQuestionAboutTheAgent(): void {
  expect(output()).not.toContain('Which agent');
  expect(output()).not.toContain('Detected');
  expect(output()).not.toContain('0) Skip');
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-setup-agent-defaults-')));
  home = join(root, 'home');
  dir = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(dir, { recursive: true });
  fakeHomedir.dir = home;
  presenceStub.value = CLAUDE_ONLY;

  savedCodexHome = process.env['CODEX_HOME'];
  delete process.env['CODEX_HOME'];

  originalCwd = process.cwd();
  process.chdir(dir);
  openStreams = [];
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  // The questions themselves go through `process.stdout.write` (readline).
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
  if (savedCodexHome === undefined) delete process.env['CODEX_HOME'];
  else process.env['CODEX_HOME'] = savedCodexHome;
  fakeHomedir.dir = '';
  presenceStub.value = undefined;
  rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

describe('bare setup-agent — installs both, never asks which agent', () => {
  it('scripted: both agents at user scope, no question at all', { timeout: 10_000 }, async () => {
    stdinThatNeverAnswers();

    await setupAgentCommand({});

    expectSkillsIn(join(home, '.claude', 'skills'));
    expectSkillsIn(join(home, '.codex', 'skills'));
    expect(existsSync(join(home, '.claude', 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(home, '.codex', 'AGENTS.md'))).toBe(true);
    // Nothing project-scoped beyond the Claude allowlist entry.
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(dir, '.agents'))).toBe(false);

    expectNoQuestionAboutTheAgent();
    expect(output()).not.toContain('Where should the OrbitMap skills be installed?');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('Cursor on the machine: Cursor joins the bare install, still without a question', async () => {
    presenceStub.value = { ...CLAUDE_ONLY, cursor: { ...OFF, desktop: true } };
    stdinThatNeverAnswers();

    await setupAgentCommand({});

    expectSkillsIn(join(home, '.claude', 'skills'));
    expectSkillsIn(join(home, '.codex', 'skills'));
    expectSkillsIn(join(home, '.cursor', 'skills'));
    expectNoQuestionAboutTheAgent();
  });

  it('--scope project: both agents in this directory, nothing in home', async () => {
    stdinThatNeverAnswers();

    await setupAgentCommand({ scope: 'project' });

    expectSkillsIn(join(dir, '.claude', 'skills'));
    expectSkillsIn(join(dir, '.agents', 'skills'));
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(existsSync(join(home, '.codex'))).toBe(false);
  });

  it('interactive: exactly one scope question covers both agents, naming both folders', async () => {
    scriptStdin(['2']);

    await setupAgentCommand({});

    expect(count(output(), 'Where should the OrbitMap skills be installed?')).toBe(1);
    expect(output()).toContain('Global (~/.claude and ~/.codex)');
    expect(output()).toContain('every session and subagent sees the skills, in any directory');
    expect(output()).toContain(
      'can load the skills\n\n' +
        '  If OrbitMap gets in the way in a folder, run `orbitmap off` there.\n' +
        '  To keep it out of every folder by default, choose 2.',
    );
    expectNoQuestionAboutTheAgent();
    // The one answer applied to both.
    expectSkillsIn(join(dir, '.claude', 'skills'));
    expectSkillsIn(join(dir, '.agents', 'skills'));
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(existsSync(join(home, '.codex'))).toBe(false);
  });

  it('interactive: Enter takes the global default for both', async () => {
    scriptStdin(['']);

    await setupAgentCommand({});

    expectSkillsIn(join(home, '.claude', 'skills'));
    expectSkillsIn(join(home, '.codex', 'skills'));
  });

  it('what is already in the directory does not pick the agent', async () => {
    writeFileSync(join(dir, '.cursorrules'), '# my cursor rules\n', 'utf-8');
    stdinThatNeverAnswers();

    await setupAgentCommand({ scope: 'project' });

    expect(readFileSync(join(dir, '.cursorrules'), 'utf-8')).toBe('# my cursor rules\n');
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true);
    expectNoQuestionAboutTheAgent();
  });

  it('honours CODEX_HOME for the Codex half', async () => {
    const codexHome = join(root, 'custom-codex');
    process.env['CODEX_HOME'] = codexHome;
    stdinThatNeverAnswers();

    await setupAgentCommand({});

    expectSkillsIn(join(codexHome, 'skills'));
    expect(existsSync(join(codexHome, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(home, '.codex'))).toBe(false);
    expectSkillsIn(join(home, '.claude', 'skills'));
  });
});

describe('--agent <type> — exactly one agent', () => {
  it('--agent codex installs Codex only', async () => {
    stdinThatNeverAnswers();

    await setupAgentCommand({ agent: 'codex' });

    expectSkillsIn(join(home, '.codex', 'skills'));
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(existsSync(join(dir, '.claude'))).toBe(false);
  });

  it('the scope question names only that agent\'s folder', async () => {
    scriptStdin(['']);

    await setupAgentCommand({ agent: 'codex' });

    expect(output()).toContain('Global (~/.codex)');
    expect(output()).not.toContain('~/.claude and');
  });

  it.each(['gemini', 'cursor', 'windsurf', 'generic'] as const)(
    '%s still installs via an explicit --agent, with no "not recommended" message',
    async (agentType) => {
      await setupAgentCommand({ agent: agentType, scope: 'project' });

      expect(existsSync(join(dir, agentConfigFile(agentType)))).toBe(true);
      const text = output().toLowerCase();
      expect(text).not.toContain('not recommended');
      expect(text).not.toContain('not supported');
      expect(output()).not.toContain(agentLabel('claude'));
    },
  );
});

describe('the Codex hook step and the no-agent notice follow what is on the machine', () => {
  it('Codex present: prints the single locked hook line, once', async () => {
    presenceStub.value = CODEX_ONLY;
    stdinThatNeverAnswers();

    await setupAgentCommand({});

    expect(CODEX_HOOK_FOLLOW_UP).toBe(
      'Codex: approve the OrbitMap hook once — run /hooks inside Codex and trust `orbitmap emit-instructions`.',
    );
    expect(count(output(), CODEX_HOOK_FOLLOW_UP)).toBe(1);
    // The dropped `[features] hooks = true` step never comes back.
    expect(output()).not.toContain('[features]');
    expect(output()).not.toContain('NOT active yet');
  });

  it('Codex absent: the Codex hook is still written, and the not-found notice says how to wire it', async () => {
    presenceStub.value = CLAUDE_ONLY;
    stdinThatNeverAnswers();

    await setupAgentCommand({});

    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(true);
    expect(output()).not.toContain(CODEX_HOOK_FOLLOW_UP);
    // One Codex-not-found notice carrying the /hooks step.
    expect(count(output(), 'Codex not found')).toBe(1);
    expect(count(output(), 'run /hooks')).toBe(1);
  });

  it('neither agent: the notice closes the run', async () => {
    presenceStub.value = NONE;
    stdinThatNeverAnswers();

    await setupAgentCommand({});

    expect(output()).toContain(NO_AGENT_NOTICE);
    expect(output()).toContain('https://claude.com/download');
    expect(output()).toContain('https://chatgpt.com/codex');
    // It is the last thing printed.
    const last = logs.filter((line) => line.trim() !== '').at(-1)!;
    expect(last).toContain('https://chatgpt.com/codex');
    // The skills were still installed for both — that is what the notice promises.
    expectSkillsIn(join(home, '.claude', 'skills'));
    expectSkillsIn(join(home, '.codex', 'skills'));
  });
});

describe('--scope validation', () => {
  it('an unknown --scope exits 1 and installs nothing', async () => {
    stdinThatNeverAnswers();

    await setupAgentCommand({ agent: 'claude', scope: 'nope' });

    expect(process.exitCode).toBe(1);
    expect(existsSync(join(dir, '.claude', 'skills'))).toBe(false);
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(home, '.claude'))).toBe(false);
  });
});
