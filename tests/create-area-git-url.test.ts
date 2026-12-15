/**
 * The createArea adapter payload carries git_url.
 *
 * Three surfaces: the cloud adapter's request body (field present iff given, never sent
 * as an explicit null), the local adapter (must not throw on it — and, since local mode's
 * `area.yml` already has a `git_url` column used by `getContext`/`getAreas`/`getAreaOverview`,
 * it should actually persist the value rather than silently drop it), and the
 * `createArea` command's options surface.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Cloud adapter ────────────────────────────────────────────────────────────

vi.mock('../src/config.js', () => ({
  resolveAuth: vi.fn().mockResolvedValue({
    apiKey: 'test-key',
    projectId: 'test-project',
    apiUrl: 'https://test.orbitmap.ai/api/agent',
  }),
  DEFAULT_API_HOST: 'https://app.orbitmap.ai',
  DEFAULT_API_URL: 'https://app.orbitmap.ai/api/agent',
}));

import { OrbitMapClient } from '../src/adapters/cloud.js';

describe('CloudAdapter.createArea git_url', () => {
  let client: OrbitMapClient;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    client = new OrbitMapClient('test-key', 'test-project', 'https://test.orbitmap.ai/api/agent');
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { id: 'area-1', name: 'Mobile', slug: 'mobile' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });

  it('includes git_url in the request body when given', async () => {
    await client.createArea({
      name: 'Mobile App',
      git_url: 'git@github.com:acme/mobile-app.git',
    });
    const body = JSON.parse(fetchSpy.mock.calls[0]![1]!.body as string);
    expect(body).toEqual({
      name: 'Mobile App',
      git_url: 'git@github.com:acme/mobile-app.git',
    });
  });

  it('omits the git_url key entirely when not given (never an explicit null)', async () => {
    await client.createArea({ name: 'Mobile App' });
    const body = JSON.parse(fetchSpy.mock.calls[0]![1]!.body as string);
    expect(body).toEqual({ name: 'Mobile App' });
    expect('git_url' in body).toBe(false);
  });

  it('posts to /areas', async () => {
    await client.createArea({ name: 'Mobile App' });
    const url = fetchSpy.mock.calls[0]![0] as string;
    expect(url).toContain('/areas');
    expect(fetchSpy.mock.calls[0]![1]!.method).toBe('POST');
  });
});

// ── Local adapter ────────────────────────────────────────────────────────────

describe('LocalAdapter.createArea git_url', () => {
  let dir: string;
  let workspacePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-create-area-'));
    workspacePath = join(dir, 'workspace');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('does not throw when given a git_url', async () => {
    const { LocalStore } = await import('../src/adapters/local/store.js');
    const { LocalAdapter } = await import('../src/adapters/local/adapter.js');

    const store = new LocalStore(workspacePath);
    await store.scaffold({ name: 'My Orbit', slug: 'my-orbit' });
    const adapter = new LocalAdapter({ workspacePath });

    await expect(
      adapter.createArea({
        name: 'Mobile App',
        git_url: 'https://github.com/acme/mobile-app.git',
      }),
    ).resolves.toBeDefined();
  });

  it('persists the git_url onto the scaffolded area.yml (local mode does have somewhere to store it)', async () => {
    const { LocalStore } = await import('../src/adapters/local/store.js');
    const { LocalAdapter } = await import('../src/adapters/local/adapter.js');

    const store = new LocalStore(workspacePath);
    await store.scaffold({ name: 'My Orbit', slug: 'my-orbit' });
    const adapter = new LocalAdapter({ workspacePath });

    await adapter.createArea({
      name: 'Mobile App',
      git_url: 'git@github.com:acme/mobile-app.git',
    });

    const area = await store.findAreaBySlug('mobile-app');
    expect(area?.git_url).toBe('git@github.com:acme/mobile-app.git');
  });

  it('leaves git_url null when omitted', async () => {
    const { LocalStore } = await import('../src/adapters/local/store.js');
    const { LocalAdapter } = await import('../src/adapters/local/adapter.js');

    const store = new LocalStore(workspacePath);
    await store.scaffold({ name: 'My Orbit', slug: 'my-orbit' });
    const adapter = new LocalAdapter({ workspacePath });

    await adapter.createArea({ name: 'Mobile App' });

    const area = await store.findAreaBySlug('mobile-app');
    expect(area?.git_url).toBeNull();
  });
});

// ── create-area command surface ─────────────────────────────────────────────

vi.mock('../src/adapters/factory.js', () => ({
  createAdapter: vi.fn(),
}));

describe('createAreaCommand git-url option', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  it('passes gitUrl through to the adapter as git_url when given', async () => {
    const { createAdapter } = await import('../src/adapters/factory.js');
    const createAreaMock = vi.fn().mockResolvedValue({
      data: { id: 'area-1', name: 'Mobile App', slug: 'mobile-app', description: null },
    });
    vi.mocked(createAdapter).mockResolvedValue({ createArea: createAreaMock } as never);

    const { createAreaCommand } = await import('../src/commands/create-area.js');
    await createAreaCommand('Mobile App', {
      json: false,
      gitUrl: 'git@github.com:acme/mobile-app.git',
    });

    expect(createAreaMock).toHaveBeenCalledWith(
      expect.objectContaining({ git_url: 'git@github.com:acme/mobile-app.git' }),
    );
  });

  it('sends no git_url key when the option is omitted', async () => {
    const { createAdapter } = await import('../src/adapters/factory.js');
    const createAreaMock = vi.fn().mockResolvedValue({
      data: { id: 'area-1', name: 'Mobile App', slug: 'mobile-app', description: null },
    });
    vi.mocked(createAdapter).mockResolvedValue({ createArea: createAreaMock } as never);

    const { createAreaCommand } = await import('../src/commands/create-area.js');
    await createAreaCommand('Mobile App', { json: false });

    // The command passes `git_url: options.gitUrl` through unconditionally, so the key is
    // present on the intermediate JS object with value `undefined` here — it is the cloud
    // adapter's `JSON.stringify` (covered above) that drops an `undefined`-valued key from
    // the actual wire body, which is what the acceptance criterion is about.
    const payload = createAreaMock.mock.calls[0]![0];
    expect(payload.git_url).toBeUndefined();
  });
});
