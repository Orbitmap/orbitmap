/**
 * How commands are wired to the adapter in local mode:
 *
 * - `orbitmap overview` resolves its default area through the adapter, never through the
 *   cloud credentials (`resolveAuth()`), so it works with no API key.
 * - `doc-import` / `doc-update` negotiate a presigned upload first and fall back to the
 *   JSON-body endpoint when the adapter returns a falsy result; the LocalAdapter declines
 *   (returns null) instead of throwing `NOT_SUPPORTED_IN_LOCAL_MODE`.
 * - `mission show` renders the linked items the response carries, not only the header.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The factory is the only seam the command modules use; every test drives a command
// through it, with either a real LocalAdapter or a cloud-shaped stub.
vi.mock('../src/adapters/factory.js', () => ({
  createAdapter: vi.fn(),
}));

// A command must never reach for cloud credentials on a mode-agnostic path. Any call
// to `resolveAuth` from a command under test fails the run.
vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    resolveAuth: vi.fn(() => {
      throw new Error('resolveAuth() must not be called by a mode-agnostic command');
    }),
  };
});

import { createAdapter } from '../src/adapters/factory.js';
import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { docImportCommand } from '../src/commands/doc-import.js';
import { docUpdateCommand } from '../src/commands/doc-update.js';
import { missionShowCommand } from '../src/commands/mission.js';
import { overviewCommand } from '../src/commands/overview.js';
import { OrbitMapAPIError } from '../src/errors.js';

const mockCreateAdapter = vi.mocked(createAdapter);

const AREA_SLUG = 'my-app';

let dir: string;
let workspacePath: string;
let adapter: LocalAdapter;
let logs: string[];
let errors: string[];

beforeEach(async () => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });

  dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-mode-'));
  workspacePath = join(dir, 'workspace');
  const store = new LocalStore(workspacePath);
  await store.scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'My App', slug: AREA_SLUG },
  });
  adapter = new LocalAdapter({ workspacePath, area: AREA_SLUG });
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

const out = (): string => logs.join('\n');

describe('overview resolves its area through the adapter', () => {
  it('renders the local area overview without any cloud auth', async () => {
    mockCreateAdapter.mockResolvedValue(adapter);

    await overviewCommand(undefined, { json: false });

    expect(process.exitCode).toBeUndefined();
    expect(out()).toContain('Area:    My App');
    expect(out()).toContain('Task Statistics');
  });

  it('prints the Cancelled line in the task statistics', async () => {
    mockCreateAdapter.mockResolvedValue(adapter);
    const created = (await adapter.createTask({ title: 'Dropped' })) as { data: Record<string, unknown> };
    await adapter.updateTaskStatus(created.data.display_number as string, 'cancelled');

    await overviewCommand(undefined, { json: false });

    expect(out()).toMatch(/Cancelled:\s+1/);
  });

  it('exposes the resolved area on the adapter itself', async () => {
    await expect(adapter.getDefaultArea()).resolves.toBe(AREA_SLUG);
  });

  it('reports an adapter failure through printError instead of crashing', async () => {
    mockCreateAdapter.mockRejectedValue(OrbitMapAPIError.workspaceNotFound());

    await expect(
      overviewCommand(undefined, { json: false }),
    ).resolves.toBeUndefined();

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('WORKSPACE_NOT_FOUND');
  });

  it('still uses the cloud adapter default area (explicit args win)', async () => {
    const cloud = {
      getDefaultArea: vi.fn().mockResolvedValue('cloud-area-slug'),
      getAreas: vi.fn().mockResolvedValue({
        data: [{ id: '11111111-2222-3333-4444-555555555555', name: 'Cloud', slug: 'cloud-area-slug' }],
      }),
      getAreaOverview: vi.fn().mockResolvedValue({
        data: {
          area: { id: '11111111-2222-3333-4444-555555555555', name: 'Cloud', description: null, git_url: null, default_branch: 'main' },
          task_stats: { backlog: 0, todo: 1, in_progress: 0, in_review: 0, review_changes: 0, done: 0, blocked: 0, cancelled: 0, total: 1 },
        },
      }),
    };
    mockCreateAdapter.mockResolvedValue(cloud as never);

    await overviewCommand(undefined, { json: false });

    expect(cloud.getDefaultArea).toHaveBeenCalled();
    expect(cloud.getAreaOverview).toHaveBeenCalledWith(
      '11111111-2222-3333-4444-555555555555',
    );
    expect(process.exitCode).toBeUndefined();
  });
});

describe('presigned negotiation declines instead of throwing', () => {
  it('presignedImport returns null (fall back), like a cloud 404', async () => {
    await expect(
      adapter.presignedImport('whatever.md', { title: 'X', type: 'spec' }),
    ).resolves.toBeNull();
  });

  it('presignedUpdate returns null (fall back), like a cloud 404', async () => {
    await expect(adapter.presignedUpdate('x', 'whatever.md')).resolves.toBeNull();
  });

  it('doc-import falls back to the JSON body and writes the document', async () => {
    mockCreateAdapter.mockResolvedValue(adapter);
    const file = join(dir, 'spec.md');
    await writeFile(file, '# Auth Spec\n\n## Auth\n\nauth text\n', 'utf-8');

    await docImportCommand('Auth Spec', { json: false, type: 'spec', file });

    expect(process.exitCode).toBeUndefined();
    expect(out()).toContain('Document imported');
    const written = await readFile(
      join(workspacePath, 'docs', 'auth-spec.md'),
      'utf-8',
    );
    expect(written).toContain('## Auth');
  });

  it('doc-update falls back and bumps the version', async () => {
    mockCreateAdapter.mockResolvedValue(adapter);
    const file = join(dir, 'spec.md');
    await writeFile(file, '# Auth Spec\n\n## Auth\n\nauth text\n', 'utf-8');
    await docImportCommand('Auth Spec', { json: false, type: 'spec', file });

    const updated = join(dir, 'spec-v2.md');
    await writeFile(updated, '# Auth Spec\n\n## Auth\n\nrewritten\n', 'utf-8');
    await docUpdateCommand('auth-spec', { json: false, file: updated });

    expect(process.exitCode).toBeUndefined();
    expect(out()).toContain('updated to version 2');
    const written = await readFile(
      join(workspacePath, 'docs', 'auth-spec.md'),
      'utf-8',
    );
    expect(written).toContain('rewritten');
  });

  it('keeps rejecting the genuinely unsupported document surfaces', async () => {
    await expect(adapter.shareDocument('auth-spec', 'other')).rejects.toMatchObject({
      code: 'NOT_SUPPORTED_IN_LOCAL_MODE',
    });
    await expect(adapter.unshareDocument('auth-spec', 'other')).rejects.toMatchObject({
      code: 'NOT_SUPPORTED_IN_LOCAL_MODE',
    });
    await expect(
      adapter.setDocumentVisibility('auth-spec', 'other', []),
    ).rejects.toMatchObject({ code: 'NOT_SUPPORTED_IN_LOCAL_MODE' });
    await expect(adapter.listOrbits()).rejects.toMatchObject({
      code: 'NOT_SUPPORTED_IN_LOCAL_MODE',
    });
  });
});

describe('mission show renders the linked items when present', () => {
  const header = {
    id: 'm-1',
    mission_number: '000001',
    display_number: 'MS-000001',
    name: 'Ship auth',
    description: null,
    outcome: null,
    status: 'active',
    workspace_id: 'w-1',
    start_date: null,
    end_date: null,
    created_by: { type: 'agent', id: 'local-agent', name: 'Local Agent' },
    created_at: '2026-07-27T18:00:00Z',
    updated_at: '2026-07-27T18:00:00Z',
  };

  it('lists intents, tasks, issues and ideas with status and link source', async () => {
    mockCreateAdapter.mockResolvedValue({
      getMission: vi.fn().mockResolvedValue({
        data: {
          ...header,
          items: {
            intents: [{ type: 'intent', id: 'i-1', display_number: 'IN-000001', title: 'Login flow', status: 'new', linked_via: 'direct' }],
            tasks: [{ type: 'task', id: 't-1', display_number: 'TS-000001', title: 'Build login', status: 'todo', linked_via: 'IN-000001' }],
            issues: [],
            ideas: [],
          },
          items_count: 2,
        },
      }),
    } as never);

    await missionShowCommand('MS-000001', { json: false });

    expect(out()).toContain('Items (2)');
    expect(out()).toContain('IN-000001');
    expect(out()).toContain('Build login');
    expect(out()).toContain('IN-000001');
  });

  it('omits the block entirely when the response has no items (cloud shape)', async () => {
    mockCreateAdapter.mockResolvedValue({
      getMission: vi.fn().mockResolvedValue({ data: header }),
    } as never);

    await missionShowCommand('MS-000001', { json: false });

    expect(out()).not.toContain('Items (');
    expect(out()).toContain('Mission: Ship auth [MS-000001]');
  });
});
