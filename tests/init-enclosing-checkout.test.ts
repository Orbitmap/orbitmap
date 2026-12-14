/**
 * `orbitmap init` inside a subfolder of a git repository connects the repository.
 *
 * `.git` checks that look only at the directory `init` runs in would make `init` in
 * `repo/src` plan an area named `src` and write its config into `repo/src`. Cloud `init`
 * walks up to the enclosing checkout first (never inspecting `$HOME` or the
 * filesystem root) and:
 *
 * - interactively asks `Connect the repository instead? [Y/n]` — Enter/y sets up the
 *   repository root, `n` sets up the subfolder itself;
 * - scripted (`--key`), connects the repository root and says so.
 *
 * Not affected: `init` at the checkout root, `init` in a folder that is in no checkout, and
 * `init` anywhere inside an already-initialised workspace (the incremental case — the
 * existing root keeps winning).
 *
 * Hermetic like `tests/init-create-areas.test.ts`: `os.homedir()` is mocked into a tmpdir,
 * the OrbitMap home is redirected inside it, and `fetch` is a local fake.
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

import { area, mockCloudApi, WORKSPACE, type MockArea } from './support/cloud-api-mock.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand, findEnclosingCheckout } = await import('../src/commands/init.js');
const { ORBITMAP_DIR } = await import('../src/paths.js');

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
] as const;

const API_KEY = 'orbitmap_enclosing_checkout_test_key';

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];

/** Where every scenario's folders live; under the fake `$HOME`, like a real `~/code`. */
function code(): string {
  return join(home, 'code');
}

function output(): string {
  return logs.join('\n');
}

function configOf(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, ORBITMAP_DIR, 'config.json'), 'utf-8')) as Record<
    string,
    unknown
  >;
}

function hasConfig(dir: string): boolean {
  return existsSync(join(dir, ORBITMAP_DIR, 'config.json'));
}

/** `<code>/<name>/src` inside a git checkout `<code>/<name>`, each with a visible file. */
function repoWithSrc(name: string): { repo: string; src: string } {
  const repo = join(code(), name);
  const src = join(repo, 'src');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# repo\n', 'utf-8');
  writeFileSync(join(src, 'index.ts'), 'export {};\n', 'utf-8');
  return { repo, src };
}

