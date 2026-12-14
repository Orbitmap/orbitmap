import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock config to avoid reading real config files
vi.mock('../src/config.js', () => ({
  resolveAuth: vi.fn().mockResolvedValue({
    apiKey: 'test-key',
    projectId: 'test-project',
    apiUrl: 'https://test.orbitmap.ai/api/agent',
  }),
  DEFAULT_API_HOST: 'https://app.orbitmap.ai',
  DEFAULT_API_URL: 'https://app.orbitmap.ai/api/agent',
}));

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CLI_VERSION } from '../src/agent-instructions.js';
import { OrbitMapClient } from '../src/adapters/cloud.js';

describe('OrbitMapClient.updateTaskStatus', () => {
  let client: OrbitMapClient;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    client = new OrbitMapClient('test-key', 'test-project', 'https://test.orbitmap.ai/api/agent');
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { task_id: 'abc', status: 'done', delivery_status: 'on_branch', updated: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });

  it('sends only status when no delivery_status', async () => {
    await client.updateTaskStatus('task-123', 'done');
    const body = JSON.parse(fetchSpy.mock.calls[0]![1]!.body as string);
    expect(body).toEqual({ status: 'done' });
  });

  it('sends both status and delivery_status when provided', async () => {
    await client.updateTaskStatus('task-123', 'done', 'on_branch');
    const body = JSON.parse(fetchSpy.mock.calls[0]![1]!.body as string);
    expect(body).toEqual({ status: 'done', delivery_status: 'on_branch' });
  });

  it('sends only delivery_status when status is undefined', async () => {
    await client.updateTaskStatus('task-123', undefined, 'merged');
    const body = JSON.parse(fetchSpy.mock.calls[0]![1]!.body as string);
    expect(body).toEqual({ delivery_status: 'merged' });
  });

  it('sends delivery_status as null to clear it', async () => {
    await client.updateTaskStatus('task-123', 'done', null);
    const body = JSON.parse(fetchSpy.mock.calls[0]![1]!.body as string);
    expect(body).toEqual({ status: 'done', delivery_status: null });
  });

  it('ignores force — it never reaches the request body or the URL', async () => {
    await client.updateTaskStatus('task-123', 'done', undefined, true);
    const body = JSON.parse(fetchSpy.mock.calls[0]![1]!.body as string);
    expect(body).toEqual({ status: 'done' });
    expect(fetchSpy.mock.calls[0]![0] as string).not.toContain('force');
  });

  it('calls the correct endpoint', async () => {
    await client.updateTaskStatus('task-123', 'done');
    const url = fetchSpy.mock.calls[0]![0] as string;
    expect(url).toContain('/tasks/task-123/status');
    expect(fetchSpy.mock.calls[0]![1]!.method).toBe('PATCH');
  });

  it('authenticates with an Authorization bearer header and negotiates JSON', async () => {
    // Header names are API contract: renaming `Authorization` (or dropping `Accept` /
    // `Content-Type`) must fail a test, not ship silently.
    await client.updateTaskStatus('task-123', 'done');
    const headers = fetchSpy.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer test-key');
    expect(headers['Accept']).toBe('application/json');
    expect(headers['Content-Type']).toBe('application/json');
  });
});

describe('OrbitMapClient — X-Orbitmap-Cli-Version header', () => {
  const client = () =>
    new OrbitMapClient('test-key', 'test-project', 'https://test.orbitmap.ai/api/agent');

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('sends the CLI version header on agent API requests (with and without a body)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ data: { task_id: 'abc', status: 'done' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    await client().updateTaskStatus('task-123', 'done'); // PATCH with body
    await client().getTasks(); // GET without body

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    for (const call of fetchSpy.mock.calls) {
      const headers = call[1]!.headers as Record<string, string>;
      expect(headers['X-Orbitmap-Cli-Version']).toBe(CLI_VERSION);
    }
  });

  it('does not send the header on the presigned R2 PUT', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));
    const dir = mkdtempSync(join(tmpdir(), 'orbitmap-presigned-'));
    const file = join(dir, 'doc.md');
    writeFileSync(file, '# hello\n');

    await client().uploadToPresignedUrl('https://r2.example.test/bucket/key?sig=abc', file);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0]![1]!;
    expect(init.method).toBe('PUT');
    const headers = init.headers as Record<string, string>;
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain(
      'x-orbitmap-cli-version',
    );
  });
});
