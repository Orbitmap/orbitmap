import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { printTaskDetail } from '../src/commands/task.js';

describe('printTaskDetail — delivery_status display', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  function makeResponse(overrides: Record<string, unknown> = {}) {
    return {
      data: {
        task: {
          id: 'abc',
          area_id: 'area',
          parent_task_id: null,
          agent_id: null,
          title: 'Test task',
          description: null,
          status: 'done',
          priority: 'medium',
          delivery_status: null,
          agent_instructions: null,
          branch_name: null,
          sort_order: 0,
          estimated_effort: null,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          task_number: 'abc123',
          display_number: 'TS-abc123',
          ...overrides,
        },
        logs: [],
        subtasks: [],
        area: { name: 'Test', git_url: null, default_branch: 'main', agent_instructions_template: null },
        available_docs: [],
      },
    };
  }

  it('shows delivery status when present', () => {
    printTaskDetail(makeResponse({ delivery_status: 'on_branch' }) as any);
    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('Delivery: on_branch');
  });

  it('does not show delivery line when null', () => {
    printTaskDetail(makeResponse({ delivery_status: null }) as any);
    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).not.toContain('Delivery:');
  });

  it('shows display_number instead of raw task_number', () => {
    printTaskDetail(makeResponse({ display_number: 'TS-abc123' }) as any);
    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('[TS-abc123]');
  });

  it('falls back to task_number when display_number is missing', () => {
    printTaskDetail(makeResponse({ display_number: undefined }) as any);
    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('[abc123]');
  });
});