function scriptStdin(lines: string[]): void {
  const stream = Readable.from([lines.map((l) => `${l}\n`).join('')]) as unknown as NodeJS.ReadStream;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

/** Names of the areas `POST /areas` created, in order. */
function createdNames(areas: MockArea[], before: number): string[] {
  return areas.slice(before).map((a) => a.name);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-enclosing-checkout-')));
  home = join(root, 'home');
  mkdirSync(code(), { recursive: true });
  fakeHomedir.dir = home;

  originalCwd = process.cwd();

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
  // Prompts are written straight to stdout; captured so the question itself can be checked.
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    logs.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fakeHomedir.dir = '';
  rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

// ── The walk itself ──────────────────────────────────────────────────────────

describe('findEnclosingCheckout', () => {
  it('returns the directory itself when it is the checkout root', () => {
    const { repo } = repoWithSrc('app');
    expect(findEnclosingCheckout(repo, home)).toBe(repo);
  });

  it('walks up to the nearest ancestor holding .git', () => {
    const { repo, src } = repoWithSrc('app');
    const deep = join(src, 'lib', 'util');
    mkdirSync(deep, { recursive: true });
    expect(findEnclosingCheckout(deep, home)).toBe(repo);
  });

  it('counts the worktree/submodule .git pointer file', () => {
    const repo = join(code(), 'worktree');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n', 'utf-8');
    expect(findEnclosingCheckout(join(repo, 'src'), home)).toBe(repo);
  });

  it('never reaches the home directory, even when it is a checkout (dotfiles repo)', () => {
    mkdirSync(join(home, '.git'), { recursive: true });
    writeFileSync(join(home, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const plain = join(code(), 'plain');
    mkdirSync(plain, { recursive: true });
    expect(findEnclosingCheckout(plain, home)).toBeUndefined();
    expect(findEnclosingCheckout(home, home)).toBeUndefined();
  });

  it('finds nothing for a folder in no checkout', () => {
    const plain = join(code(), 'plain', 'sub');
    mkdirSync(plain, { recursive: true });
    expect(findEnclosingCheckout(plain, home)).toBeUndefined();
  });
});

// ── init in repo/src ─────────────────────────────────────────────────────────

describe('init cloud — run inside a subfolder of a repository', () => {
  it('interactive, Enter: connects the repository root', async () => {
    const { repo, src } = repoWithSrc('palletly-api');
    process.chdir(src);
    const areas: MockArea[] = [];
    mockCloudApi({ areas, createAreas: true });

    // Enter on the repository question → key → Enter on the write manifest
    scriptStdin(['', API_KEY, '']);
    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).toContain(
      `This folder is inside the repository ${repo}. Connect the repository instead? [Y/n]`,
    );
    expect(createdNames(areas, 0)).toEqual(['palletly-api']);
    expect(configOf(repo)).toMatchObject({ areas: { '.': 'palletly-api' } });
    expect(hasConfig(src)).toBe(false);
  });

  it('interactive, n: keeps the subfolder exactly as before', async () => {
    const { repo, src } = repoWithSrc('palletly-api');
    process.chdir(src);
    const areas: MockArea[] = [];
    mockCloudApi({ areas, createAreas: true });

    scriptStdin(['n', API_KEY, '']);
    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(createdNames(areas, 0)).toEqual(['src']);
    expect(configOf(src)).toMatchObject({ areas: { '.': 'src' } });
    expect(hasConfig(repo)).toBe(false);
  });

  it('scripted: connects the repository root and says so', async () => {
    const { repo, src } = repoWithSrc('palletly-api');
    process.chdir(src);
    const areas: MockArea[] = [];
    mockCloudApi({ areas, createAreas: true });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).toContain(`Connecting the repository ${repo} (this folder is inside it).`);
    expect(createdNames(areas, 0)).toEqual(['palletly-api']);
    expect(configOf(repo)).toMatchObject({ areas: { '.': 'palletly-api' } });
    expect(hasConfig(src)).toBe(false);
  });

  it('scripted, account with areas: maps the repository to its matching area', async () => {
    const { repo, src } = repoWithSrc('palletly-api');
    process.chdir(src);
    const areas: MockArea[] = [area('palletly-api'), area('orbitmap-cli')];
    mockCloudApi({ areas, createAreas: true });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(createdNames(areas, 2)).toEqual([]);
    expect(configOf(repo)).toMatchObject({
      workspace_id: WORKSPACE.id,
      areas: { '.': 'palletly-api' },
    });
    expect(hasConfig(src)).toBe(false);
  });
});

// ── Unchanged cases ──────────────────────────────────────────────────────────

describe('init cloud — unchanged outside the repo-subfolder case', () => {
  it('at the repository root: no question, no notice, the repository is the area', async () => {
    const { repo } = repoWithSrc('palletly-api');
    process.chdir(repo);
    const areas: MockArea[] = [];
    mockCloudApi({ areas, createAreas: true });

    await initCommand({ key: API_KEY, skills: false });

    expect(output()).not.toContain('Connecting the repository');
    expect(output()).not.toContain('inside the repository');
    expect(createdNames(areas, 0)).toEqual(['palletly-api']);
    expect(configOf(repo)).toMatchObject({ areas: { '.': 'palletly-api' } });
  });

  it('a folder in no repository: no question, the folder itself is set up', async () => {
    const sub = join(code(), 'notes', 'drafts');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'idea.md'), '# idea\n', 'utf-8');
    process.chdir(sub);
    const areas: MockArea[] = [];
    mockCloudApi({ areas, createAreas: true });

    // key → Enter on the write manifest; a repository question would eat the key instead.
    scriptStdin([API_KEY, '']);
    await initCommand({ cloud: true, skills: false });

    expect(output()).not.toContain('inside the repository');
    expect(createdNames(areas, 0)).toEqual(['drafts']);
    expect(configOf(sub)).toMatchObject({ areas: { '.': 'drafts' } });
  });

  it('inside an already-initialised workspace: the existing root keeps winning', async () => {
    // An umbrella workspace root above the repository, written by an earlier `init`.
    const umbrella = code();
    mkdirSync(join(umbrella, ORBITMAP_DIR), { recursive: true });
    writeFileSync(
      join(umbrella, ORBITMAP_DIR, 'config.json'),
      JSON.stringify({ mode: 'cloud', workspace_id: WORKSPACE.id, workspace: WORKSPACE.slug }) + '\n',
      'utf-8',
    );
    const { repo, src } = repoWithSrc('palletly-api');
    process.chdir(src);
    const areas: MockArea[] = [area('orbitmap-cli')];
    mockCloudApi({ areas, createAreas: true });

    await initCommand({ key: API_KEY, skills: false });

    expect(output()).not.toContain('Connecting the repository');
    // Exactly as before this task: the run stays in `src`, and the map lives at the
    // existing root — no second root at the repository.
    // (Which area `src` gets is the pre-existing scripted pick — the workspace's only area.)
    expect(hasConfig(repo)).toBe(false);
    expect(Object.keys(configOf(umbrella)['areas'] as Record<string, string>)).toEqual([
      'palletly-api/src',
    ]);
  });
});
