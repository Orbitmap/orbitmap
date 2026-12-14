/**
 * `orbitmap init` shows everything it is about to write, and asks once.
 *
 * The onboarding Connect screen promises that the CLI "shows you what it will write before
 * writing anything" — including `~/.orbitmap/credentials.json`, which must not land before
 * the directory questions are answered.
 *
 * What this file pins:
 *
 * - **One manifest, one question.** The separate area-creation prompt is *subsumed*: the
 *   areas about to be created are a block of the manifest, and the manifest's confirmation is
 *   the only question. `Create them? [Y/n]` is gone.
 * - **Nothing is written before the answer.** Declining leaves the disk exactly as it was —
 *   no config, no markers, no skills, and no `~/.orbitmap/credentials.json` —
 *   and makes no `POST /areas`.
 * - **The set is computed, never hard-coded.** It follows the role (`parent` vs `area`), the
 *   skill scope (`user` puts the skills under `~`, `project` puts them in the repository) and
 *   the agent (the marker block goes to whichever instructions file that agent reads), and it
 *   carries the block's real line count.
 * - **`+` is a new file, `~` is an edit** to a file the user already owns.
 * - **Scripted runs (`--key`, no TTY) never block**: the same manifest is printed as a
 *   summary AFTER the writes.
 *
 * Hermetic like `tests/init-create-areas.test.ts`, and for the same hard reason: the
 * developer running this suite is live-connected to production OrbitMap. `os.homedir()` is
 * mocked into a tmpdir, the OrbitMap home is redirected inside it, `CODEX_HOME` is cleared,
 * agent presence is stubbed (it shapes the closing Next block), and `fetch` is a local fake
 * server — no network, and nothing written outside the tmpdir.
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
import { join, sep } from 'node:path';

import { area, WORKSPACE, type MockArea } from './support/cloud-api-mock.js';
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
const { ORBITMAP_DIR, CREDENTIALS_FILENAME } = await import('../src/paths.js');
const { SKILLS, buildSkillsBlock } = await import('../src/agent-instructions.js');

const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_WORKSPACE_ID',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
] as const;

const OFF = { terminal: false, desktop: false, marker: false };
const CLAUDE_ON_PATH: AgentPresence = { claude: { ...OFF, terminal: true }, codex: { ...OFF }, cursor: { ...OFF } };

const API_KEY = 'orbitmap_manifest_test_key';

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
let stdoutText: string;

const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;

/** The umbrella checkout every scenario runs in; it lives *under* the fake `$HOME`. */
function umbrella(): string {
  return join(home, 'code');
}

function output(): string {
  return logs.join('\n');
}

/** `~/.claude/CLAUDE.md`, spelled the way the manifest spells it on this platform. */
function tilde(...parts: string[]): string {
  return ['~', ...parts].join(sep);
}

/** The manifest row for one path, mark included — `undefined` when it is not listed. */
function row(path: string): string | undefined {
  return logs.map((line) => line.trim()).find((line) => /^[+~] /.test(line) && line.slice(2).startsWith(`${path} `));
}

