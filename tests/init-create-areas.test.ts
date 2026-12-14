/**
 * `orbitmap init` creates the areas for the repositories it finds.
 *
 * A cloud `init` that only *read* areas would end with "this key is valid but sees no
 * areas yet — re-run once an area exists" for a key that sees none, a dead end when the
 * web onboarding does not create a first area. `createMissingAreas`
 * runs between `planCloudLayout` and `writeCloudLayout` and turns every directory that
 * matched no area into one, so the freshly created areas land in the same run's `areas` map
 * and get their directory markers.
 *
 * What this file pins:
 *
 * - **Only unmatched directories.** A directory an existing area already claims is never
 *   created again — the Agent API has no area-delete, so a wrong creation cannot be undone
 *   from the terminal.
 * - **The remote makes the round trip.** `git_url` is read straight out of the fixture
 *   `.git/config`, sent on create, and is what matches the same checkout on the next run.
 * - **A second run is a no-op.** The created area matches its own directory again.
 * - **Scripted runs never prompt**, create only what they can prove (a git checkout) and
 *   print the rest under a `Skipped:` heading.
 * - **A 409 on one directory does not abort the others.**
 * - **The zero-area account** — `GET /areas` empty, so no workspace reference exists
 *   anywhere yet: the areas are created without `workspace_id` (the server falls back to the
 *   account's only workspace) and `/areas` is re-read to learn the workspace before the
 *   config is written.
 *
 * Hermetic like `tests/init-workspace.test.ts`: `os.homedir()` is mocked into a tmpdir, the
 * OrbitMap home is redirected inside it, and `fetch` is a local fake server — no network, and
 * nothing is written outside the tmpdir.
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

import { area, WORKSPACE, type MockArea, type MockWorkspace } from './support/cloud-api-mock.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand } = await import('../src/commands/init.js');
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

const API_KEY = 'orbitmap_create_areas_test_key';

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];

/** The umbrella checkout every scenario runs in; it lives *under* the fake `$HOME`. */
function umbrella(): string {
  return join(home, 'code');
}

