/**
 * Binding the workspace by id.
 *
 * A slug is derived from the workspace's human name and regenerated on every rename — and
 * the Connect screen invites a rename right after the folder is connected — so a config that
 * identified the workspace by SLUG would send a ref that stops resolving. The config binds
 * by `workspace_id` (a uuid, which never changes) and keeps the slug beside it as a label.
 *
 * Two halves are asserted here:
 *
 * - **Reading**: a config written by 0.12.0/0.13.0 (`{"workspace": "<slug>",
 *   "schema_version": 1}`) keeps working untouched on its first run.
 * - **Upgrading**: after the first *successful* call the file is rewritten into the id
 *   shape, so the fleet migrates itself — but only when the configured ref matches a
 *   workspace the API actually returned. A UUID does **not** take the server's stale-ref
 *   fallback (it is slug-only, deliberately), so a
 *   wrong id would 404 forever where a stale slug keeps working. Nothing is guessed.
 *
 * Offline: `fetch` is spied on and the OrbitMap home is redirected into a tmpdir, so neither
 * the network nor the real `~/.orbitmap` is touched.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAdapter } from '../src/adapters/factory.js';
import { OrbitMapAPIError } from '../src/errors.js';
import { setWorkspaceIdFlag } from '../src/workspace-resolve.js';

const WORKSPACE = {
  id: '019c9505-0000-7000-8000-000000000001',
  name: 'Orbitmap',
  slug: 'orbitmap',
};
const OTHER = {
  id: '019c9505-0000-7000-8000-000000000002',
  name: 'Side Project',
  slug: 'side-project',
};

let root = '';
let cwdBefore = '';
let fetchSpy: ReturnType<typeof vi.spyOn>;

/** Every request the spy saw, as `[method, path]`. */
function requests(): string[][] {
  return fetchSpy.mock.calls.map((call) => [
    ((call[1] as RequestInit | undefined)?.method ?? 'GET') as string,
    new URL(String(call[0])).pathname,
  ]);
}

function headers(call = 0): Record<string, string> {
  return ((fetchSpy.mock.calls[call]![1] as RequestInit).headers ?? {}) as Record<string, string>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** One `GET /areas` row, shaped like the real one: the workspace is nested inside it. */
function areaRow(slug: string, workspace: typeof WORKSPACE | null = WORKSPACE): unknown {
  return {
    id: `019c9505-1111-7000-8000-00000000000${slug.length}`,
    name: slug,
    slug,
    git_url: null,
    workspace,
  };
}

/**
 * Route `/areas` to `areas` and answer everything else with an empty envelope. A `Response`
 * body can only be read once, so each call gets a freshly built one.
 */
function mockApi(areas: unknown[] = [areaRow('orbitmap-cli')]): void {
  fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
    if (new URL(String(input)).pathname.endsWith('/areas')) return json({ data: areas });
    return json({ data: [] });
  });
}

function project(...parts: string[]): string {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

function configFile(dir: string): string {
  return join(dir, '.orbitmap', 'config.json');
}

function writeConfig(dir: string, config: Record<string, unknown>): string {
  mkdirSync(join(dir, '.orbitmap'), { recursive: true });
  const file = configFile(dir);
  writeFileSync(file, JSON.stringify(config, null, 2), 'utf-8');
  return file;
}

function readConfig(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbitmap-binding-'));
  cwdBefore = process.cwd();
  // The machine-wide half goes to a tmpdir too — `ORBITMAP_CONFIG_HOME` relocates both the
  // global config and the credential store, so nothing here can reach the real `~/.orbitmap`.
  process.env['ORBITMAP_CONFIG_HOME'] = project('home');
  process.env['ORBITMAP_API_KEY'] = 'orbitmap_binding_test_key';
  process.env['ORBITMAP_API_URL'] = 'https://test.orbitmap.ai/api/agent';
  fetchSpy = vi.spyOn(globalThis, 'fetch');
  mockApi();
});

afterEach(() => {
  process.chdir(cwdBefore);
  fetchSpy.mockRestore();
  setWorkspaceIdFlag(undefined);
  delete process.env['ORBITMAP_CONFIG_HOME'];
  delete process.env['ORBITMAP_API_KEY'];
  delete process.env['ORBITMAP_API_URL'];
  delete process.env['ORBITMAP_WORKSPACE_ID'];
  rmSync(root, { recursive: true, force: true });
});

