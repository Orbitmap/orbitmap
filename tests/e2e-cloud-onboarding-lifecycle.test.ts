/**
 * Cloud onboarding end to end: connect, get areas, leave, come back.
 *
 * The promise is an onboarding with no project step: a fresh account signs up, gets exactly
 * one workspace and no areas, and the CLI is what turns the machine's checkouts into areas.
 * This file walks that whole story once, end to end, instead of testing any single surface:
 *
 *   1. a workspace with zero areas and an umbrella directory holding two git repositories;
 *   2. `init`            → one area per repository, each carrying the `origin` URL out of its
 *                          own `.git/config`, both directories mapped, no second workspace;
 *   3. `init` again      → nothing created, the mapping byte-identical;
 *   4. `uninstall --all` → the project root, every area directory below it and the fake home
 *                          hold no OrbitMap file, and the server is provably untouched:
 *                          ZERO requests of any kind;
 *   5. `init` once more  → reconnects to the same workspace and the same two areas.
 *
 * A second walk covers the "one project, not the machine" half: `uninstall --project` clears
 * the repository and leaves the credentials and skills every other project shares.
 *
 * The wizard steps and the workspace name on Connect are single-surface and belong to the
 * wizard's own tests.
 *
 * Hermetic like `tests/init-create-areas.test.ts` and `tests/uninstall.test.ts`, and for the
 * same hard reason: the developer running this suite is live-connected to production
 * OrbitMap. `os.homedir()` is mocked into a tmpdir, the OrbitMap home is redirected inside
 * it, `uninstall` is handed an explicit `homeDir`, and `fetch` is a local fake server — no
 * network, and not one byte written outside the tmpdir.
 *
 * The fake server is this file's own rather than `tests/support/cloud-api-mock.ts`: that one
 * routes on the URL alone and would answer a create with the area LIST. It is deliberately
 * the same shape as the fake in `tests/init-create-areas.test.ts` (same reason), with one
 * addition — it can be SEALED, so that step 4 can assert the absence of a request rather
 * than merely not looking for one.
 *
 * An umbrella `init` writes a per-area marker `<repo>/.orbitmap/config.json` into EACH
 * repository under the root, so `uninstall --all` must remove the marker of every area its
 * root config's `areas` map names — and only those, so another project's `.orbitmap/` is
 * never touched. The assertions below hold that.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

import { WORKSPACE, type MockArea, type MockWorkspace } from './support/cloud-api-mock.js';
import { SKILLS } from '../src/agent-instructions.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand } = await import('../src/commands/init.js');
const { uninstallCommand } = await import('../src/commands/uninstall.js');
const { ORBITMAP_DIR, CREDENTIALS_FILENAME } = await import('../src/paths.js');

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

/** The key the account was handed at sign-up — the only thing the user carries over. */
const API_KEY = 'orbitmap_intent_hjnp3z_test_key';

/** The two checkouts the umbrella holds, with the remotes their `.git/config` will carry. */
const REPOS: ReadonlyArray<{ dir: string; origin: string }> = [
  { dir: 'palletly-api', origin: 'git@github.com:palletly/api.git' },
  { dir: 'palletly-web', origin: 'https://github.com/palletly/web.git' },
];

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

function rawConfigOf(dir: string): string {
  return readFileSync(join(dir, ORBITMAP_DIR, 'config.json'), 'utf-8');
}