/** The mark (`+` new, `~` edit) the manifest put on one path. */
function mark(path: string): string | undefined {
  return row(path)?.[0];
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

function hasConfig(dir: string): boolean {
  return existsSync(join(dir, ORBITMAP_DIR, CONFIG_FILE));
}

const CONFIG_FILE = 'config.json';

function credentialsFile(): string {
  return join(home, ORBITMAP_DIR, CREDENTIALS_FILENAME);
}

/** Create `<umbrella>/<name>`, optionally as a git checkout with an `origin` remote. */
function makeDir(name: string, gitUrl?: string): string {
  const dir = join(umbrella(), name);
  mkdirSync(dir, { recursive: true });
  if (gitUrl) {
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(
      join(dir, '.git', 'config'),
      `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${gitUrl}\n` +
        '\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
      'utf-8',
    );
  }
  return dir;
}

/**
 * A scripted, **non-TTY** stdin — the piped form. `promptSecret` and the skill questions
 * both key off `isTTY`, so this reaches the interactive `init` flow (mode, key, role, the
 * manifest question) without the agent/scope menus getting in the way.
 */
function scriptStdin(lines: string[]): void {
  const stream = Readable.from([
    lines.map((l) => `${l}\n`).join(''),
  ]) as unknown as NodeJS.ReadStream;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

/** A stdin that never produces a line and never ends — any question would hang the test. */
function stdinThatNeverAnswers(): void {
  const stream = new Readable({ read() { /* never pushes, never ends */ } });
  (stream as unknown as { isTTY: undefined }).isTTY = undefined;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

// ── The fake Agent API (it can create, unlike the shared URL-routing mock) ────

interface CreateCall {
  name: string;
  slug?: string;
  git_url?: string;
  workspace_id?: string;
}

interface FakeServer {
  areas: MockArea[];
  creates: CreateCall[];
  calls: string[];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function mockServer(
  options: {
    areas?: MockArea[];
    /** `POST /areas` for these names answers a refusal (e.g. 409 SLUG_ALREADY_EXISTS). */
    failCreate?: Record<string, { status: number; code: string; message: string }>;
  } = {},
): FakeServer {
  const state: FakeServer = { areas: [...(options.areas ?? [])], creates: [], calls: [] };
  let counter = 0;

  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      state.calls.push(`${method} ${url}`);

      if (url.includes('/context')) {
        return json({ data: { agent: { name: 'Test Agent', slug: 'test-agent' } } });
      }

      if (method === 'POST' && /\/areas$/.test(url)) {
        const body = JSON.parse(String(init?.body ?? '{}')) as CreateCall;
        state.creates.push(body);
        const refusal = options.failCreate?.[body.name];
        if (refusal) {
          return json(
            { error: { code: refusal.code, message: refusal.message, status: refusal.status } },
            refusal.status,
          );
        }
        counter += 1;
        const created: MockArea = {
          id: `019c9505-4444-7000-8000-${String(counter).padStart(12, '0')}`,
          name: body.name,
          slug: body.slug || body.name,
          git_url: body.git_url ?? null,
          workspace: WORKSPACE,
        };
        state.areas.push(created);
        return json({ data: created }, 201);
      }

      if (url.includes('/areas')) {
        return json({ data: state.areas, meta: { count: state.areas.length } });
      }

      return json({ data: null });
    },
  );

  return state;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-manifest-')));
  home = join(root, 'home');
  mkdirSync(umbrella(), { recursive: true });
  fakeHomedir.dir = home;
  presenceStub.value = CLAUDE_ON_PATH;

  originalCwd = process.cwd();
  process.chdir(umbrella());

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env['ORBITMAP_CONFIG_HOME'] = join(home, ORBITMAP_DIR);

  logs = [];
  for (const channel of ['log', 'error', 'warn'] as const) {
    vi.spyOn(console, channel).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }

  stdoutText = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdoutText += String(chunk);
    return true;
  }) as typeof process.stdout.write);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  Object.defineProperty(process, 'stdin', realStdin);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fakeHomedir.dir = '';
  presenceStub.value = undefined;
  rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

// ── What the manifest lists ──────────────────────────────────────────────────

