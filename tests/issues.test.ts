/**
 * Issue commands: content edit, the delivery/status pair, and the work-log narrative on
 * `issue show`.
 *
 * Same harness as `id-resolve.test.ts` / `work-log.test.ts`: `createAdapter` is stubbed to
 * hand back a **real** `CloudAdapter` over a spied `fetch`, so assertions are about the
 * final HTTP request and rendered output, never about mocked adapter methods.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import {
  issueEditCommand,
  issueResolveCommand,
  issueStatusCommand,
  issueShowCommand,
  issueListCommand,
} from '../src/commands/issues.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';
const mockCreateAdapter = vi.mocked(createAdapter);

let fetchSpy: ReturnType<typeof vi.spyOn>;
let out: string[];
let err: string[];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The request made at `index`, as `[method, path, body]`, base URL stripped. */
function call(index = 0): { method: string; path: string; body: Record<string, unknown> } {
  const request = fetchSpy.mock.calls[index];
  const init = request?.[1] as { method?: string; body?: string } | undefined;
  return {
    method: String(init?.method),
    path: String(request?.[0]).replace(API_URL, ''),
    body: JSON.parse(init?.body ?? '{}') as Record<string, unknown>,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));

  fetchSpy = vi.spyOn(globalThis, 'fetch');
  mockCreateAdapter.mockImplementation(
    async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('issue edit', () => {
  it('refuses before any request when no field is given', async () => {
    await issueEditCommand('IS-eee666', { json: false });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('At least one field (title, description, severity)');
  });

  it('sends only the given fields to PATCH /issues/{id}/content', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        data: {
          issue_id: 'issue-1',
          display_number: 'IS-eee666',
          title: 'Issue After Edit',
          description: 'Root cause understood: the cache is stale after a rename.',
          severity: 'high',
          updated: true,
        },
      }),
    );

    await issueEditCommand('IS-eee666', { json: true, title: 'Issue After Edit' });

    expect(process.exitCode).toBeUndefined();
    const request = call();
    expect(request.method).toBe('PATCH');
    expect(request.path).toBe('/issues/IS-eee666/content');
    expect(request.body).toEqual({ title: 'Issue After Edit' });
  });

  it('rejects an invalid severity before any request', async () => {
    await issueEditCommand('IS-eee666', { json: false, severity: 'urgent' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('Invalid severity "urgent"');
  });
});

describe('issue resolve / status — delivery_status pass-through', () => {
  it('rejects an invalid --delivery value before any request', async () => {
    await issueResolveCommand('IS-eee666', {
      json: false,
      status: 'resolved',
      resolution: 'Fixed.',
      delivery: 'shipped',
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('Invalid delivery status "shipped"');
  });

  it('issue resolve forwards --delivery and --resolved-task on the status body', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        data: {
          id: 'issue-1',
          issue_number: 'eee666',
          display_number: 'IS-eee666',
          status: 'resolved',
          delivery_status: 'on_branch',
          updated: true,
        },
      }),
    );

    await issueResolveCommand('IS-eee666', {
      json: false,
      status: 'resolved',
      resolution: 'Patched.',
      resolvedTask: 'task-uuid',
      delivery: 'on_branch',
    });

    expect(process.exitCode).toBeUndefined();
    const request = call();
    expect(request.body).toEqual({
      status: 'resolved',
      resolution: 'Patched.',
      resolved_task_id: 'task-uuid',
      delivery_status: 'on_branch',
    });
    expect(out.join('\n')).toContain('resolved · on_branch');
  });

  it('issue status forwards --delivery and --resolved-task (TS- number, not just a uuid)', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        data: {
          id: 'issue-1',
          issue_number: 'eee666',
          display_number: 'IS-eee666',
          status: 'resolved',
          delivery_status: 'merged',
          updated: true,
        },
      }),
    );

    await issueStatusCommand('IS-eee666', 'resolved', {
      json: false,
      resolution: 'Fixed upstream.',
      resolvedTask: 'TS-ddd555',
      delivery: 'merged',
    });

    expect(process.exitCode).toBeUndefined();
    const request = call();
    expect(request.body).toEqual({
      status: 'resolved',
      resolution: 'Fixed upstream.',
      resolved_task_id: 'TS-ddd555',
      delivery_status: 'merged',
    });
    expect(out.join('\n')).toContain('resolved · merged');
  });

  it('omitting --delivery never sends delivery_status', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        data: { id: 'issue-1', issue_number: 'eee666', display_number: 'IS-eee666', status: 'investigating' },
      }),
    );

    await issueStatusCommand('IS-eee666', 'investigating', { json: false });

    expect(call().body).toEqual({ status: 'investigating' });
  });
});

describe('issue show — delivery beside status, work log oldest-first', () => {
  it('renders the delivery pair and the work log narrative', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        data: {
          id: 'issue-1',
          issue_number: 'eee666',
          display_number: 'IS-eee666',
          title: 'Detailed Issue',
          description: 'An issue with full detail for contract testing.',
          status: 'resolved',
          delivery_status: 'on_branch',
          severity: 'critical',
          related_task_id: null,
          resolved_by_task_id: null,
          resolution: null,
          created_at: '2026-09-01T00:00:00Z',
          updated_at: '2026-09-01T00:00:00Z',
          work_logs: [
            { id: 'log-1', type: 'decision', content: 'First.', created_at: '2026-09-01T00:00:00Z' },
            { id: 'log-2', type: 'note', content: 'Second.', created_at: '2026-09-02T00:00:00Z' },
          ],
        },
      }),
    );

    await issueShowCommand('IS-eee666', { json: false });

    expect(process.exitCode).toBeUndefined();
    const text = out.join('\n');
    expect(text).toContain('Status: resolved · on_branch');
    // Oldest-first: the first log entry appears before the second in the rendered text.
    expect(text.indexOf('First.')).toBeLessThan(text.indexOf('Second.'));
  });

  it('prints no work-log section when none is embedded', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        data: {
          id: 'issue-1',
          issue_number: 'eee666',
          display_number: 'IS-eee666',
          title: 'Plain Issue',
          description: 'No logs yet.',
          status: 'open',
          delivery_status: null,
          related_task_id: null,
          resolved_by_task_id: null,
          resolution: null,
          created_at: '2026-09-01T00:00:00Z',
          updated_at: '2026-09-01T00:00:00Z',
          work_logs: [],
        },
      }),
    );

    await issueShowCommand('IS-eee666', { json: false });

    expect(out.join('\n')).not.toContain('Work log');
    expect(out.join('\n')).toContain('Status: open');
  });
});

describe('issue list — the delivery pair in the table', () => {
  it('shows "status · delivery" for a resolved-on-branch issue', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        data: [
          {
            id: 'issue-1',
            issue_number: 'eee666',
            display_number: 'IS-eee666',
            title: 'Fixed on a branch',
            severity: 'high',
            status: 'resolved',
            delivery_status: 'on_branch',
            created_at: '2026-09-01T00:00:00Z',
          },
        ],
        meta: { count: 1 },
      }),
    );

    await issueListCommand({ json: false });

    expect(out.join('\n')).toContain('resolved · on_branch');
  });
});
