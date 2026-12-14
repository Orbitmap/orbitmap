/**
 * Re-connecting a folder to another workspace, and a run that ends with no area.
 *
 * The failure guarded against: `orbitmap init --key <B>` in a folder already connected to
 * workspace A switches `workspace`/`workspace_id`/`agent` to B but merges A's `areas` map
 * into the new config — the folder then points at areas that live in another account's
 * workspace, B shows "0 connected", and the scripted run still finishes as if the setup had
 * succeeded.
 *
 * What this file pins:
 *
 * - **Another workspace ⇒ the map is rebuilt** from this run's placements, never merged —
 *   and so are `link.json`'s out-of-tree areas and the sub-directory markers the old map
 *   wrote (those sit nearer to their directory and would win on the area ladder).
 * - **The same workspace ⇒ today's merge**, unchanged.
 * - **No area at all ⇒ not a success:** `No area was created for <dir>. <reason>.`, exit 1
 *   for a scripted run.
 *
 * Hermetic like `tests/init-create-areas.test.ts`: `os.homedir()` is mocked into a tmpdir,
 * the OrbitMap home is redirected inside it, and `fetch` is a local fake server.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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

import {
  area,
  OTHER_WORKSPACE,
  WORKSPACE,
  type MockArea,
} from './support/cloud-api-mock.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand, bindsOtherWorkspace } = await import('../src/commands/init.js');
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

const API_KEY = 'orbitmap_workspace_switch_test_key';

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];

/** The folder every scenario runs in; it lives *under* the fake `$HOME`. */
function project(): string {
  return join(home, 'portfolio-main');
}

function output(): string {
  return logs.join('\n');
}

function configPath(dir: string): string {
  return join(dir, ORBITMAP_DIR, 'config.json');
}

function configOf(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(configPath(dir), 'utf-8')) as Record<string, unknown>;
}

function writeConfig(dir: string, body: Record<string, unknown>): void {
  mkdirSync(join(dir, ORBITMAP_DIR), { recursive: true });
  writeFileSync(configPath(dir), JSON.stringify({ ...body, schema_version: 1 }, null, 2), 'utf-8');
}

function makeDir(name: string, options: { git?: boolean } = {}): string {
  const dir = join(project(), name);
  mkdirSync(dir, { recursive: true });
  if (options.git) {
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  }
  return dir;
}

/** The config the onboarding test left behind: connected to workspace A (OTHER_WORKSPACE). */
function connectToWorkspaceA(areas: Record<string, string>): void {
  writeConfig(project(), {
    mode: 'cloud',
    agent: 'old-agent',
    workspace_id: OTHER_WORKSPACE.id,
    workspace: OTHER_WORKSPACE.slug,
    areas,
  });
  for (const [dir, slug] of Object.entries(areas)) {
    if (dir === '.') continue;
    writeConfig(join(project(), dir), { area: slug });
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * `GET /areas` answers `areas`; `POST /areas` creates into WORKSPACE, or answers 409 for the
 * names listed in `conflict`. Everything else (`/me` included) is a 404 or an empty body.
 */
function mockServer(options: { areas: MockArea[]; conflict?: string[] }): MockArea[] {
  const areas = options.areas;
  let counter = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (/\/me(\?|$)/.test(url)) {
        return json({ error: { code: 'NOT_FOUND', message: 'Not found.', status: 404 } }, 404);
      }
      if (url.includes('/context')) {
        return json({ data: { agent: { name: 'New Agent', slug: 'new-agent' } } });
      }
      if (method === 'POST' && /\/areas$/.test(url)) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { name: string; slug?: string };
        if (options.conflict?.includes(body.name)) {
          return json(
            {
              error: {
                code: 'SLUG_ALREADY_EXISTS',
                message: 'An area with this slug already exists.',
                status: 409,
              },
            },
            409,
          );
        }
        counter += 1;
        const row = area(body.slug || body.name, {
          id: `019c9505-3333-7000-8000-${String(counter).padStart(12, '0')}`,
          name: body.name,
        });
        areas.push(row);
        return json({ data: row }, 201);
      }
      if (url.includes('/areas')) {
        return json({ data: areas, meta: { count: areas.length } });
      }
      return json({ data: null });
    },
  );
  return areas;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-ws-switch-')));
  home = join(root, 'home');
  mkdirSync(project(), { recursive: true });
  fakeHomedir.dir = home;

  originalCwd = process.cwd();
  process.chdir(project());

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