describe('an existing slug-only config (0.12.0 / 0.13.0)', () => {
  it('works untouched on the call itself, and is upgraded in place afterwards', async () => {
    const repo = project('repo');
    const file = writeConfig(repo, {
      schema_version: 1,
      mode: 'cloud',
      agent: 'graceagent',
      workspace: WORKSPACE.slug,
      areas: { '.': 'orbitmap-cli' },
    });
    process.chdir(repo);

    await (await createAdapter()).listIntents();

    // The call itself sent exactly what the file said — the upgrade never changes the ref
    // of the request that triggers it.
    expect(headers()['X-Orbitmap-Workspace']).toBe(WORKSPACE.slug);

    const after = readConfig(file);
    expect(after['workspace_id']).toBe(WORKSPACE.id);
    // The slug survives as a label, and every other key with it: the file is committed, so
    // a migration that dropped `agent` or `areas` would propagate through git.
    expect(after['workspace']).toBe(WORKSPACE.slug);
    expect(after['agent']).toBe('graceagent');
    expect(after['areas']).toEqual({ '.': 'orbitmap-cli' });
    expect(after['mode']).toBe('cloud');
  });

  it('sends the id on the next run, with no lookup at all', async () => {
    const repo = project('repo');
    writeConfig(repo, { mode: 'cloud', workspace: WORKSPACE.slug });
    process.chdir(repo);

    await (await createAdapter()).listIntents();
    fetchSpy.mockClear();

    // A second process, reading the file the first one rewrote.
    await (await createAdapter()).listIntents();

    expect(headers()['X-Orbitmap-Workspace']).toBe(WORKSPACE.id);
    expect(requests().some(([, path]) => path.endsWith('/areas'))).toBe(false);
  });

  it('keeps a key this version knows nothing about', async () => {
    const repo = project('repo');
    const file = writeConfig(repo, {
      mode: 'cloud',
      workspace: WORKSPACE.slug,
      future_field: { kept: true },
    });
    process.chdir(repo);

    await (await createAdapter()).listIntents();

    expect(readConfig(file)['future_field']).toEqual({ kept: true });
  });

  it('upgrades the machine-wide config too, when that is the rung that named it', async () => {
    const repo = project('repo');
    writeConfig(repo, { mode: 'cloud' });
    const globalFile = join(process.env['ORBITMAP_CONFIG_HOME']!, 'config.json');
    writeFileSync(globalFile, JSON.stringify({ workspace: WORKSPACE.slug }), 'utf-8');
    process.chdir(repo);

    await (await createAdapter()).listIntents();

    expect(readConfig(globalFile)['workspace_id']).toBe(WORKSPACE.id);
    // …and the project config is not given a binding it never had.
    expect(readConfig(configFile(repo))['workspace_id']).toBeUndefined();
  });
});

describe('a config that already binds by id', () => {
  it('sends the id and looks nothing up', async () => {
    const repo = project('repo');
    writeConfig(repo, { mode: 'cloud', workspace_id: WORKSPACE.id, workspace: WORKSPACE.slug });
    process.chdir(repo);

    await (await createAdapter()).listIntents();

    expect(headers()['X-Orbitmap-Workspace']).toBe(WORKSPACE.id);
    expect(requests()).toEqual([['GET', '/api/agent/intents']]);
  });

  it('ignores a stale `workspace` label next to the id', async () => {
    const repo = project('repo');
    writeConfig(repo, { mode: 'cloud', workspace_id: WORKSPACE.id, workspace: 'the-old-name' });
    process.chdir(repo);

    await (await createAdapter()).listIntents();

    expect(headers()['X-Orbitmap-Workspace']).toBe(WORKSPACE.id);
  });

  it('moves a legacy value that is already a uuid without asking the API', async () => {
    // `init` wrote the uuid when the workspace had no slug. The call that just succeeded
    // sent it, so it is correct by construction — no lookup, just the field move.
    const repo = project('repo');
    const file = writeConfig(repo, { mode: 'cloud', workspace: WORKSPACE.id });
    process.chdir(repo);

    await (await createAdapter()).listIntents();

    expect(requests().some(([, path]) => path.endsWith('/areas'))).toBe(false);
    expect(readConfig(file)['workspace_id']).toBe(WORKSPACE.id);
  });
});

