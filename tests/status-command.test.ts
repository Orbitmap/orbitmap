import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the cloud adapter's createClient before importing the command
vi.mock('../src/adapters/cloud.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/adapters/cloud.js')>()),
  createClient: vi.fn(),
}));

import { statusCommand } from '../src/commands/status.js';
import { createClient } from '../src/adapters/cloud.js';

const mockCreateClient = vi.mocked(createClient);

describe('statusCommand', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('rejects invalid status', async () => {
    await statusCommand('task-123', 'invalid_status', { json: false });
    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Invalid status "invalid_status"'),
    );
  });

  it('rejects invalid delivery status', async () => {
    await statusCommand('task-123', 'done', { json: false, delivery: 'invalid' });
    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Invalid delivery status "invalid"'),
    );
  });

  it('accepts valid delivery statuses', async () => {
    for (const ds of ['on_branch', 'merged', 'released']) {
      vi.clearAllMocks();
      process.exitCode = undefined;

      const mockClient = {
        updateTaskStatus: vi.fn().mockResolvedValue({
          data: { task_id: 'task-123', status: 'done', delivery_status: ds, updated: true },
        }),
      };
      mockCreateClient.mockResolvedValue(mockClient as any);

      await statusCommand('task-123', 'done', { json: false, delivery: ds });
      expect(process.exitCode).toBeUndefined();
      expect(mockClient.updateTaskStatus).toHaveBeenCalledWith('task-123', 'done', ds, undefined);
    }
  });

  it('accepts cancelled and forwards it to the adapter', async () => {
    const mockClient = {
      updateTaskStatus: vi.fn().mockResolvedValue({
        data: { task_id: 'task-123', status: 'cancelled', delivery_status: null, updated: true },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await statusCommand('task-123', 'cancelled', { json: false });
    expect(process.exitCode).toBeUndefined();
    expect(mockClient.updateTaskStatus).toHaveBeenCalledWith(
      'task-123',
      'cancelled',
      undefined,
      undefined,
    );
  });

  it('calls updateTaskStatus without delivery when not provided', async () => {
    const mockClient = {
      updateTaskStatus: vi.fn().mockResolvedValue({
        data: { task_id: 'task-123', status: 'in_progress', delivery_status: null, updated: true },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await statusCommand('task-123', 'in_progress', { json: false });
    expect(mockClient.updateTaskStatus).toHaveBeenCalledWith(
      'task-123',
      'in_progress',
      undefined,
      undefined,
    );
  });

  it('shows delivery status in success message when present', async () => {
    const mockClient = {
      updateTaskStatus: vi.fn().mockResolvedValue({
        data: { task_id: 'task-123', status: 'done', delivery_status: 'on_branch', updated: true },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await statusCommand('task-123', 'done', { json: false, delivery: 'on_branch' });
    const printed = consoleSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(printed).toContain('done');
    expect(printed).toContain('on_branch');
  });

  it('outputs JSON when --json flag is set', async () => {
    const mockClient = {
      updateTaskStatus: vi.fn().mockResolvedValue({
        data: { task_id: 'task-123', status: 'done', delivery_status: 'merged', updated: true },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await statusCommand('task-123', 'done', { json: true, delivery: 'merged' });
    const output = consoleSpy.mock.calls[0]?.[0];
    const parsed = JSON.parse(output);
    expect(parsed.data.delivery_status).toBe('merged');
  });

  it('forwards --force to the adapter', async () => {
    const mockClient = {
      updateTaskStatus: vi.fn().mockResolvedValue({
        data: { task_id: 'task-123', status: 'done', delivery_status: null, updated: true },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await statusCommand('task-123', 'done', { json: false, force: true });
    expect(process.exitCode).toBeUndefined();
    expect(mockClient.updateTaskStatus).toHaveBeenCalledWith(
      'task-123',
      'done',
      undefined,
      true,
    );
  });

  it('forwards --force alongside --delivery', async () => {
    const mockClient = {
      updateTaskStatus: vi.fn().mockResolvedValue({
        data: { task_id: 'task-123', status: 'done', delivery_status: 'merged', updated: true },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await statusCommand('task-123', 'done', { json: false, delivery: 'merged', force: true });
    expect(mockClient.updateTaskStatus).toHaveBeenCalledWith(
      'task-123',
      'done',
      'merged',
      true,
    );
  });

  it('outputs invalid status error as JSON when --json flag is set', async () => {
    await statusCommand('task-123', 'bad', { json: true });
    expect(process.exitCode).toBe(1);
    const output = consoleErrorSpy.mock.calls[0]?.[0];
    const parsed = JSON.parse(output);
    expect(parsed.error.message).toContain('Invalid status');
  });

  it('outputs invalid delivery error as JSON when --json flag is set', async () => {
    await statusCommand('task-123', 'done', { json: true, delivery: 'bad' });
    expect(process.exitCode).toBe(1);
    const output = consoleErrorSpy.mock.calls[0]?.[0];
    const parsed = JSON.parse(output);
    expect(parsed.error.message).toContain('Invalid delivery status');
  });
});