describe('init cloud — a folder re-connected to another workspace', () => {
  it('rebuilds the areas map from this run, never merging the previous workspace\'s', async () => {
    // Workspace A's map, markers and an out-of-tree area — none of it exists in B.
    makeDir('app');
    makeDir('public');
    connectToWorkspaceA({ app: 'a-app', public: 'a-public' });
    writeFileSync(
      join(project(), ORBITMAP_DIR, 'link.json'),
      JSON.stringify({ areas: { 'a-far': join(root, 'elsewhere') } }),
      'utf-8',
    );
    // Workspace B has one area, and this folder has its directory.
    makeDir('api');
    const serverAreas = mockServer({ areas: [area('api')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    const config = configOf(project());
    expect(config).toMatchObject({
      mode: 'cloud',
      workspace_id: WORKSPACE.id,
      workspace: WORKSPACE.slug,
    });
    const map = config['areas'] as Record<string, string>;
    expect(map['api']).toBe('api');
    // Only B's areas: every slug in the map is one workspace B actually has.
    const bSlugs = serverAreas.map((entry) => entry.slug);
    for (const slug of Object.values(map)) expect(bSlugs).toContain(slug);
    expect(Object.values(map)).not.toContain('a-app');
    expect(Object.values(map)).not.toContain('a-public');

    // The markers left from workspace A do not send A's areas from their directories.
    expect(configOf(join(project(), 'app'))['area']).not.toBe('a-app');
    expect(configOf(join(project(), 'public'))['area']).not.toBe('a-public');

    // link.json's out-of-tree areas were A's too.
    const link = JSON.parse(
      readFileSync(join(project(), ORBITMAP_DIR, 'link.json'), 'utf-8'),
    ) as Record<string, unknown>;
    expect(link['areas']).toBeUndefined();

    expect(output()).toContain(`connected to workspace ${OTHER_WORKSPACE.slug} before`);
  });

  it('keeps the map when the folder is re-run against the same workspace', async () => {
    writeConfig(project(), {
      mode: 'cloud',
      agent: 'new-agent',
      workspace_id: WORKSPACE.id,
      workspace: WORKSPACE.slug,
      areas: { docs: 'kept' },
    });
    makeDir('docs');
    writeConfig(join(project(), 'docs'), { area: 'kept' });
    makeDir('api');
    mockServer({ areas: [area('api'), area('kept')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(configOf(project())['areas']).toMatchObject({ docs: 'kept', api: 'api' });
    expect(configOf(join(project(), 'docs'))['area']).toBe('kept');
    expect(output()).not.toContain('before — its areas were replaced');
    expect(output()).not.toContain('No area was created');
  });
});

describe('init cloud — a run that ends with no area for the folder', () => {
  it('exits 1 with the reason when a scripted run creates nothing', async () => {
    // The onboarding-test shape: connected to A, re-run with B's key, and the one
    // directory that could become an area is refused.
    const repo = makeDir('repo', { git: true });
    writeConfig(repo, {
      mode: 'cloud',
      agent: 'old-agent',
      workspace_id: OTHER_WORKSPACE.id,
      workspace: OTHER_WORKSPACE.slug,
      areas: { '.': 'a-root' },
    });
    process.chdir(repo);
    mockServer({ areas: [area('web'), area('mobile')], conflict: ['repo'] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain(
      `No area was created for ${repo}. Skipped repo (An area with this slug already exists).`,
    );
    expect(output()).not.toContain('✓ Connected');
    // The connection is still recorded — and carries none of A's areas.
    const config = configOf(repo);
    expect(config['workspace_id']).toBe(WORKSPACE.id);
    expect(config['areas']).toBeUndefined();
  });

  it('drops the previous workspace\'s map when nothing is placed in the new one', async () => {
    connectToWorkspaceA({ app: 'a-app' });
    makeDir('app');
    // Two areas, so a scripted run does not map the folder to "the only area" either.
    mockServer({ areas: [area('web'), area('mobile')], conflict: ['app', 'portfolio-main'] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode).toBe(1);
    expect(output()).toMatch(
      new RegExp(`No area was created for ${project().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\. .+\\.`),
    );
    const config = configOf(project());
    expect(config['workspace_id']).toBe(WORKSPACE.id);
    expect(config['areas']).toBeUndefined();
    expect(existsSync(configPath(join(project(), 'app')))).toBe(true);
    expect(configOf(join(project(), 'app'))['area']).toBeUndefined();
  });

  it('says why when no directory matches and nothing can be created', async () => {
    // A plain folder, not a checkout, with no subdirectories: nothing to match, nothing a
    // scripted run may create.
    mockServer({ areas: [area('web'), area('mobile')], conflict: ['portfolio-main'] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode).toBe(1);
    expect(output()).toMatch(/No area was created for .+\. (No directory here matches an area of workspace Orbitmap|Skipped portfolio-main \(.+\))\./);
  });
});

describe('bindsOtherWorkspace', () => {
  it('compares ids when both sides have one', () => {
    expect(bindsOtherWorkspace({ workspace_id: 'A', workspace: 'same' }, { id: 'B', label: 'same' })).toBe(true);
    expect(bindsOtherWorkspace({ workspace_id: 'a' }, { id: 'A', label: 'renamed' })).toBe(false);
  });

  it('falls back to any reference for a legacy slug-only config', () => {
    expect(bindsOtherWorkspace({ workspace: 'orbitmap' }, { id: 'x', label: 'orbitmap' })).toBe(false);
    expect(bindsOtherWorkspace({ workspace: 'side' }, { id: 'x', label: 'orbitmap' })).toBe(true);
  });

  it('proves nothing when either side names no workspace', () => {
    expect(bindsOtherWorkspace(undefined, { id: 'x' })).toBe(false);
    expect(bindsOtherWorkspace({ mode: 'cloud' }, { id: 'x' })).toBe(false);
    expect(bindsOtherWorkspace({ workspace_id: 'a' }, {})).toBe(false);
  });
});
