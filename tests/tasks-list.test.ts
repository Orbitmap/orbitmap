/**
 * `tasks` list rendering — through the real `tasksCommand`, not a re-implementation.
 *
 * These tests call the command and assert on what it prints, so inverting a condition in
 * `src/commands/tasks.ts` fails here. The scope, truncation and hint lines themselves are
 * pinned in `list-filters.test.ts` (`printListMeta`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/adapters/factory.js', () => ({
  createAdapter: vi.fn(),
}));

import { tasksCommand } from '../src/commands/tasks.js';
import { createAdapter } from '../src/adapters/factory.js';
import type { TaskItem } from '../src/commands/tasks.js';

const mockCreateAdapter = vi.mocked(createAdapter);

function task(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 't-1',
    title: 'Task A',
    description: null,
    status: 'done',
    priority: 'high',
    delivery_status: null,
    branch_name: null,
    sort_order: 1,
    estimated_effort: null,
    created_at: '2026-01-01T00:00:00Z',
    task_number: 'abc123',
    display_number: 'TS-abc123',
    ...overrides,
  };
}

let logs: string[];

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function adapterReturning(tasks: TaskItem[]) {
  const client = {
    getTasks: vi.fn().mockResolvedValue({ data: tasks, meta: { count: tasks.length } }),
  };
  mockCreateAdapter.mockResolvedValue(client as never);
  return client;
}

describe('tasks list — delivery_status column', () => {
  it('renders the Delivery column when at least one task carries a delivery_status', async () => {
    adapterReturning([
      task({ delivery_status: 'on_branch' }),
      task({ id: 't-2', display_number: 'TS-def456', title: 'Task B' }),
    ]);

    await tasksCommand({ json: false });

    const rendered = logs.join('\n');
    expect(rendered).toContain('Delivery');
    expect(rendered).toContain('on_branch');
    expect(process.exitCode).toBeUndefined();
  });

  it('omits the Delivery column when no task has a delivery_status', async () => {
    adapterReturning([task(), task({ id: 't-2', display_number: 'TS-def456' })]);

    await tasksCommand({ json: false });

    const rendered = logs.join('\n');
    expect(rendered).not.toContain('Delivery');
    expect(rendered).toContain('TS-abc123');
  });
});

describe('tasks list — adapter wiring', () => {
  it('passes area to the adapter and the filters to getTasks', async () => {
    const client = adapterReturning([task()]);

    await tasksCommand({
      json: false,
      area: 'orbitmap-cli',
      status: 'in_review',
      priority: 'high',
      orbit: 'orbit-1',
    });

    expect(mockCreateAdapter).toHaveBeenCalledWith('orbitmap-cli');
    expect(client.getTasks).toHaveBeenCalledWith({
      status: 'in_review',
      priority: 'high',
      orbit: 'orbit-1',
      intentId: undefined,
      missionId: undefined,
      agentId: undefined,
      unassigned: undefined,
      limit: undefined,
    });
  });

  it('passes every 9.0.0 filter through under its adapter name', async () => {
    const client = adapterReturning([task()]);

    await tasksCommand({
      json: false,
      status: 'all',
      intent: 'IN-abc234',
      mission: 'MS-abc123',
      agent: 'me',
      unassigned: true,
      limit: '50',
    });

    expect(client.getTasks).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'all',
        intentId: 'IN-abc234',
        missionId: 'MS-abc123',
        agentId: 'me',
        unassigned: true,
        limit: '50',
      }),
    );
  });

  it('--json passes the response through verbatim', async () => {
    adapterReturning([task({ delivery_status: 'merged' })]);

    await tasksCommand({ json: true });

    const payload = JSON.parse(logs.join('\n')) as {
      data: Array<Record<string, unknown>>;
      meta: { count: number };
    };
    expect(payload.meta.count).toBe(1);
    expect(payload.data[0]).toMatchObject({
      display_number: 'TS-abc123',
      delivery_status: 'merged',
    });
  });
});

describe('tasks list — paging and the honest block', () => {
  /** A two-page listing: `--all` must follow the cursor, one page must not. */
  function pagedAdapter() {
    const pages: Record<string, unknown> = {
      '': {
        data: [task({ display_number: 'TS-page1' })],
        meta: {
          count: 1,
          total: 2,
          next_cursor: 'page-2',
          per_area: [{ slug: 'web', shown: 1, total: 2 }],
          applied_filters: {
            areas: 'all reachable (1)',
            status: 'todo,in_progress',
            hidden_by_status: 4,
            assignee: 'any',
            intent: null,
            mission: null,
            limit: 1,
          },
        },
      },
      'page-2': {
        data: [task({ id: 't-2', display_number: 'TS-page2' })],
        meta: { count: 1, total: 2, next_cursor: null, per_area: [] },
      },
    };

    const client = {
      getTasks: vi.fn(async (options?: { cursor?: string }) => pages[options?.cursor ?? '']),
    };
    mockCreateAdapter.mockResolvedValue(client as never);
    return client;
  }

  it('--all follows next_cursor and prints every row, with no truncation line left', async () => {
    const client = pagedAdapter();

    await tasksCommand({ json: false, all: true });

    expect(client.getTasks).toHaveBeenCalledTimes(2);
    expect(client.getTasks.mock.calls[1]![0]).toMatchObject({ cursor: 'page-2' });

    const rendered = logs.join('\n');
    expect(rendered).toContain('TS-page1');
    expect(rendered).toContain('TS-page2');
    expect(rendered).not.toContain('shown');
    // The scope still gets stated — that is the part that is always printed.
    expect(rendered).toContain('Scope: all 1 reachable areas');
  });

  it('an empty result states the scope instead of a bare "No tasks found."', async () => {
    const client = {
      getTasks: vi.fn().mockResolvedValue({
        data: [],
        meta: {
          count: 0,
          total: 0,
          next_cursor: null,
          per_area: [],
          applied_filters: {
            areas: 'demo (1 of 7)',
            status: 'todo,in_progress',
            hidden_by_status: 46,
            assignee: 'unassigned',
            intent: null,
            mission: null,
            limit: 30,
          },
        },
      }),
    };
    mockCreateAdapter.mockResolvedValue(client as never);

    await tasksCommand({ json: false });

    const rendered = logs.join('\n');
    expect(rendered).toContain('No tasks');
    for (const value of ['demo (1 of 7)', 'todo,in_progress', '46 hidden', 'unassigned']) {
      expect(rendered).toContain(value);
    }
  });
});
