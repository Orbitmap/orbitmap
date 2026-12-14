/**
 * Document scope on the CLI: scope is declared, acknowledgements are read, and every
 * refusal names its own cause.
 *
 * Pinned here:
 *
 * 1. `doc-import --scope` stays independent of `--workspace-id`. That the declaration
 *    reaches BOTH creation paths is proven in tests/doc-import-status.test.ts.
 * 2. `--area all` on a document write is refused. Stripped before the multi-area
 *    guard could count it, it would mean nothing while `X-Orbitmap-Area` still went
 *    out — "span everything" would silently become "whatever this directory maps to".
 * 3. `updated: false` / `imported: false` fail the command. Reporting success off the
 *    version number alone would let a write that never persisted look like one that did.
 * 4. Each document command routes its refusals through the friendly text, which names
 *    the SCOPE, not the reference (the text itself: tests/doc-errors.test.ts).
 *
 * The Commander wiring (the `--area all` exit code, and that the new flags are registered
 * at all) is proved by spawning `dist/index.js` against a loopback stub, because nothing
 * in-process parses argv. That section needs a build — `npm run build` / `npm run verify`,
 * the same precondition `work-log.test.ts` and `e2e-files-skill-lifecycle.test.ts` carry.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, loadConfig: vi.fn().mockResolvedValue({}) };
});
vi.mock('../src/adapters/cloud.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/adapters/cloud.js')>()),
  createClient: vi.fn(),
}));

import { docImportCommand } from '../src/commands/doc-import.js';
import { docUpdateCommand } from '../src/commands/doc-update.js';
import { docUnshareCommand, docShareCommand } from '../src/commands/doc-share.js';
import { createClient } from '../src/adapters/cloud.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { OrbitMapAPIError } from '../src/errors.js';
import {
  DOCUMENT_WRITE_COMMANDS,
  allAreasWriteRejection,
  multiAreaRejection,
} from '../src/list-options.js';

const mockCreateClient = vi.mocked(createClient);
const API_URL = 'https://test.orbitmap.ai/api/agent';

let out: string[];
let err: string[];
let tmp: string;
let file: string;

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  tmp = mkdtempSync(join(tmpdir(), 'orbitmap-doc-scope-'));
  file = join(tmp, 'doc.md');
  writeFileSync(file, '# Spec\n\nBody.\n');
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

// ── 1. --scope next to --workspace-id ──

describe('doc-import --scope', () => {
  it('keeps --workspace-id independent of the scope declaration', async () => {
    const presignedImport = vi.fn().mockResolvedValue({
      data: { document_id: 'd1', slug: 'spec', imported: true },
      upload_method: 'presigned',
    });
    mockCreateClient.mockResolvedValue({ presignedImport } as never);

    await docImportCommand('Spec', {
      json: false,
      type: 'spec',
      file,
      scope: 'area',
      workspaceId: 'other-workspace',
    });

    expect(presignedImport).toHaveBeenCalledWith(
      file,
      expect.objectContaining({ scope: 'area', workspace_id: 'other-workspace' }),
      expect.anything(),
    );
  });

  it('refuses an unknown scope before any request', async () => {
    const presignedImport = vi.fn();
    mockCreateClient.mockResolvedValue({ presignedImport } as never);

    await docImportCommand('Spec', {
      json: false,
      type: 'spec',
      file,
      scope: 'project',
    });

    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('VALIDATION_ERROR');
    expect(err.join('\n')).toContain('workspace, area');
    expect(presignedImport).not.toHaveBeenCalled();
  });

  it('announces a workspace-level import as workspace level, not as an area write', async () => {
    mockCreateClient.mockResolvedValue({
      presignedImport: vi.fn().mockResolvedValue({
        data: { document_id: 'd1', slug: 'spec', imported: true },
        upload_method: 'presigned',
      }),
    } as never);

    await docImportCommand('Spec', {
      json: false,
      type: 'spec',
      file,
      scope: 'workspace',
      cwd: tmp,
    } as never);

    expect(err.join('\n')).toContain('import document → creates at workspace level');
    expect(err.join('\n')).not.toContain('creates in area');
  });

  it('in files mode announces every import as workspace level — there are no area links', async () => {
    const { LocalStore } = await import('../src/adapters/local/store.js');
    const ws = join(tmp, 'ws');
    await new LocalStore(ws).scaffold({ name: 'T', slug: 't', area: { name: 'Taxes', slug: 'taxes' } });
    process.env['ORBITMAP_MODE'] = 'local';
    process.env['ORBITMAP_WORKSPACE'] = ws;
    mockCreateClient.mockResolvedValue({
      presignedImport: vi.fn().mockResolvedValue({
        data: { document_id: 'd1', slug: 'spec', imported: true },
        upload_method: 'presigned',
      }),
    } as never);

    try {
      await docImportCommand('Spec', { json: false, type: 'spec', file, area: 'taxes', cwd: tmp } as never);
    } finally {
      delete process.env['ORBITMAP_MODE'];
      delete process.env['ORBITMAP_WORKSPACE'];
    }

    expect(err.join('\n')).toContain('import document → creates');
    expect(err.join('\n')).not.toContain('creates in area');
  });
});

describe('CloudAdapter wire format', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  function ok(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function sentBody(call = 0): Record<string, unknown> {
    const init = fetchSpy.mock.calls[call]![1] as RequestInit;
    return JSON.parse(String(init.body)) as Record<string, unknown>;
  }

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok({ data: {} }));
  });

  it('DELETE .../share/{area} carries confirm_workspace_scope in body and query', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).unshareDocument('d1', 'a1', true);

    const url = String(fetchSpy.mock.calls[0]![0]);
    expect(url).toContain('/documents/d1/share/a1');
    // Body AND query: a DELETE body is the one payload an intermediary may drop, and the
    // server accepts either spelling.
    expect(url).toContain('confirm_workspace_scope=true');
    expect(sentBody()['confirm_workspace_scope']).toBe(true);
  });

  it('sends no confirmation and no body when it was not asked for', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).unshareDocument('d1', 'a1');

    const url = String(fetchSpy.mock.calls[0]![0]);
    expect(url).not.toContain('confirm_workspace_scope');
    expect((fetchSpy.mock.calls[0]![1] as RequestInit).body).toBeUndefined();
  });

  it('falls back to the JSON endpoint on a route-missing 404', async () => {
    fetchSpy.mockImplementation(async () =>
      ok({ message: 'The route could not be found.' }, 404),
    );

    const result = await new CloudAdapter('key', 'orbitmap-cli', API_URL).presignedUpdate(
      'spec',
      file,
    );

    expect(result).toBeNull();
  });

  it('does NOT fall back when the 404 is about the document itself', async () => {
    fetchSpy.mockImplementation(async () =>
      ok(
        {
          error: {
            code: 'DOCUMENT_NOT_FOUND',
            message: 'No document "spec" in this workspace.',
            status: 404,
          },
        },
        404,
      ),
    );

    await expect(
      new CloudAdapter('key', 'orbitmap-cli', API_URL).presignedUpdate('spec', file),
    ).rejects.toMatchObject({ code: 'DOCUMENT_NOT_FOUND' });
  });
});

// ── 2. --area all on a document write ──

describe('--area all on a document write', () => {
  for (const path of DOCUMENT_WRITE_COMMANDS) {
    it(`${path} is refused and points at the scope declaration`, () => {
      const message = allAreasWriteRejection(path, 'all');
      expect(message).toBeDefined();
      expect(message).toContain('--area all is a list filter');
      expect(message).toContain(
        path === 'doc-import' ? '--scope workspace|area' : 'id or slug',
      );
      expect(message).toContain('zero links means workspace scope');
    });
  }

  it('refuses `all` mixed with a real area, which the multi-area guard cannot see', () => {
    expect(allAreasWriteRejection('doc-update', 'all,web')).toBeDefined();
    // The reason the guard could never fire: `all` is stripped before the count.
    expect(multiAreaRejection('doc-update', 'all,web')).toBeUndefined();
  });

  it('leaves a single named area alone', () => {
    expect(allAreasWriteRejection('doc-update', 'web')).toBeUndefined();
    expect(allAreasWriteRejection('doc-import', undefined)).toBeUndefined();
  });

  it('does not touch the list commands, where `all` is the point', () => {
    expect(allAreasWriteRejection('docs', 'all')).toBeUndefined();
    expect(allAreasWriteRejection('tasks', 'all')).toBeUndefined();
    expect(allAreasWriteRejection('create', 'all')).toBeUndefined();
  });
});

// ── 3. the write is only a success if the server says it happened ──

describe('honest acknowledgements', () => {
  it('doc-update fails when the presigned response says updated: false', async () => {
    mockCreateClient.mockResolvedValue({
      presignedUpdate: vi.fn().mockResolvedValue({
        data: { document_id: 'd1', version: 7, updated: false },
        upload_method: 'presigned',
      }),
    } as never);

    await docUpdateCommand('spec', { json: false, file });

    expect(process.exitCode).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('WRITE_NOT_ACKNOWLEDGED');
    expect(err.join('\n')).toContain('was NOT updated');
    expect(err.join('\n')).not.toContain('updated to version');
  });

  it('doc-update fails when the JSON fallback says updated: false', async () => {
    mockCreateClient.mockResolvedValue({
      presignedUpdate: vi.fn().mockResolvedValue(null),
      updateDocument: vi
        .fn()
        .mockResolvedValue({ data: { document_id: 'd1', version: 7, updated: false } }),
    } as never);

    await docUpdateCommand('spec', { json: false, file });

    expect(process.exitCode).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('was NOT updated');
  });

  it('doc-update still succeeds on updated: true', async () => {
    mockCreateClient.mockResolvedValue({
      presignedUpdate: vi.fn().mockResolvedValue({
        data: { document_id: 'd1', version: 7, updated: true },
        upload_method: 'presigned',
      }),
    } as never);

    await docUpdateCommand('spec', { json: false, file });

    expect(process.exitCode).toBeUndefined();
    expect(out.join('\n')).toContain('version 7');
  });

  it('doc-import fails when the response says imported: false', async () => {
    mockCreateClient.mockResolvedValue({
      presignedImport: vi.fn().mockResolvedValue({
        data: { document_id: 'd1', slug: 'spec', imported: false },
        upload_method: 'presigned',
      }),
    } as never);

    await docImportCommand('Spec', { json: false, type: 'spec', file });

    expect(process.exitCode).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('was NOT imported');
  });

  it('doc-import fails on imported: false from the JSON fallback too', async () => {
    mockCreateClient.mockResolvedValue({
      presignedImport: vi.fn().mockResolvedValue(null),
      importDocument: vi
        .fn()
        .mockResolvedValue({ data: { document_id: 'd1', slug: 'spec', imported: false } }),
    } as never);

    await docImportCommand('Spec', { json: false, type: 'spec', file });

    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('was NOT imported');
  });

  it('reports the failure as a JSON envelope under --json', async () => {
    mockCreateClient.mockResolvedValue({
      presignedUpdate: vi.fn().mockResolvedValue({
        data: { document_id: 'd1', version: 7, updated: false },
        upload_method: 'presigned',
      }),
    } as never);

    await docUpdateCommand('spec', { json: true, file });

    const envelope = err.filter((line) => !line.startsWith('[orbitmap] ')).join('\n');
    const body = JSON.parse(envelope) as { error: { code: string; status: number } };
    expect(body.error.code).toBe('WRITE_NOT_ACKNOWLEDGED');
    expect(out).toEqual([]);
  });
});

// ── 4. refusals that name the cause ──

// The text of every refusal is proven once, over the refusal goldens, in
// tests/doc-errors.test.ts. These only prove that each command routes its refusals there.
describe('document commands route refusals through the friendly text', () => {
  it('doc-unshare renders LAST_AREA_DETACH and names the flag that answers it', async () => {
    mockCreateClient.mockResolvedValue({
      unshareDocument: vi
        .fn()
        .mockRejectedValue(new OrbitMapAPIError('server text', 'LAST_AREA_DETACH', 409)),
    } as never);

    await docUnshareCommand('spec', 'web', { json: false });

    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('--confirm-workspace-scope');
  });

  it('doc-share renders CROSS_WORKSPACE', async () => {
    mockCreateClient.mockResolvedValue({
      shareDocument: vi
        .fn()
        .mockRejectedValue(new OrbitMapAPIError('server text', 'CROSS_WORKSPACE', 422)),
    } as never);

    await docShareCommand('spec', 'other-area', { json: false });

    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('different workspace');
  });

  it('doc-update keeps the wire code in the --json envelope while replacing the text', async () => {
    mockCreateClient.mockResolvedValue({
      presignedUpdate: vi
        .fn()
        .mockRejectedValue(
          new OrbitMapAPIError('server text', 'DOCUMENT_NOT_REACHABLE', 403),
        ),
    } as never);

    await docUpdateCommand('spec', { json: true, file });

    const envelope = err.filter((line) => !line.startsWith('[orbitmap] ')).join('\n');
    const body = JSON.parse(envelope) as { error: { code: string; status: number } };
    expect(body.error.code).toBe('DOCUMENT_NOT_REACHABLE');
    expect(body.error.status).toBe(403);
  });
});

// ── doc-unshare: the confirmation and what it re-scopes ──

describe('doc-unshare --confirm-workspace-scope', () => {
  it('forwards the confirmation to the adapter', async () => {
    const unshareDocument = vi
      .fn()
      .mockResolvedValue({ data: { unshared: true, document_id: 'd1', area_id: 'a1' } });
    mockCreateClient.mockResolvedValue({ unshareDocument } as never);

    await docUnshareCommand('spec', 'web', { json: false, confirmWorkspaceScope: true });

    expect(unshareDocument).toHaveBeenCalledWith('spec', 'web', true);
  });

  it('does not send it when it was not asked for', async () => {
    const unshareDocument = vi
      .fn()
      .mockResolvedValue({ data: { unshared: true, document_id: 'd1', area_id: 'a1' } });
    mockCreateClient.mockResolvedValue({ unshareDocument } as never);

    await docUnshareCommand('spec', 'web', { json: false });

    expect(unshareDocument).toHaveBeenCalledWith('spec', 'web', undefined);
  });

  it('says the document became workspace-level when the response says so', async () => {
    mockCreateClient.mockResolvedValue({
      unshareDocument: vi.fn().mockResolvedValue({
        data: { unshared: true, document_id: 'd1', area_id: 'a1', scope: 'workspace' },
      }),
    } as never);

    await docUnshareCommand('spec', 'web', { json: false, confirmWorkspaceScope: true });

    expect(out.join('\n')).toContain('now workspace-level');
  });

  it('stays quiet about scope when the document still has areas', async () => {
    mockCreateClient.mockResolvedValue({
      unshareDocument: vi.fn().mockResolvedValue({
        data: { unshared: true, document_id: 'd1', area_id: 'a1', scope: 'area' },
      }),
    } as never);

    await docUnshareCommand('spec', 'web', { json: false });

    expect(out.join('\n')).not.toContain('workspace-level');
  });
});

// ── Commander wiring, through the real binary ──

/**
 * Requires a build (`npm run build`, or `npm run verify`) — the `--area all` refusal lives
 * in the `preAction` hook of `src/index.ts`, which no in-process test can reach because
 * `index.ts` calls `program.parse()` at import time.
 */
