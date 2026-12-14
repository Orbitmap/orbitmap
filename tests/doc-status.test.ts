/**
 * `orbitmap doc-status` on a mocked adapter: the status vocabulary
 * and the optional lock are checked BEFORE any call, the flip goes to
 * `setDocumentStatus()` with only the fields that were given, the acknowledgement (not the
 * echoed status) decides success, and every lifecycle refusal the server can answer with
 * is translated into a message that names the real cause and the way out.
 *
 * Network-free: the adapter factory and the write-target confirmation are mocked, so the
 * assertions are on what the command handed the adapter and on what it printed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createAdapter } = vi.hoisted(() => ({ createAdapter: vi.fn() }));
vi.mock('../src/adapters/factory.js', () => ({ createAdapter }));
vi.mock('../src/write-target.js', () => ({ confirmWriteTarget: vi.fn(async () => {}) }));

import { docStatusCommand } from '../src/commands/doc-status.js';
import { OrbitMapAPIError } from '../src/errors.js';

let out: string[];
let err: string[];
let setDocumentStatus: ReturnType<typeof vi.fn>;

const ACK = {
  data: {
    document_id: '019cc8a1-621b-71fa-ad96-75eb06a7aa9a',
    slug: 'contract-golden-document',
    status: 'archived',
    version: 4,
    updated: true,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
  setDocumentStatus = vi.fn().mockResolvedValue(ACK);
  createAdapter.mockResolvedValue({ setDocumentStatus });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function refuse(code: string, status: number, message: string): void {
  setDocumentStatus.mockRejectedValue(new OrbitMapAPIError(message, code, status));
}

/** The command refused locally: the adapter was never even built. */
function assertRefusedLocally(fragment: string): void {
  expect(createAdapter, 'a local refusal must not build an adapter').not.toHaveBeenCalled();
  expect(setDocumentStatus).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(err.join('\n')).toContain(fragment);
}

describe('doc-status — vocabulary', () => {
  it('refuses a status outside the vocabulary before any call', async () => {
    await docStatusCommand('contract-golden-document', 'retired', { json: false });
    assertRefusedLocally('Invalid document status "retired"');
    expect(err.join('\n')).toContain('draft, published, archived');
  });

  it('refuses a non-integer --base-version before any call', async () => {
    await docStatusCommand('contract-golden-document', 'published', {
      json: false,
      baseVersion: 'abc',
    });
    assertRefusedLocally('--base-version must be a positive integer');
  });

  it('refuses --base-version 0', async () => {
    await docStatusCommand('contract-golden-document', 'published', {
      json: false,
      baseVersion: '0',
    });
    assertRefusedLocally('--base-version must be a positive integer');
  });
});