describe('init cloud — the write manifest', () => {
  it('lists the repository half, the machine half and the areas, before writing anything', async () => {
    makeDir('orbitmap-cli');
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    makeDir('docs');
    mockServer({ areas: [area('orbitmap-cli')] });
    // A CLAUDE.md the user already owns — the block is an EDIT to it, not a new file.
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), '# my own notes\n', 'utf-8');

    // key → role (1 = parent) → Enter on the manifest question
    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true, agent: 'claude' });

    expect(process.exitCode ?? 0).toBe(0);

    // In this repository.
    expect(output()).toContain('In this repository');
    expect(mark(join('.orbitmap', 'config.json'))).toBe('+');
    expect(mark(join('palletly-api', '.orbitmap', 'config.json'))).toBe('+');
    expect(mark(join('docs', '.orbitmap', 'config.json'))).toBe('+');
    // The MCP server is not offered.
    expect(row('.mcp.json')).toBeUndefined();
    expect(row('.gitignore')).toContain('OrbitMap line');

    // On this machine.
    expect(output()).toContain('On this machine');
    expect(mark(tilde('.orbitmap', 'credentials.json'))).toBe('+');
    expect(row(tilde('.claude', 'skills', 'orbitmap*'))).toContain(
      `${SKILLS.length} skill directories`,
    );
    // The acceptance line: an existing `~/.claude/CLAUDE.md` is an EDIT, and the manifest
    // says how many lines the block actually is rather than guessing.
    expect(mark(tilde('.claude', 'CLAUDE.md'))).toBe('~');
    expect(row(tilde('.claude', 'CLAUDE.md'))).toContain(
      `${buildSkillsBlock('user').split('\n').length} lines`,
    );
    expect(row(tilde('.claude', 'settings.json'))).toContain('hook');

    // The areas, with the remote that was matched — or the absence of one.
    expect(output()).toContain(`Areas to create in workspace "${WORKSPACE.name}"`);
    expect(output()).toContain('git@github.com:palletly/api.git');
    expect(output()).toContain('(no git remote');

    // …and it all came before the first write.
    const manifestAt = logs.findIndex((line) => line.includes('In this repository'));
    const firstWriteAt = logs.findIndex((line) => /^(Created:|Configuration saved to|✓ Connected)/.test(line.trim()));
    expect(manifestAt).toBeGreaterThanOrEqual(0);
    expect(firstWriteAt).toBeGreaterThan(manifestAt);
  });

  it('asks exactly one question — the area prompt is part of the manifest, not beside it', async () => {
    makeDir('orbitmap-cli');
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    mockServer({ areas: [area('orbitmap-cli')] });

    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true, agent: 'claude' });

    // The old, separate question is gone…
    expect(stdoutText).not.toContain('Create them?');
    expect(output()).not.toContain('Create them?');
    // …and there is exactly one confirmation in the whole run.
    expect(stdoutText.match(/\[Y\/n\]/g) ?? []).toHaveLength(1);
  });

  it('follows the skill scope: --scope project puts the skills in the repository half', async () => {
    makeDir('orbitmap-cli');
    mockServer({ areas: [area('orbitmap-cli')] });

    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true, agent: 'claude', scope: 'project' });

    expect(row(join('.claude', 'skills', 'orbitmap*'))).toBeDefined();
    expect(row('CLAUDE.md')).toBeDefined();
    // Nothing of the agent install is claimed for the home directory.
    expect(row(tilde('.claude', 'skills', 'orbitmap*'))).toBeUndefined();
    expect(row(tilde('.claude', 'CLAUDE.md'))).toBeUndefined();
  });

  // No --agent means Claude Code AND Codex, so the manifest names both installs.
  it('without --agent lists both agents — Claude Code and Codex, each with skills, block and hook', async () => {
    makeDir('orbitmap-cli');
    mockServer({ areas: [area('orbitmap-cli')] });

    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(row(tilde('.claude', 'skills', 'orbitmap*'))).toContain(`${SKILLS.length} skill directories`);
    expect(row(tilde('.claude', 'CLAUDE.md'))).toContain('OrbitMap block');
    expect(row(tilde('.claude', 'settings.json'))).toContain('hook');
    expect(row(tilde('.codex', 'skills', 'orbitmap*'))).toContain(`${SKILLS.length} skill directories`);
    expect(row(tilde('.codex', 'AGENTS.md'))).toContain(
      `${buildSkillsBlock('user', 'codex').split('\n').length} lines`,
    );
    expect(row(tilde('.codex', 'hooks.json'))).toContain('hook');
    // The allowlist is Claude-only and project-scoped — listed once, in the repository half.
    expect(row(join('.claude', 'settings.json'))).toContain('Bash(orbitmap *)');
    expect(logs.filter((line) => line.includes('Bash(orbitmap *)') && /^\s*[+~] /.test(line))).toHaveLength(1);

    // And what it listed is what it wrote.
    expect(existsSync(join(home, '.claude', 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(home, '.codex', 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(true);
  });

  it('without --agent at project scope lists both in the repository half', async () => {
    makeDir('orbitmap-cli');
    mockServer({ areas: [area('orbitmap-cli')] });

    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true, scope: 'project' });

    expect(row(join('.claude', 'skills', 'orbitmap*'))).toBeDefined();
    expect(row('CLAUDE.md')).toBeDefined();
    expect(row(join('.agents', 'skills', 'orbitmap*'))).toBeDefined();
    expect(row('AGENTS.md')).toContain(
      `${buildSkillsBlock('project', 'codex').split('\n').length} lines`,
    );
    expect(row(join('.codex', 'hooks.json'))).toContain('hook');
    expect(row(tilde('.codex', 'AGENTS.md'))).toBeUndefined();
    expect(row(tilde('.claude', 'CLAUDE.md'))).toBeUndefined();
  });

  it('follows the agent: a Gemini install names GEMINI.md and no skill directories', async () => {
    makeDir('orbitmap-cli');
    mockServer({ areas: [area('orbitmap-cli')] });

    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true, agent: 'gemini' });

    expect(row(tilde('.gemini', 'GEMINI.md'))).toBeDefined();
    expect(row(tilde('.claude', 'skills', 'orbitmap*'))).toBeUndefined();
    expect(row(tilde('.gemini', 'skills', 'orbitmap*'))).toBeUndefined();
  });

  it('follows the role: in one area\'s own directory there are no per-area markers', async () => {
    const repo = makeDir('palletly-api', 'git@github.com:palletly/api.git');
    process.chdir(repo);
    mockServer({ areas: [] });

    // A zero-area account in a checkout: the role is `cwd` with nothing to ask.
    // key → Enter on the manifest question
    scriptStdin([API_KEY, '']);
    await initCommand({ cloud: true, skills: false });

    expect(mark(join('.orbitmap', 'config.json'))).toBe('+');
    expect(row(join('palletly-api', '.orbitmap', 'config.json'))).toBeUndefined();
    expect(output()).toContain('palletly-api');
  });

  it('--global moves the config to the machine half and adds no repository ignore lines', async () => {
    makeDir('orbitmap-cli');
    mockServer({ areas: [area('orbitmap-cli')] });

    scriptStdin([API_KEY, '1', '']);
    await initCommand({ global: true, skills: false });

    expect(row(join('.orbitmap', 'config.json'))).toBeUndefined();
    expect(mark(tilde('.orbitmap', 'config.json'))).toBe('+');
    // No repository config means no ignore lines for one — and no `.mcp.json`.
    expect(row('.mcp.json')).toBeUndefined();
    expect(row('.gitignore')).toBeUndefined();
  });

  it('marks a file the user already owns with ~ and a brand-new one with +', async () => {
    makeDir('orbitmap-cli');
    writeFileSync(join(umbrella(), '.gitignore'), 'node_modules/\n', 'utf-8');
    mockServer({ areas: [area('orbitmap-cli')] });

    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true, skills: false });

    expect(mark('.gitignore')).toBe('~');
    expect(mark(join('.orbitmap', 'config.json'))).toBe('+');
  });

  it('marks the config as an edit when this directory is already set up', async () => {
    makeDir('orbitmap-cli');
    mockServer({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });
    logs = [];

    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true, skills: false });

    expect(mark(join('.orbitmap', 'config.json'))).toBe('~');
  });
});