describe('document commands — Commander wiring (spawned binary)', () => {
  const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist', 'index.js');

  let server: Server;
  let baseUrl: string;
  let received: Array<{
    method: string;
    path: string;
    body: Record<string, unknown>;
  }>;
  /** Set per test: the upload-url endpoint either answers or 404s the negotiation. */
  let presignedAvailable: boolean;

  beforeEach(async () => {
    received = [];
    presignedAvailable = true;
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => void chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        let body: Record<string, unknown> = {};
        try {
          body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        } catch {
          body = {};
        }
        const path = req.url ?? '';
        received.push({ method: req.method ?? '', path, body });

        const json = (status: number, payload: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };

        if (path.startsWith('/r2/')) {
          res.writeHead(200);
          res.end();
          return;
        }
        if (path === '/api/agent/documents/upload-url') {
          if (!presignedAvailable) {
            json(404, { message: 'The route documents/upload-url could not be found.' });
            return;
          }
          json(201, {
            data: {
              upload_id: 'up-1',
              document_id: 'doc-1',
              presigned_url: `${baseUrl.replace('/api/agent', '')}/r2/put`,
              storage_path: 'workspaces/w/doc-1/current.md',
              expires_at: '2030-01-01T00:00:00Z',
            },
          });
          return;
        }
        if (path === '/api/agent/documents/confirm-upload') {
          json(200, { data: { document_id: 'doc-1', slug: 'spec', imported: true } });
          return;
        }
        if (path === '/api/agent/documents') {
          json(201, { data: { document_id: 'doc-1', slug: 'spec', imported: true } });
          return;
        }
        if (path.includes('/share/')) {
          json(200, {
            data: {
              unshared: true,
              document_id: 'doc-1',
              area_id: 'area-1',
              scope: 'workspace',
            },
          });
          return;
        }
        json(200, { data: {} });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api/agent`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function run(
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('ORBITMAP_')) delete env[key];
    }
    env['ORBITMAP_MODE'] = 'cloud';
    env['ORBITMAP_API_KEY'] = 'test-key';
    env['ORBITMAP_API_URL'] = baseUrl;
    env['ORBITMAP_AREA'] = 'orbitmap-cli';
    env['ORBITMAP_YES'] = '1';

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

  it('--scope workspace reaches the presigned metadata', async () => {
    const result = await run([
      'doc-import',
      'Spec',
      '--type',
      'spec',
      '--file',
      file,
      '--scope',
      'workspace',
    ]);

    expect(result.code).toBe(0);
    const uploadUrl = received.find((r) => r.path === '/api/agent/documents/upload-url');
    expect(uploadUrl?.body['scope']).toBe('workspace');
  });

  it('--scope workspace reaches the JSON fallback body', async () => {
    presignedAvailable = false;

    const result = await run([
      'doc-import',
      'Spec',
      '--type',
      'spec',
      '--file',
      file,
      '--scope',
      'workspace',
    ]);

    expect(result.code).toBe(0);
    const create = received.find(
      (r) => r.path === '/api/agent/documents' && r.method === 'POST',
    );
    expect(create?.body['scope']).toBe('workspace');
  });

  it('--confirm-workspace-scope reaches the unshare request', async () => {
    const result = await run([
      'doc-unshare',
      'spec',
      'web',
      '--confirm-workspace-scope',
    ]);

    expect(result.stderr).not.toContain('unknown option');
    expect(result.code).toBe(0);
    const unshare = received.find((r) => r.method === 'DELETE');
    expect(unshare?.body['confirm_workspace_scope']).toBe(true);
    expect(unshare?.path).toContain('confirm_workspace_scope=true');
    expect(result.stdout).toContain('now workspace-level');
  });

  for (const args of [
    ['doc-import', 'Spec', '--type', 'spec', '--file', 'FILE'],
    ['doc-update', 'spec', '--file', 'FILE'],
    ['doc-patch', 'spec', '--base-version', '1', '--append', '--content', 'x'],
    ['doc-share', 'spec', 'web'],
    ['doc-unshare', 'spec', 'web'],
    ['doc-visibility', 'spec', 'web'],
  ]) {
    it(`${args[0]} --area all exits non-zero and writes nothing`, async () => {
      const result = await run([
        ...args.map((a) => (a === 'FILE' ? file : a)),
        '--area',
        'all',
      ]);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('--area all is a list filter');
      expect(result.stderr).toContain(
        args[0] === 'doc-import' ? '--scope' : 'id or slug',
      );
      expect(received).toEqual([]);
    });
  }
});