/** Create `<umbrella>/<name>` as a git checkout with an `origin` remote. */
function makeRepo(name: string, gitUrl: string): string {
  const dir = join(umbrella(), name);
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(
    join(dir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${gitUrl}\n` +
      '\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
    'utf-8',
  );
  return dir;
}

/**
 * The `origin` URL as it stands on disk in `<dir>/.git/config`.
 *
 * Read back out of the fixture rather than repeated as a literal: the URL must
 * *travel from the checkout to the server*, and comparing the POST body against a constant
 * would still pass if the CLI invented the same string from the directory name.
 */
function originUrlOf(dir: string): string {
  const config = readFileSync(join(dir, '.git', 'config'), 'utf-8');
  const match = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(config);
  if (!match?.[1]) throw new Error(`no origin url in ${dir}/.git/config`);
  return match[1];
}

/** Every OrbitMap-written path under `root` — `.orbitmap/`, `.mcp.json`, our skill dirs. */
function orbitmapArtifactsUnder(dir: string): string[] {
  const found: string[] = [];

  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry);
      if (entry === ORBITMAP_DIR || entry === '.mcp.json' || entry.startsWith('orbitmap')) {
        // A skill directory is only ours inside `.claude/skills/`; a *checkout* called
        // `orbitmap-cli` is the user's own and must never be counted as an install.
        const rel = relative(dir, path);
        const isSkill = rel.split(sep).includes('skills');
        if (entry !== ORBITMAP_DIR && entry !== '.mcp.json' && !isSkill) continue;
        found.push(rel);
        continue;
      }
      if (entry === '.git') continue;
      let isDir = false;
      try {
        isDir = statSync(path).isDirectory();
      } catch {
        isDir = false;
      }
      if (isDir) walk(path);
    }
  };

  walk(dir);
  return found.sort();
}

// ── A fake Agent API that can create, and can be sealed ──────────────────────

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
  /** `"<METHOD> <url>"` for every request made — sealed ones included. */
  calls: string[];
  /**
   * While true every request is recorded and then thrown out of.
   *
   * This is how step 4 proves "uninstall never reaches the API" positively: `uninstall` is
   * run with the server sealed, and the call log must not grow by a single entry.
   */
  sealed: boolean;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Install the fake `GET /areas` + `POST /areas` + `GET /context` server. */
function mockServer(options: { areas?: MockArea[]; workspace?: MockWorkspace } = {}): FakeServer {
  const state: FakeServer = {
    areas: [...(options.areas ?? [])],
    creates: [],
    calls: [],
    sealed: false,
  };
  const workspace = options.workspace ?? WORKSPACE;
  let counter = 0;

  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      state.calls.push(`${method} ${url}`);

      if (state.sealed) {
        throw new Error(`the server must not be reached: ${method} ${url}`);
      }

      if (url.includes('/context')) {
        return json({ data: { agent: { name: 'Test Agent', slug: 'test-agent' } } });
      }

      if (method === 'POST' && /\/areas$/.test(url)) {
        const body = JSON.parse(String(init?.body ?? '{}')) as CreateCall;
        state.creates.push(body);

        counter += 1;
        const created: MockArea = {
          id: `019c9505-4444-7000-8000-${String(counter).padStart(12, '0')}`,
          name: body.name,
          slug: body.slug || body.name,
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

/** Everything the server holds, as a value a later assertion can compare against. */
function serverState(server: FakeServer): string {
  return JSON.stringify(server.areas);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-onboarding-')));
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
  // The machine half lands at `<home>/.orbitmap` — exactly where `uninstall`'s explicit
  // `homeDir` looks for it, and nowhere near the developer's real one.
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

/** `init` as onboarding runs it: the key from sign-up, skills for Claude on this machine. */
async function connect(): Promise<void> {
  await initCommand({ key: API_KEY, agent: 'claude', scope: 'user' });
}

describe('a fresh account connects, works, leaves and comes back', () => {
  it('walks connect → areas with their git URLs → uninstall → reconnect', async () => {
    // ── 1. A fresh account: one workspace, zero areas, two checkouts on disk ──
    for (const repo of REPOS) makeRepo(repo.dir, repo.origin);
    const server = mockServer({ areas: [] });
    expect(server.areas).toEqual([]);

    // ── 2. Connect ───────────────────────────────────────────────────────────
    await connect();
    expect(process.exitCode ?? 0).toBe(0);

    // OUTCOME 2 — an area for each repository it finds, *created* rather than found.
    expect(server.creates.map((c) => c.name)).toEqual(REPOS.map((r) => r.dir));
    expect(server.areas.map((a) => a.name)).toEqual(REPOS.map((r) => r.dir));

    // OUTCOME 3 — each area carries its own repository's git URL, read off that
    // checkout's `.git/config` and asserted on the body that actually went over the wire.
    const sentUrls = server.creates.map((c) => c.git_url);
    const onDisk = REPOS.map((r) => originUrlOf(join(umbrella(), r.dir)));
    expect(sentUrls).toEqual(onDisk);
    // Two different repositories, two different URLs — not one value copied twice.
    expect(new Set(sentUrls).size).toBe(2);
    // And the server kept what it was sent.
    expect(server.areas.map((a) => a.git_url)).toEqual(onDisk);

    // Both directories are mapped, in the same run that created them.
    const mapping = { 'palletly-api': 'palletly-api', 'palletly-web': 'palletly-web' };
    expect(configOf(umbrella())['areas']).toEqual(mapping);
    for (const repo of REPOS) {
      expect(configOf(join(umbrella(), repo.dir))).toMatchObject({ area: repo.dir });
    }

    // No second workspace: the account was provisioned with exactly one at sign-up, so
    // `init` names none on create and never asks the server to make one. Asserted on the
    // whole request log — the only writes the connect made anywhere were the two areas
    // and the single onboarding-scan report, which carries a verdict and no
    // repository content and is what lets an EMPTY folder be given the prepared demo.
    const mutations = server.calls.filter((call) => !call.startsWith('GET '));
    const areaCreates = mutations.filter((call) => /^POST .*\/areas$/.test(call));
    const scanReports = mutations.filter((call) => /^POST .*\/onboarding\/scan$/.test(call));
    expect(areaCreates).toHaveLength(REPOS.length);
    expect(scanReports).toHaveLength(1);
    expect(mutations).toHaveLength(REPOS.length + 1);
    expect(server.calls.filter((call) => call.includes('/workspaces'))).toEqual([]);
    expect(server.creates.every((c) => c.workspace_id === undefined)).toBe(true);
    expect(new Set(server.areas.map((a) => a.workspace?.id)).size).toBe(1);
    expect(configOf(umbrella())).toMatchObject({ mode: 'cloud', workspace: WORKSPACE.slug });
    // An account with no areas is not a dead end.
    expect(output()).not.toContain('sees no areas yet');

    // The machine half is there to be removed later.
    expect(existsSync(join(home, ORBITMAP_DIR, CREDENTIALS_FILENAME))).toBe(true);
    for (const skill of SKILLS) {
      expect(existsSync(join(home, '.claude', 'skills', skill.name))).toBe(true);
    }

    // ── 3. Connect again: nothing is created twice ───────────────────────────
    const configAfterFirst = rawConfigOf(umbrella());
    const stateAfterFirst = serverState(server);
    logs = [];

    await connect();

    expect(server.creates).toHaveLength(REPOS.length);
    expect(serverState(server)).toBe(stateAfterFirst);
    expect(rawConfigOf(umbrella())).toBe(configAfterFirst);

    // ── 4. Uninstall: one command, and the server is never spoken to ─────────
    const callsBefore = server.calls.length;
    server.sealed = true;
    logs = [];

    // OUTCOME 5 — one invocation clears the repository AND the machine.
    await uninstallCommand({ all: true, yes: true, cwd: umbrella(), homeDir: home });

    // OUTCOME 7 — nothing in the workspace is deleted, proved by absence: not one
    // request of any kind left the CLI during the whole uninstall. (The seal would also
    // have thrown, so a swallowed failure cannot hide here either.)
    expect(server.calls.slice(callsBefore)).toEqual([]);
    expect(server.calls.length).toBe(callsBefore);
    // …and the server still holds both areas, with their URLs.
    expect(serverState(server)).toBe(stateAfterFirst);
    expect(server.areas).toHaveLength(REPOS.length);

    // The project tree and the fake home hold no OrbitMap file at all — one walk over the
    // whole tmpdir, so a stray copy anywhere under either would be caught. This includes
    // the per-area markers `init` wrote INTO each repository below the umbrella: a removal
    // that stopped at the root would leave one of those in every repo the user has just
    // asked to be cleaned.
    expect(orbitmapArtifactsUnder(home)).toEqual([]);
    expect(existsSync(join(umbrella(), ORBITMAP_DIR))).toBe(false);
    expect(existsSync(join(umbrella(), '.mcp.json'))).toBe(false);
    expect(existsSync(join(home, ORBITMAP_DIR))).toBe(false);
    for (const skill of SKILLS) {
      expect(existsSync(join(home, '.claude', 'skills', skill.name))).toBe(false);
    }
    // The checkouts themselves are untouched.
    for (const repo of REPOS) {
      expect(originUrlOf(join(umbrella(), repo.dir))).toBe(repo.origin);
    }
    // The command says out loud what it did not touch.
    expect(output()).toContain('not touched');

    // ── 5. Reconnect: the same key finds the same workspace and the same areas ──
    server.sealed = false;
    logs = [];

    await connect();

    expect(process.exitCode ?? 0).toBe(0);
    // Nothing new created — the areas made in step 2 match their own directories again.
    expect(server.creates).toHaveLength(REPOS.length);
    expect(serverState(server)).toBe(stateAfterFirst);
    expect(configOf(umbrella())).toMatchObject({ mode: 'cloud', workspace: WORKSPACE.slug });
    expect(configOf(umbrella())['areas']).toEqual(mapping);
    expect(existsSync(join(home, ORBITMAP_DIR, CREDENTIALS_FILENAME))).toBe(true);
    expect(output()).not.toContain('sees no areas yet');
  });

  it('removes OrbitMap from one project and keeps what the other projects share', async () => {
    for (const repo of REPOS) makeRepo(repo.dir, repo.origin);
    const server = mockServer({ areas: [] });

    await connect();
    const stateAfterConnect = serverState(server);
    const claudeMd = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8');

    const callsBefore = server.calls.length;
    server.sealed = true;

    // OUTCOME 6 — project scope: this repository only.
    await uninstallCommand({ project: true, yes: true, cwd: umbrella(), homeDir: home });

    // OUTCOME 7 again, on the scoped path: still not one request.
    expect(server.calls.slice(callsBefore)).toEqual([]);
    expect(serverState(server)).toBe(stateAfterConnect);

    // The repository is clean…
    expect(existsSync(join(umbrella(), ORBITMAP_DIR))).toBe(false);
    expect(existsSync(join(umbrella(), '.mcp.json'))).toBe(false);
    // …including the per-area markers below the root, which the project scope clears too.
    for (const repo of REPOS) {
      expect(existsSync(join(umbrella(), repo.dir, ORBITMAP_DIR))).toBe(false);
    }

    // …and everything every other project on this machine shares is still there.
    expect(existsSync(join(home, ORBITMAP_DIR, CREDENTIALS_FILENAME))).toBe(true);
    expect(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8')).toBe(claudeMd);
    for (const skill of SKILLS) {
      expect(existsSync(join(home, '.claude', 'skills', skill.name, 'SKILL.md'))).toBe(true);
    }
  });
});
