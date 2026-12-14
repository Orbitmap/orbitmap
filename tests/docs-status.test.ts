/**
 * `orbitmap docs --status`: `GET /documents` honours `status` (comma list, or `all`), and
 * the CLI sends it, so a draft or an archived document can be listed and the output says
 * what the default hid. Pinned here:
 *
 * 1. the flag reaches the adapter as the same string the caller typed — one status, a
 *    comma list, or `all` — and an absent flag sends nothing, leaving the default to the
 *    server, exactly as the other lists do;
 * 2. the empty answer names the applied status and `hidden_by_status` (the scope line
 *    itself is pinned in `list-filters.test.ts`);
 * 3. `--json` passes `meta.applied_filters` through untouched;
 * 4. the Commander default is `published` — proved through the built binary against a
 *    loopback stub, because `index.ts` parses argv at import time. That section needs a
 *    build (`npm run build` / `npm run verify`), the same precondition
 *    `document-scope-commands.test.ts` carries.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../src/adapters/factory.js', () => ({
  createAdapter: vi.fn(),
}));

import { docsCommand } from '../src/commands/docs.js';
import { createAdapter } from '../src/adapters/factory.js';

const mockCreateAdapter = vi.mocked(createAdapter);

const DOC = {
  id: '019efe55-0188-72a8-9715-68533efa3ad6',
  title: 'Archived spec',
  context: null,
  slug: 'archived-spec',
  type: 'spec',
  version: 3,
  status: 'archived',
  updated_at: '2026-09-01T00:00:00Z',
  _shared: false,
  _workspace: true,
  sections_count: 4,
  area: null,
};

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

function output(): string {
  return logs.join('\n');
}

/** An adapter whose `getDocuments` answers `response` and records what it was asked. */
function adapterAnswering(response: unknown) {
  const client = { getDocuments: vi.fn().mockResolvedValue(response) };
  mockCreateAdapter.mockResolvedValue(client as never);
  return client;
}

function sentStatus(client: { getDocuments: ReturnType<typeof vi.fn> }): unknown {
  const call = client.getDocuments.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
  return call?.['status'];
}

describe('docs --status reaches the adapter as typed', () => {
  it('sends nothing when the flag is absent, leaving the default to the server', async () => {
    const client = adapterAnswering({ data: [DOC], meta: { count: 1 } });

    await docsCommand({ json: false });

    expect(client.getDocuments).toHaveBeenCalledTimes(1);
    expect(sentStatus(client)).toBeUndefined();
  });

  it.each([['archived'], ['draft,archived'], ['all']])(
    'passes `%s` through as one string',
    async (status) => {
      const client = adapterAnswering({ data: [DOC], meta: { count: 1 } });

      await docsCommand({ json: false, status });

      expect(sentStatus(client)).toBe(status);
    },
  );

  it('keeps status next to type and search on the same request', async () => {
    const client = adapterAnswering({ data: [DOC], meta: { count: 1 } });

    await docsCommand({ json: false, status: 'archived', type: 'spec', search: 'arch' });

    expect(client.getDocuments).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'archived', type: 'spec', search: 'arch' }),
    );
  });

  it('sends the same status on every page of an --all run', async () => {
    const client = {
      getDocuments: vi
        .fn()
        .mockResolvedValueOnce({
          data: [DOC],
          meta: { count: 1, total: 2, next_cursor: 'c2', applied_filters: { status: 'all' } },
        })
        .mockResolvedValueOnce({
          data: [{ ...DOC, id: 'second', slug: 'second' }],
          meta: { count: 1, total: 2, next_cursor: null },
        }),
    };
    mockCreateAdapter.mockResolvedValue(client as never);

    await docsCommand({ json: false, status: 'all', all: true });

    expect(client.getDocuments).toHaveBeenCalledTimes(2);
    for (const [params] of client.getDocuments.mock.calls) {
      expect((params as Record<string, unknown>)['status']).toBe('all');
    }
  });
});

describe('docs reports the applied status like every other list', () => {
  it('the empty answer carries the same reason', async () => {
    adapterAnswering({
      data: [],
      meta: {
        count: 0,
        total: 0,
        applied_filters: { areas: 'all reachable (3)', status: 'draft', hidden_by_status: 12 },
      },
    });

    await docsCommand({ json: false, status: 'draft' });

    expect(output()).toContain('No documents. Scope:');
    expect(output()).toContain('status draft (12 hidden, add --status all)');
  });

  it('--json passes applied_filters through untouched', async () => {
    const applied = { areas: 'all reachable (3)', status: 'draft,archived', hidden_by_status: 7 };
    adapterAnswering({ data: [DOC], meta: { count: 1, applied_filters: applied } });

    await docsCommand({ json: true, status: 'draft,archived' });

    const parsed = JSON.parse(output()) as { meta: { applied_filters: unknown } };
    expect(parsed.meta.applied_filters).toEqual(applied);
  });
});

// ── Commander wiring, through the real binary ──

/**
 * Requires a build: the `published` default and the flag's registration live in
 * `src/index.ts`, which calls `program.parse()` at import time.
 */
describe('docs --status — Commander wiring (spawned binary)', () => {
  const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist', 'index.js');

  let server: Server;
  let baseUrl: string;
  let tmp: string;
  let received: string[];

  beforeEach(async () => {
    received = [];
    tmp = mkdtempSync(join(tmpdir(), 'orbitmap-docs-status-'));
    server = createServer((req, res) => {
      received.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [],
          meta: { count: 0, total: 0, applied_filters: { status: 'published' } },
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api/agent`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true });
  });

  function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('ORBITMAP_')) delete env[key];
    }
    env['ORBITMAP_MODE'] = 'cloud';
    env['ORBITMAP_API_KEY'] = 'test-key';
    env['ORBITMAP_API_URL'] = baseUrl;
    env['ORBITMAP_AREA'] = 'orbitmap-cli';

    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        cwd: tmp,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => void (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => void (stderr += String(chunk)));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
  }

  function documentsQuery(): URLSearchParams {
    const url = received.find((path) => path.startsWith('/api/agent/documents'));
    expect(url).toBeDefined();
    return new URL(url ?? '', 'http://x').searchParams;
  }

  it('plain `docs` sends status=published', async () => {
    const result = await run(['docs']);

    expect(result.stderr).not.toContain('unknown option');
    expect(result.code).toBe(0);
    expect(documentsQuery().get('status')).toBe('published');
  });

  it('`docs --status draft,archived` sends the list verbatim', async () => {
    const result = await run(['docs', '--status', 'draft,archived']);

    expect(result.code).toBe(0);
    expect(documentsQuery().get('status')).toBe('draft,archived');
  });

  it('`docs --status all` sends `all`, not a status list', async () => {
    const result = await run(['docs', '--status', 'all']);

    expect(result.code).toBe(0);
    expect(documentsQuery().get('status')).toBe('all');
  });
});