describe('a workspace that was renamed after the folder was connected', () => {
  it('still works, and is left on the slug rather than bound to a guess', async () => {
    const repo = project('repo');
    const file = writeConfig(repo, { mode: 'cloud', workspace: 'the-old-name' });
    process.chdir(repo);
    // The API knows the workspace under its NEW slug; the old one matches nothing. The call
    // succeeds anyway — the server falls back to the key's pinned workspace for a slug.
    mockApi([areaRow('orbitmap-cli', { ...WORKSPACE, slug: 'the-new-name' })]);

    await (await createAdapter()).listIntents();

    expect(headers()['X-Orbitmap-Workspace']).toBe('the-old-name');
    // Nothing is written. "There is only one workspace, it must be that one" would burn a
    // guess into a uuid, and a wrong uuid 404s forever — the slug fallback is slug-only.
    expect(readConfig(file)).toEqual({ mode: 'cloud', workspace: 'the-old-name' });
  });

  it('does not take a workspace that merely happens to be the only one visible', async () => {
    const repo = project('repo');
    const file = writeConfig(repo, { mode: 'cloud', workspace: 'the-old-name' });
    process.chdir(repo);
    mockApi([areaRow('a', OTHER), areaRow('b', OTHER)]);

    await (await createAdapter()).listIntents();

    expect(readConfig(file)['workspace_id']).toBeUndefined();
  });

  it('writes nothing when the workspace has no areas to be found through', async () => {
    const repo = project('repo');
    const file = writeConfig(repo, { mode: 'cloud', workspace: WORKSPACE.slug });
    process.chdir(repo);
    mockApi([]);

    await (await createAdapter()).listIntents();

    expect(readConfig(file)['workspace_id']).toBeUndefined();
  });
});

describe('when the upgrade must not be attempted', () => {
  it('leaves the file alone when the call fails for an unrelated reason', async () => {
    const repo = project('repo');
    const file = writeConfig(repo, { mode: 'cloud', workspace: WORKSPACE.slug });
    process.chdir(repo);
    fetchSpy.mockImplementation(async () =>
      json({ error: { code: 'UNAUTHENTICATED', message: 'Unauthenticated.' } }, 401),
    );

    await expect((await createAdapter()).listIntents()).rejects.toBeInstanceOf(OrbitMapAPIError);

    expect(requests().some(([, path]) => path.endsWith('/areas'))).toBe(false);
    expect(readConfig(file)).toEqual({ mode: 'cloud', workspace: WORKSPACE.slug });
  });

  it('leaves the file alone when the request never reaches the API', async () => {
    const repo = project('repo');
    const file = writeConfig(repo, { mode: 'cloud', workspace: WORKSPACE.slug });
    process.chdir(repo);
    fetchSpy.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });

    await expect((await createAdapter()).listIntents()).rejects.toThrow('fetch failed');

    expect(readConfig(file)).toEqual({ mode: 'cloud', workspace: WORKSPACE.slug });
  });

  it('never rewrites the folder because of an explicit --workspace-id', async () => {
    const repo = project('repo');
    const file = writeConfig(repo, { mode: 'cloud', workspace: WORKSPACE.slug });
    process.chdir(repo);
    setWorkspaceIdFlag(OTHER.slug);

    await (await createAdapter()).listIntents();

    expect(headers()['X-Orbitmap-Workspace']).toBe(OTHER.slug);
    expect(readConfig(file)).toEqual({ mode: 'cloud', workspace: WORKSPACE.slug });
  });

  it('never rewrites the folder because of ORBITMAP_WORKSPACE_ID', async () => {
    const repo = project('repo');
    const file = writeConfig(repo, { mode: 'cloud', workspace: WORKSPACE.slug });
    process.chdir(repo);
    process.env['ORBITMAP_WORKSPACE_ID'] = OTHER.id;

    await (await createAdapter()).listIntents();

    expect(readConfig(file)).toEqual({ mode: 'cloud', workspace: WORKSPACE.slug });
  });

  it('costs one lookup per process, not one per command', async () => {
    const repo = project('repo');
    writeConfig(repo, { mode: 'cloud', workspace: WORKSPACE.slug });
    process.chdir(repo);

    const adapter = await createAdapter();
    await adapter.listIntents();
    await adapter.listIntents();
    await adapter.listIntents();

    expect(requests().filter(([, path]) => path.endsWith('/areas'))).toHaveLength(1);
  });

  it('does nothing at all for a folder that names no workspace', async () => {
    const repo = project('repo');
    writeConfig(repo, { mode: 'cloud', areas: { '.': 'orbitmap-cli' } });
    process.chdir(repo);

    await (await createAdapter()).listIntents();

    expect(headers()['X-Orbitmap-Workspace']).toBeUndefined();
    expect(requests()).toEqual([['GET', '/api/agent/intents']]);
    expect(readConfig(configFile(repo))['workspace_id']).toBeUndefined();
    expect(existsSync(join(process.env['ORBITMAP_CONFIG_HOME']!, 'config.json'))).toBe(false);
  });
});