describe('doc-status — happy path', () => {
  it('flips the status with no lock when neither flag was given', async () => {
    await docStatusCommand('contract-golden-document', 'archived', { json: false });

    expect(setDocumentStatus).toHaveBeenCalledWith('contract-golden-document', 'archived', {
      base_version: undefined,
      changelog: undefined,
    });
    expect(process.exitCode ?? 0).toBe(0);
    expect(err).toEqual([]);
    const text = out.join('\n');
    expect(text).toContain('"contract-golden-document" is now archived');
    // The version in the ack is the CONTENT version; the text must say it did not move.
    expect(text).toContain('version (4) untouched');
    // Archiving names the way back, so an agent reading the ack knows how to undo it.
    expect(text).toContain('orbitmap doc-status contract-golden-document published');
  });

  it('passes the lock pair through, base_version as an integer', async () => {
    await docStatusCommand('contract-golden-document', 'published', {
      json: false,
      baseVersion: '4',
      changelog: 'Reviewed and published.',
    });

    expect(setDocumentStatus).toHaveBeenCalledWith('contract-golden-document', 'published', {
      base_version: 4,
      changelog: 'Reviewed and published.',
    });
  });

  it('a reference travels verbatim — resolution is the server\'s job', async () => {
    await docStatusCommand(ACK.data.document_id, 'draft', { json: false });
    expect(setDocumentStatus.mock.calls[0]?.[0]).toBe(ACK.data.document_id);
  });

  it('--json prints the raw envelope and nothing else', async () => {
    await docStatusCommand('contract-golden-document', 'archived', { json: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(err).toEqual([]);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual(ACK);
  });

  it('fails when the server answers updated: false', async () => {
    setDocumentStatus.mockResolvedValue({ data: { ...ACK.data, updated: false } });

    await docStatusCommand('contract-golden-document', 'archived', { json: false });

    expect(process.exitCode).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('WRITE_NOT_ACKNOWLEDGED');
    expect(err.join('\n')).toContain('NOT updated');
  });
});

// The text of each refusal is proven once in doc-errors.test.ts; these pin that doc-status
// routes its errors through that renderer, and that an unmapped code keeps the server's text.
describe('doc-status — refusals name the real cause', () => {
  it('--json keeps the wire code and status under the friendly text', async () => {
    refuse('DOCUMENT_ARCHIVED', 409, 'Document is archived.');

    await docStatusCommand('contract-golden-document', 'draft', { json: true });

    expect(process.exitCode).toBe(1);
    expect(out).toEqual([]);
    const envelope = JSON.parse(err.join('\n')) as { error: Record<string, unknown> };
    expect(envelope.error.code).toBe('DOCUMENT_ARCHIVED');
    expect(envelope.error.status).toBe(409);
    expect(String(envelope.error.message)).toContain('orbitmap doc-status <id-or-slug> published');
  });

  it('an unknown code falls through with the server\'s own text', async () => {
    refuse('DOCUMENT_NOT_FOUND', 404, 'No such document.');

    await docStatusCommand('nope', 'published', { json: false });

    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('No such document.');
  });
});

// ── The wire: what CloudAdapter actually sends for the two lifecycle routes ─────────────
// The factory is mocked above, so the adapter is built by hand and `fetch` is spied on.

import { CloudAdapter } from '../src/adapters/cloud.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';

function sentBody(fetchSpy: ReturnType<typeof vi.spyOn>): {
  method: string;
  path: string;
  body: Record<string, unknown>;
} {
  const call = fetchSpy.mock.calls[0];
  const init = call?.[1] as { method?: string; body?: string } | undefined;
  return {
    method: init?.method ?? 'GET',
    path: String(call?.[0]).replace(API_URL, ''),
    body: JSON.parse(init?.body ?? '{}') as Record<string, unknown>,
  };
}

describe('CloudAdapter — lifecycle routes on the wire', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify(ACK), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });

  it('setDocumentStatus PATCHes /documents/{ref}/status with only the given lock fields', async () => {
    const adapter = new CloudAdapter('key', 'test-area', API_URL);
    await adapter.setDocumentStatus('contract-golden-document', 'archived', {
      base_version: 4,
      changelog: undefined,
    });

    const request = sentBody(fetchSpy);
    expect(request.method).toBe('PATCH');
    expect(request.path).toBe('/documents/contract-golden-document/status');
    expect(request.body).toEqual({ status: 'archived', base_version: 4 });
  });

  it('setDocumentStatus without a lock sends the status alone', async () => {
    await new CloudAdapter('key', 'test-area', API_URL).setDocumentStatus('doc', 'draft');
    expect(sentBody(fetchSpy).body).toEqual({ status: 'draft' });
  });

  it('updateDocumentMetadata carries the lock pair next to the fields, never a slug', async () => {
    await new CloudAdapter('key', 'test-area', API_URL).updateDocumentMetadata('doc', {
      title: 'T',
      base_version: 4,
      changelog: 'Relabelled.',
    });

    const request = sentBody(fetchSpy);
    expect(request.method).toBe('PATCH');
    expect(request.path).toBe('/documents/doc/metadata');
    expect(request.body).toEqual({ title: 'T', base_version: 4, changelog: 'Relabelled.' });
  });
});