// ── Declining ────────────────────────────────────────────────────────────────

describe('init cloud — declining the manifest', () => {
  it('leaves the disk exactly as it was, credentials.json included', async () => {
    makeDir('orbitmap-cli');
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    const server = mockServer({ areas: [area('orbitmap-cli')] });

    scriptStdin([API_KEY, '1', 'n']);
    await initCommand({ cloud: true, agent: 'claude' });

    // Nothing in the repository…
    expect(hasConfig(umbrella())).toBe(false);
    expect(hasConfig(join(umbrella(), 'palletly-api'))).toBe(false);
    expect(existsSync(join(umbrella(), '.mcp.json'))).toBe(false);
    expect(existsSync(join(umbrella(), '.gitignore'))).toBe(false);
    // …nothing on the machine — the API key above all…
    expect(existsSync(credentialsFile())).toBe(false);
    expect(existsSync(join(home, '.claude'))).toBe(false);
    // …and nothing on the server.
    expect(server.creates).toEqual([]);

    // A declined question is an answer, not a failure.
    expect(process.exitCode ?? 0).toBe(0);
    expect(output().toLowerCase()).toContain('nothing was written');
  });
});

// ── The scripted path ────────────────────────────────────────────────────────

describe('init cloud — the scripted path prints the manifest as a summary', () => {
  it('never prompts, writes, and reports the same manifest afterwards', async () => {
    makeDir('orbitmap-cli');
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    stdinThatNeverAnswers();
    const server = mockServer({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, agent: 'claude' });

    // Not one question reached the terminal.
    expect(stdoutText).not.toContain('[Y/n]');

    // Everything was written.
    expect(server.creates.map((c) => c.name)).toEqual(['palletly-api']);
    expect(hasConfig(umbrella())).toBe(true);
    expect(existsSync(credentialsFile())).toBe(true);
    expect(existsSync(join(home, '.claude', 'CLAUDE.md'))).toBe(true);

    // …and the manifest is there, after the writes rather than before them.
    const manifestAt = logs.findIndex((line) => line.includes('In this repository'));
    const writeAt = logs.findIndex((line) => line.trim().startsWith('✓ Connected'));
    expect(manifestAt).toBeGreaterThan(writeAt);
    expect(mark(join('.orbitmap', 'config.json'))).toBe('+');
    expect(row(tilde('.orbitmap', 'credentials.json'))).toBeDefined();
    expect(row(tilde('.claude', 'CLAUDE.md'))).toBeDefined();
  });

  it('a scripted run that creates nothing still summarises what it wrote', async () => {
    makeDir('orbitmap-cli');
    stdinThatNeverAnswers();
    mockServer({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(output()).toContain('In this repository');
    expect(mark(join('.orbitmap', 'config.json'))).toBe('+');
    expect(process.exitCode ?? 0).toBe(0);
  });
});

// ── The summary is a report, not the plan ────────────────────────

const refuse = (name: string) => ({
  [name]: {
    status: 409,
    code: 'SLUG_ALREADY_EXISTS',
    message: `An area with slug '${name}' already exists in this account.`,
  },
});

/** The config row of the printed summary. */
function configRow(): string {
  return row(join('.orbitmap', 'config.json')) ?? '';
}

/** Everything the closing summary printed, from its heading on. */
function summary(): string {
  const at = logs.findIndex((line) => line.startsWith('OrbitMap wrote:'));
  return at < 0 ? '' : logs.slice(at).join('\n');
}

describe('init cloud — the scripted summary reports what happened', () => {
  it('the only create refused (409): not "created", shown as skipped with the reason', async () => {
    // The folder is itself a repository on a zero-area account, so its one area is the
    // only create — and the server refuses it.
    mkdirSync(join(umbrella(), '.git'), { recursive: true });
    writeFileSync(join(umbrella(), '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(
      join(umbrella(), '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme/code.git\n',
      'utf-8',
    );
    stdinThatNeverAnswers();
    const server = mockServer({ areas: [], failCreate: refuse('code') });

    await initCommand({ key: API_KEY, skills: false });

    expect(server.creates.map((c) => c.name)).toEqual(['code']);
    // The run's own verdict is unchanged, and the summary does not contradict it.
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('No area was created for');

    const report = summary();
    expect(report).toContain('OrbitMap wrote:');
    expect(report).not.toContain('Areas created');
    expect(report).toContain('Areas not created:');
    expect(report).toContain("skipped code (An area with slug 'code' already exists in this account)");
    // No area path is claimed, and the config carries none.
    expect(configRow()).toContain('the workspace connection');
    expect(configRow()).not.toContain('area path');
    expect(readJson(join(umbrella(), ORBITMAP_DIR, CONFIG_FILE))['areas']).toBeUndefined();
  });

  it('two creates, one refused: one created, one skipped, one marker, one area path', async () => {
    makeDir('fresh', 'git@github.com:acme/fresh.git');
    makeDir('taken', 'git@github.com:acme/taken.git');
    stdinThatNeverAnswers();
    const server = mockServer({ areas: [area('orbitmap-cli')], failCreate: refuse('taken') });
    makeDir('orbitmap-cli');

    await initCommand({ key: API_KEY, skills: false });

    expect(server.creates.map((c) => c.name).sort()).toEqual(['fresh', 'taken']);
    expect(process.exitCode ?? 0).toBe(0);

    const report = summary();
    // Only the area that exists is "created"…
    const createdBlock = report.slice(report.indexOf('Areas created'), report.indexOf('Areas not created'));
    expect(createdBlock).toContain('fresh');
    expect(createdBlock).not.toContain('taken');
    // …the refused one is a skipped line with the server's reason…
    expect(report).toContain("skipped taken (An area with slug 'taken' already exists in this account)");
    // …and it owns no marker row and no area path (orbitmap-cli + fresh).
    expect(row(join('fresh', '.orbitmap', 'config.json'))).toBeDefined();
    expect(row(join('taken', '.orbitmap', 'config.json'))).toBeUndefined();
    expect(existsSync(join(umbrella(), 'taken', ORBITMAP_DIR, CONFIG_FILE))).toBe(false);
    expect(configRow()).toContain('the workspace connection and 2 area paths');
    // The count is the written map's.
    expect(Object.keys(readJson(join(umbrella(), ORBITMAP_DIR, CONFIG_FILE))['areas'] as object)).toHaveLength(2);
  });

  it('a directory skipped before any attempt (not a git repository) is reported too', async () => {
    makeDir('orbitmap-cli');
    makeDir('fresh', 'git@github.com:acme/fresh.git');
    makeDir('docs');
    stdinThatNeverAnswers();
    mockServer({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(summary()).toContain('skipped docs (not a git repository)');
    expect(summary()).toContain('the workspace connection and 2 area paths');
  });

  it('normal success: every create listed as created, nothing skipped, count as planned', async () => {
    makeDir('orbitmap-cli');
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    makeDir('palletly-web', 'git@github.com:palletly/web.git');
    stdinThatNeverAnswers();
    mockServer({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });

    const report = summary();
    expect(report).toContain(`Areas created in workspace "${WORKSPACE.name}":`);
    expect(report).toContain('palletly-api');
    expect(report).toContain('palletly-web');
    expect(report).not.toContain('Areas not created');
    expect(report).not.toContain('skipped ');
    expect(configRow()).toContain('the workspace connection and 3 area paths');
    expect(row(join('palletly-api', '.orbitmap', 'config.json'))).toBeDefined();
    expect(row(join('palletly-web', '.orbitmap', 'config.json'))).toBeDefined();
  });
});

// ── The closing "Next" block (its copy per agent surface: tests/agent-presence.test.ts) ──────────────

const Q = '"what should we build first?"';
const NEXT_HEAD = 'Next: ask your agent what to build first.';

describe('init cloud — the closing Next block', () => {
  it('one way to open the folder → the single-line form, after the connection is reported', async () => {
    makeDir('orbitmap-cli');
    mockServer({ areas: [area('orbitmap-cli')] });
    presenceStub.value = CLAUDE_ON_PATH;

    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true, agent: 'claude' });

    expect(process.exitCode ?? 0).toBe(0);
    expect(logs).toContain(NEXT_HEAD);
    expect(logs).toContain(`  Terminal:  cd "${umbrella()}" && claude ${Q}`);
    // The old one-size-fits-all line is gone.
    expect(output()).not.toContain('Next: open your agent here');

    // It comes after the connection is reported, i.e. it is a closing line, not a
    // greeting — and (same as the write manifest) after the skills step.
    const connectedAt = logs.findIndex((line) => line.trim().startsWith('✓ Connected'));
    const nextAt = logs.findIndex((line) => line.startsWith('Next: ask your agent'));
    const skillsAt = logs.findIndex((line) => line.includes('Installed at user scope'));
    expect(connectedAt).toBeGreaterThanOrEqual(0);
    expect(nextAt).toBeGreaterThan(connectedAt);
    expect(nextAt).toBeGreaterThan(skillsAt);
  });

  it('does not print the Next block on the local-mode path', async () => {
    scriptStdin(['', '', '']);
    await initCommand({ local: true, skills: false });

    expect(output()).not.toContain('Next: open');
    expect(output()).toContain('Done. OrbitMap is running in local mode.');
  });
});

// ── The manifest is not a second copy of the truth ───────────────────────────

describe('init cloud — the manifest matches what lands on disk', () => {
  it('every repository path it names exists afterwards', async () => {
    makeDir('orbitmap-cli');
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    stdinThatNeverAnswers();
    mockServer({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });

    for (const path of [
      join('.orbitmap', 'config.json'),
      join('palletly-api', '.orbitmap', 'config.json'),
      '.gitignore',
    ]) {
      expect(row(path), `${path} should be listed`).toBeDefined();
      expect(existsSync(join(umbrella(), path)), `${path} should exist`).toBe(true);
    }

    // The area map really does carry the created area (the manifest promised its marker).
    expect(readJson(join(umbrella(), ORBITMAP_DIR, CONFIG_FILE))['areas']).toEqual({
      'orbitmap-cli': 'orbitmap-cli',
      'palletly-api': 'palletly-api',
    });
  });
});
