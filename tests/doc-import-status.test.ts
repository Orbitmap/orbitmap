/**
 * `doc-import --status` and `--scope`: where a document lands and whether it starts as a draft.
 *
 * Pinned here:
 *
 * 1. Both declarations reach the wire on BOTH creation paths — the presigned negotiation
 *    (`POST /documents/upload-url`, never the confirm step) and the JSON fallback
 *    (`POST /documents`). A field sent on one path only is dropped on the other. Without a
 *    flag the key is absent, so the server default decides.
 * 2. `--status archived` (and any other non-creation value) is refused locally, before any
 *    request, with a message that says why.
 * 3. The confirmation names the status the SERVER acknowledged — in `--json` the raw ack
 *    (which carries `status`), in text the trailing `status: …` — and stays silent on a
 *    server that predates the field.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, loadConfig: vi.fn().mockResolvedValue({}) };
});
vi.mock('../src/adapters/cloud.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/adapters/cloud.js')>()),
  createClient: vi.fn(),
}));

import { docImportCommand } from '../src/commands/doc-import.js';
import { createClient } from '../src/adapters/cloud.js';
import { CloudAdapter } from '../src/adapters/cloud.js';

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
  tmp = mkdtempSync(join(tmpdir(), 'orbitmap-doc-status-'));
  file = join(tmp, 'doc.md');
  writeFileSync(file, '# Spec\n\nBody.\n');
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

function presignedAck(status?: string) {
  return vi.fn().mockResolvedValue({
    data: { document_id: 'd1', slug: 'spec', imported: true, ...(status ? { status } : {}) },
    upload_method: 'presigned',
  });
}

describe('doc-import --status', () => {
  it('refuses archived locally, before any request, and says why', async () => {
    const presignedImport = vi.fn();
    const importDocument = vi.fn();
    mockCreateClient.mockResolvedValue({ presignedImport, importDocument } as never);

    await docImportCommand('Spec', { json: false, type: 'spec', file, status: 'archived' });

    expect(process.exitCode).toBe(1);
    expect(presignedImport).not.toHaveBeenCalled();
    expect(importDocument).not.toHaveBeenCalled();
    const text = err.join('\n');
    expect(text).toContain('archived');
    expect(text).toContain('draft, published');
  });

  it('refuses an unknown status with the valid list, in --json too', async () => {
    const presignedImport = vi.fn();
    mockCreateClient.mockResolvedValue({ presignedImport } as never);

    await docImportCommand('Spec', { json: true, type: 'spec', file, status: 'final' });

    expect(process.exitCode).toBe(1);
    expect(presignedImport).not.toHaveBeenCalled();
    const payload = JSON.parse(err.join('\n')) as { error: { code: string; message: string } };
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(payload.error.message).toContain('"final"');
    expect(payload.error.message).toContain('draft, published');
  });

  it('--json carries the acknowledged status (presigned path)', async () => {
    mockCreateClient.mockResolvedValue({ presignedImport: presignedAck('draft') } as never);

    await docImportCommand('Spec', { json: true, type: 'spec', file, status: 'draft' });

    expect(process.exitCode).toBeUndefined();
    const payload = JSON.parse(out.join('\n')) as {
      data: { status: string; slug: string };
      upload_method: string;
    };
    expect(payload.data.status).toBe('draft');
    expect(payload.data.slug).toBe('spec');
    expect(payload.upload_method).toBe('presigned');
  });

  it('--json carries the acknowledged status (JSON fallback)', async () => {
    mockCreateClient.mockResolvedValue({
      presignedImport: vi.fn().mockResolvedValue(null),
      importDocument: vi.fn().mockResolvedValue({
        data: { document_id: 'd1', slug: 'spec', imported: true, status: 'draft' },
      }),
    } as never);

    await docImportCommand('Spec', { json: true, type: 'spec', file, status: 'draft' });

    const payload = JSON.parse(out.join('\n')) as { data: { status: string }; upload_method: string };
    expect(payload.data.status).toBe('draft');
    expect(payload.upload_method).toBe('direct');
  });

  it('text confirmation names the status the server acknowledged', async () => {
    mockCreateClient.mockResolvedValue({ presignedImport: presignedAck('draft') } as never);

    await docImportCommand('Spec', { json: false, type: 'spec', file, status: 'draft' });

    expect(out.join('\n')).toContain('status: draft');
  });

  it('text confirmation stays as it was on a server that predates the field', async () => {
    mockCreateClient.mockResolvedValue({ presignedImport: presignedAck() } as never);

    await docImportCommand('Spec', { json: false, type: 'spec', file });

    const text = out.join('\n');
    expect(text).toContain('Document imported: "Spec" (slug: spec) [presigned upload]');
    expect(text).not.toContain('status:');
  });
});

describe('doc-import --scope / --status on the wire, through a real CloudAdapter', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  function ok(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /** The parsed JSON body of the first request whose URL ends with `suffix`. */
  function bodyOf(suffix: string): Record<string, unknown> {
    const call = fetchSpy.mock.calls.find((c) => String(c[0]).endsWith(suffix));
    expect(call, `no request to ${suffix}`).toBeDefined();
    return JSON.parse(String((call![1] as RequestInit).body)) as Record<string, unknown>;
  }

  /** `presigned`: upload-url → PUT → confirm-upload. `json`: upload-url is missing → POST /documents. */
  function serve(path: 'presigned' | 'json'): void {
    const ack = { data: { document_id: 'd1', slug: 'spec', imported: true } };
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/documents/upload-url')) {
        return path === 'json'
          ? ok({ message: 'The route could not be found.' }, 404)
          : ok({
              data: {
                upload_id: 'u1',
                document_id: 'd1',
                presigned_url: 'https://r2.example/put',
                storage_path: 'docs/d1.md',
                expires_at: '2026-01-01T00:00:00Z',
              },
            });
      }
      if (url === 'https://r2.example/put') return new Response(null, { status: 200 });
      if (url.endsWith('/documents/confirm-upload')) return ok(ack);
      if (url.endsWith('/documents')) return ok(ack);
      throw new Error(`unexpected request ${url}`);
    });
    mockCreateClient.mockResolvedValue(new CloudAdapter('key', 'orbitmap-cli', API_URL) as never);
  }

  const CREATE_REQUEST = { presigned: '/documents/upload-url', json: '/documents' } as const;

  it.each(['presigned', 'json'] as const)('%s path: --scope and --status reach the create request', async (path) => {
    serve(path);

    await docImportCommand('Spec', { json: false, type: 'spec', file, scope: 'workspace', status: 'draft' });

    expect(process.exitCode).toBeUndefined();
    expect(bodyOf(CREATE_REQUEST[path])).toMatchObject({ scope: 'workspace', status: 'draft' });
    if (path === 'presigned') {
      // The server parks both with the upload record; the confirm step carries neither.
      const confirm = bodyOf('/documents/confirm-upload');
      expect('scope' in confirm).toBe(false);
      expect('status' in confirm).toBe(false);
    }
  });

  it.each(['presigned', 'json'] as const)('%s path: without the flags neither key is sent', async (path) => {
    serve(path);

    await docImportCommand('Spec', { json: false, type: 'spec', file });

    expect(process.exitCode).toBeUndefined();
    const body = bodyOf(CREATE_REQUEST[path]);
    expect('scope' in body).toBe(false);
    expect('status' in body).toBe(false);
  });
});