function output(): string {
  return logs.join('\n');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

function configOf(dir: string): Record<string, unknown> {
  return readJson(join(dir, ORBITMAP_DIR, 'config.json'));
}

function hasConfig(dir: string): boolean {
  return existsSync(join(dir, ORBITMAP_DIR, 'config.json'));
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

function scriptStdin(lines: string[]): void {
  const stream = Readable.from([
    lines.map((l) => `${l}\n`).join(''),
  ]) as unknown as NodeJS.ReadStream;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

// ── A fake Agent API that can also *create* ──────────────────────────────────

/** The body of one `POST /areas`, exactly as it went over the wire. */
interface CreateCall {
  name: string;
  slug?: string;
  git_url?: string;
  workspace_id?: string;
}

interface FakeServer {
  /** What `GET /areas` returns — it grows as areas are created. */
  areas: MockArea[];
  /** Every `POST /areas` body, in order. */
  creates: CreateCall[];
  /** `"<METHOD> <url>"` for every request made. */
  calls: string[];
}

/**
 * The server's slug rule, as far as an area slug can tell the difference.
 *
 * Deliberately NOT the CLI's own `slugify()`: the two genuinely disagree (`app.v2` →
 * `appv2` here, `app-v2` there), which is what makes sending an explicit slug matter.
 */
function laravelSlug(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/_+/g, '-')
    .toLowerCase()
    .replace(/[^-a-z0-9\s]+/g, '')
    .replace(/[-\s]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Install a fake `GET /areas` + `POST /areas` + `GET /context` server and return its state.
 *
 * `POST /areas` is what the shared `tests/support/cloud-api-mock.ts` cannot serve — it routes
 * on the URL alone, so a create would be answered with the area *list*.
 */
function mockServer(
  options: {
    areas?: MockArea[];
    /** Workspace stamped on created areas — `null` for a provider that reports none. */
    workspace?: MockWorkspace | null;
    /** Area names whose create must fail, by name. */
    failCreate?: Record<string, { status: number; code: string; message: string }>;
  } = {},
): FakeServer {
  const state: FakeServer = {
    areas: [...(options.areas ?? [])],
    creates: [],
    calls: [],
  };
  const workspace = options.workspace === undefined ? WORKSPACE : options.workspace;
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

        const failure = options.failCreate?.[body.name];
        if (failure) {
          return json(
            { error: { code: failure.code, message: failure.message, status: failure.status } },
            failure.status,
          );
        }

        counter += 1;
        const created: MockArea = {
          id: `019c9505-3333-7000-8000-${String(counter).padStart(12, '0')}`,
          name: body.name,
          // The server slugifies what it is given (an explicit slug, else the name) — and it
          // rejects a duplicate rather than silently reusing one.
          slug: laravelSlug(body.slug || body.name),
          git_url: body.git_url ?? null,
          workspace,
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

/** How many times `GET /areas` was called — the re-read after creating is one of them. */
function areaReads(server: FakeServer): number {
  return server.calls.filter((call) => /^GET .*\/areas$/.test(call)).length;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-create-areas-')));
  home = join(root, 'home');
  mkdirSync(umbrella(), { recursive: true });
  fakeHomedir.dir = home;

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

// ── The umbrella: two repositories, one area ─────────────────────────────────

describe('init cloud — creating the areas for unmatched repositories', () => {
  it('creates one area per unmatched repository, with the remote from its .git/config', async () => {
    makeDir('orbitmap-cli'); // an area already exists for this one
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    makeDir('palletly-web', 'https://github.com/palletly/web.git');
    const server = mockServer({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    // Only the unmatched ones, each carrying the URL read off disk.
    expect(server.creates.map((c) => [c.name, c.git_url])).toEqual([
      ['palletly-api', 'git@github.com:palletly/api.git'],
      ['palletly-web', 'https://github.com/palletly/web.git'],
    ]);

    // Both land in the same run's map and get their own marker file.
    expect(configOf(umbrella())['areas']).toEqual({
      'orbitmap-cli': 'orbitmap-cli',
      'palletly-api': 'palletly-api',
      'palletly-web': 'palletly-web',
    });
    expect(configOf(join(umbrella(), 'palletly-api'))).toMatchObject({ area: 'palletly-api' });
    expect(configOf(join(umbrella(), 'palletly-web'))).toMatchObject({ area: 'palletly-web' });
  });

  it('never creates an area a directory already matches', async () => {
    // Matched by git remote, not by name — the checkout was renamed.
    makeDir('checkout-2', 'git@github.com:acme/web.git');
    const server = mockServer({
      areas: [area('web-app', { git_url: 'https://github.com/acme/web.git' })],
    });

    await initCommand({ key: API_KEY, skills: false });

    expect(server.creates).toEqual([]);
    expect(configOf(umbrella())['areas']).toEqual({ 'checkout-2': 'web-app' });
  });

  it('a second run creates nothing: the new area matches its own directory again', async () => {
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    makeDir('palletly-web', 'git@github.com:palletly/web.git');
    const server = mockServer({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });
    expect(server.creates).toHaveLength(2);
    const configAfterFirst = readFileSync(join(umbrella(), ORBITMAP_DIR, 'config.json'), 'utf-8');

    logs.length = 0;
    await initCommand({ key: API_KEY, skills: false });

    expect(server.creates).toHaveLength(2);
    expect(readFileSync(join(umbrella(), ORBITMAP_DIR, 'config.json'), 'utf-8')).toBe(
      configAfterFirst,
    );
  });

  it('does not abort the rest when one directory loses the slug race (409)', async () => {
    makeDir('orbitmap-cli');
    makeDir('taken', 'git@github.com:acme/taken.git');
    makeDir('fresh', 'git@github.com:acme/fresh.git');
    const server = mockServer({
      areas: [area('orbitmap-cli')],
      failCreate: {
        taken: {
          status: 409,
          code: 'SLUG_ALREADY_EXISTS',
          message: "An area with slug 'taken' already exists in this account.",
        },
      },
    });

    await initCommand({ key: API_KEY, skills: false });

    // Both were attempted (candidates are walked in sorted order) and the failure on
    // `taken` did not stop `fresh` from being created.
    expect(server.creates.map((c) => c.name)).toEqual(['fresh', 'taken']);
    expect(server.areas.map((a) => a.slug).sort()).toEqual(['fresh', 'orbitmap-cli']);
    expect(configOf(umbrella())['areas']).toEqual({
      'orbitmap-cli': 'orbitmap-cli',
      fresh: 'fresh',
    });
    // Reported rather than swallowed — and the run still succeeds.
    expect(output()).toContain('taken');
    expect(output()).toContain('already exists');
    expect(process.exitCode ?? 0).toBe(0);
  });
});

// ── The scripted path ────────────────────────────────────────────────────────

describe('init cloud — the scripted creation path', () => {
  it('never prompts, creates what it can prove and prints the rest as skipped', async () => {
    makeDir('orbitmap-cli');
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    makeDir('docs'); // an ordinary directory: no proof it is a repository
    const server = mockServer({ areas: [area('orbitmap-cli')] });

    const written: string[] = [];
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(((chunk: string | Uint8Array) => {
        written.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);

    try {
      await initCommand({ key: API_KEY, skills: false });
    } finally {
      stdout.mockRestore();
    }

    // Not a single question went to the terminal.
    expect(written.join('')).not.toContain('Create them?');
    expect(output()).not.toContain('Create them?');

    expect(server.creates.map((c) => c.name)).toEqual(['palletly-api']);
    expect(output()).toContain('Created:');
    expect(output()).toContain('Skipped:');
    expect(output()).toContain('docs');
    // The skipped directory is left completely alone.
    expect(hasConfig(join(umbrella(), 'docs'))).toBe(false);
    expect(configOf(umbrella())['areas']).toEqual({
      'orbitmap-cli': 'orbitmap-cli',
      'palletly-api': 'palletly-api',
    });
  });
});

// ── The interactive path ─────────────────────────────────────────────────────

describe('init cloud — the interactive creation prompt', () => {
  // The prompt itself lives inside the write manifest: the same list, under
  // the same heading, answered by the manifest's single question instead of one of its own.
  it('lists the directories with their remotes and takes Enter for yes', async () => {
    makeDir('orbitmap-cli');
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    makeDir('docs');
    const server = mockServer({ areas: [area('orbitmap-cli')] });

    // key → role (1 = parent) → Enter on "Create them? [Y/n]"
    scriptStdin([API_KEY, '1', '']);
    await initCommand({ cloud: true, skills: false });

    expect(output()).toContain(`Areas to create in workspace "${WORKSPACE.name}"`);
    expect(output()).toContain('git@github.com:palletly/api.git');
    expect(output()).toContain('(no git remote — matched by directory name)');

    // Interactively the user confirmed, so the directory with no remote is created too.
    expect(server.creates.map((c) => c.name)).toEqual(['docs', 'palletly-api']);
    expect(server.creates.find((c) => c.name === 'docs')?.git_url).toBeUndefined();
    expect(configOf(umbrella())['areas']).toEqual({
      'orbitmap-cli': 'orbitmap-cli',
      docs: 'docs',
      'palletly-api': 'palletly-api',
    });
  });

  it('creates nothing when the answer is no', async () => {
    makeDir('orbitmap-cli');
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    const server = mockServer({ areas: [area('orbitmap-cli')] });

    scriptStdin([API_KEY, '1', 'n']);
    await initCommand({ cloud: true, skills: false });

    expect(server.creates).toEqual([]);
    // The areas are a block of the write manifest and its confirmation is
    // the only question in the run, so declining declines the whole setup — not just the
    // areas. `tests/init-write-manifest.test.ts` owns the full "nothing was written" walk;
    // what matters here is that no area was created and no directory was marked as one.
    expect(hasConfig(join(umbrella(), 'palletly-api'))).toBe(false);
    expect(hasConfig(umbrella())).toBe(false);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

// ── The zero-area account (the onboarding case) ──────────────────────────────

describe('init cloud — an account whose /areas is empty', () => {
  it('creates without a workspace_id and re-reads /areas to learn the workspace', async () => {
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    makeDir('palletly-web', 'git@github.com:palletly/web.git');
    // No areas at all ⇒ no workspace reference anywhere in the response.
    const server = mockServer({ areas: [] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(server.creates.map((c) => c.name)).toEqual(['palletly-api', 'palletly-web']);
    // The account has exactly one workspace; naming it is impossible and unnecessary.
    expect(server.creates.every((c) => c.workspace_id === undefined)).toBe(true);
    // Validation read, then the re-read that finally names the workspace.
    expect(areaReads(server)).toBe(2);

    expect(configOf(umbrella())).toMatchObject({
      mode: 'cloud',
      workspace_id: WORKSPACE.id,
      workspace: WORKSPACE.slug,
      areas: { 'palletly-api': 'palletly-api', 'palletly-web': 'palletly-web' },
    });

    // The dead end this task replaces is gone.
    expect(output()).not.toContain('sees no areas yet');
  });

  it('creates the one area for the repository it is standing in', async () => {
    const repo = makeDir('palletly-api', 'git@github.com:palletly/api.git');
    process.chdir(repo);
    const server = mockServer({ areas: [] });

    await initCommand({ key: API_KEY, skills: false });

    expect(server.creates).toEqual([
      {
        name: 'palletly-api',
        slug: 'palletly-api',
        git_url: 'git@github.com:palletly/api.git',
      },
    ]);
    expect(configOf(repo)).toMatchObject({
      workspace: WORKSPACE.slug,
      areas: { '.': 'palletly-api' },
    });
  });

  it('still records the connection only when there is nothing to create', async () => {
    mockServer({ areas: [] });

    await initCommand({ key: API_KEY, skills: false });

    expect(output()).toContain('sees no areas yet');
    expect(configOf(umbrella())['areas']).toBeUndefined();
  });
});

// ── A project folder with no git is one area, not its subfolders ─────────────

describe('init cloud — a non-git project folder is its own area', () => {
  /**
   * The case: a Next.js app with no `.git` anywhere. Read as an umbrella, it would be
   * split into areas named after its source folders (`app`, `public`) when a human is
   * watching — and into nothing at all when scripted, since neither is a checkout.
   */
  function nextAppFolder(): string {
    const dir = makeDir('portfolio-main');
    mkdirSync(join(dir, 'app'), { recursive: true });
    mkdirSync(join(dir, 'public'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"portfolio"}\n', 'utf-8');
    process.chdir(dir);
    return dir;
  }

  it('scripted, zero-area account: creates one area named after the folder', async () => {
    const dir = nextAppFolder();
    const server = mockServer({ areas: [] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(server.creates).toEqual([{ name: 'portfolio-main', slug: 'portfolio-main' }]);
    expect(configOf(dir)).toMatchObject({ areas: { '.': 'portfolio-main' } });
    expect(hasConfig(join(dir, 'app'))).toBe(false);
    expect(hasConfig(join(dir, 'public'))).toBe(false);
    expect(output()).not.toContain('not a git repository');
  });

  it('scripted, run from the home directory: never turns $HOME into an area', async () => {
    const home = fakeHomedir.dir;
    mkdirSync(join(home, 'Documents'), { recursive: true });
    writeFileSync(join(home, 'notes.txt'), 'personal\n', 'utf-8');
    process.chdir(home);
    const server = mockServer({ areas: [] });

    await initCommand({ key: API_KEY, skills: false });

    expect(server.creates).toEqual([]);
  });

  it('interactive, zero-area account: lists and creates the folder itself, not app/public', async () => {
    const dir = nextAppFolder();
    const server = mockServer({ areas: [] });

    // key → Enter on the write manifest
    scriptStdin([API_KEY, '']);
    await initCommand({ cloud: true, skills: false });

    expect(server.creates.map((c) => c.name)).toEqual(['portfolio-main']);
    expect(configOf(dir)).toMatchObject({ areas: { '.': 'portfolio-main' } });
  });

  it('scripted, account with areas elsewhere: the default parent role does not split it', async () => {
    const dir = nextAppFolder();
    const server = mockServer({ areas: [area('orbitmap-cli'), area('acme-app')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(server.creates.map((c) => c.name)).toEqual(['portfolio-main']);
    expect(configOf(dir)['areas']).toEqual({ '.': 'portfolio-main' });
  });

  it('interactive, account with areas elsewhere: Enter on the role question creates the folder', async () => {
    const dir = nextAppFolder();
    const server = mockServer({ areas: [area('orbitmap-cli'), area('acme-app')] });

    // key → role (Enter = the parent default) → skip both unplaced areas → Enter on the
    // write manifest
    scriptStdin([API_KEY, '', '', '', '']);
    await initCommand({ cloud: true, skills: false });

    expect(server.creates.map((c) => c.name)).toEqual(['portfolio-main']);
    expect(configOf(dir)['areas']).toEqual({ '.': 'portfolio-main' });
  });

  it('a git repository root stays one area even with its own subfolders', async () => {
    const repo = makeDir('palletly-api', 'git@github.com:palletly/api.git');
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, 'public'), { recursive: true });
    process.chdir(repo);
    const server = mockServer({ areas: [] });

    await initCommand({ key: API_KEY, skills: false });

    expect(server.creates.map((c) => c.name)).toEqual(['palletly-api']);
  });

  it('one git checkout below is enough to make the folder an umbrella', async () => {
    makeDir('palletly-api', 'git@github.com:palletly/api.git');
    makeDir('docs');
    const server = mockServer({ areas: [] });

    await initCommand({ key: API_KEY, skills: false });

    // The umbrella itself is never created; its non-git child is still skipped when scripted.
    expect(server.creates.map((c) => c.name)).toEqual(['palletly-api']);
    expect(output()).toContain('not a git repository');
    expect(hasConfig(join(umbrella(), 'docs'))).toBe(false);
  });
});

// ── The slug round trip ──────────────────────────────────────────────────────

describe('init cloud — the created area has to match itself next time', () => {
  it('sends the slug the CLI will match against, not one the server derives differently', async () => {
    makeDir('orbitmap-cli');
    makeDir('app.v2', 'git@github.com:acme/app-v2.git');
    const server = mockServer({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });

    // Left to the server, the name alone would have produced a slug the CLI's third
    // matching signal (`slugify(basename)`) can never reproduce.
    expect(laravelSlug('app.v2')).toBe('appv2');
    expect(server.creates[0]?.slug).toBe('app-v2');
    expect(server.areas.find((a) => a.name === 'app.v2')?.slug).toBe('app-v2');
    expect(configOf(umbrella())['areas']).toEqual({
      'orbitmap-cli': 'orbitmap-cli',
      'app.v2': 'app-v2',
    });

    // Second run: matched by slugified name (and by remote), so nothing is created twice.
    await initCommand({ key: API_KEY, skills: false });
    expect(server.creates).toHaveLength(1);
  });
});
