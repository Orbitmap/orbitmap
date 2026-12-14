/**
 * `orbitmap dep add` / `dep remove` output. Reference resolution and the request each
 * sends are pinned in `id-resolve.test.ts`; this covers what the user is told.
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
import { depAddCommand, depRemoveCommand } from '../src/commands/dep.js';

const mockCreateClient = vi.mocked(createClient);

describe('dep remove on a 204 No Content answer', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('reports the removal in text and --json mode alike', async () => {
    const mockClient = {
      removeTaskDependency: vi.fn().mockResolvedValue(undefined),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await depRemoveCommand('task-1', 'task-2', { json: false });
    expect(process.exitCode).toBeUndefined();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Removed dependency: task-1 → task-2'));

    // An answer with a body changes nothing: its UUIDs are not what the user typed.
    consoleSpy.mockClear();
    mockClient.removeTaskDependency.mockResolvedValueOnce({ data: { task_id: 'uuid-a', target_task_id: 'uuid-b' } });
    await depRemoveCommand('task-1', 'task-2', { json: false });
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Removed dependency: task-1 → task-2'));

    consoleSpy.mockClear();
    await depRemoveCommand('task-1', 'task-2', { json: true });
    expect(process.exitCode).toBeUndefined();
    const output = JSON.parse(consoleSpy.mock.calls[0]?.[0]);
    expect(output.data.removed).toBe(true);
  });
});

describe('dep add names both tasks', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows the references as typed, not the UUIDs of the answer', async () => {
    const mockClient = {
      addTaskDependency: vi.fn().mockResolvedValue({
        data: { task_id: 'c6356607-f7d3-45e0-9cda-f68ff6824699', target_task_id: 'bc023e58-2f7d-4d0b-b6cb-742223446803', type: 'depends_on', created: true },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await depAddCommand('TS-abc123', 'TS-def456', { json: false });
    const output = consoleSpy.mock.calls[0]?.[0];
    expect(output).toContain('TS-abc123 → TS-def456');
    expect(output).not.toContain('c6356607');
  });
});
