/**
 * `orbitmap overview` and `orbitmap members`: which area they address.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/adapters/cloud.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/adapters/cloud.js')>()),
  createClient: vi.fn(),
}));

vi.mock('../src/config.js', () => ({
  resolveAuth: vi.fn().mockResolvedValue({
    apiKey: 'test-key',
    area: 'test-area-id',
    apiUrl: 'https://test.orbitmap.ai/api/agent',
  }),
  DEFAULT_API_HOST: 'https://app.orbitmap.ai',
  DEFAULT_API_URL: 'https://app.orbitmap.ai/api/agent',
  // `createAdapter` resolves the mode through `workspace-resolve.js`, which reads the
  // global config — keep the mocked module complete so the factory stays on the cloud path.
  loadConfig: vi.fn().mockResolvedValue({}),
  resolveMode: vi.fn().mockReturnValue('cloud'),
}));

import { createClient } from '../src/adapters/cloud.js';
import { overviewCommand } from '../src/commands/overview.js';
import { membersCommand } from '../src/commands/agents.js';

const mockCreateClient = vi.mocked(createClient);

describe('overview without an argument', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('uses the configured area', async () => {
    const mockClient = {
      // The command asks the adapter for its resolved area (never `resolveAuth`);
      // `createClient` builds the CloudAdapter with exactly this value.
      getDefaultArea: vi.fn().mockResolvedValue('test-area-id'),
      getAreas: vi.fn().mockResolvedValue({
        data: [{ id: 'uuid-from-slug', name: 'Test', slug: 'test-area-id' }],
      }),
      getAreaOverview: vi.fn().mockResolvedValue({
        data: {
          area: { name: 'Test Area', description: null, git_url: null, default_branch: 'main' },
          task_stats: { backlog: 0, todo: 0, in_progress: 0, in_review: 0, review_changes: 0, done: 0, blocked: 0, cancelled: 0, total: 0 },
        },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await overviewCommand(undefined, { json: false });
    expect(mockClient.getAreaOverview).toHaveBeenCalledWith('uuid-from-slug');
    expect(process.exitCode).toBeUndefined();
  });
});

describe('members takes an area slug', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('resolves the slug to its UUID before calling the API', async () => {
    const mockClient = {
      getAreas: vi.fn().mockResolvedValue({
        data: [
          { id: 'uuid-123', name: 'My Area', slug: 'my-area' },
          { id: 'uuid-456', name: 'Other', slug: 'other' },
        ],
      }),
      getAreaMembers: vi.fn().mockResolvedValue({
        data: { agents: [], users: [] },
        meta: { agents_count: 0, users_count: 0 },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await membersCommand('my-area', { json: false });
    expect(mockClient.getAreas).toHaveBeenCalled();
    expect(mockClient.getAreaMembers).toHaveBeenCalledWith('uuid-123');
  });

  it('fails when no area has that slug', async () => {
    const mockClient = {
      getAreas: vi.fn().mockResolvedValue({
        data: [{ id: 'uuid-123', name: 'Other', slug: 'other' }],
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await membersCommand('nonexistent', { json: false });
    expect(process.exitCode).toBe(1);
  });
});
