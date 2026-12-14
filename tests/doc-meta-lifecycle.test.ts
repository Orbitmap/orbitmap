/**
 * `orbitmap doc-meta`: a document's title, type and context are COLUMNS, written on their own
 * route. A metadata edit is not a content edit, so the version number keeps meaning "the
 * content changed", and the slug never moves. The command takes an optional optimistic lock
 * (`--base-version`, `--changelog`).
 *
 * Two layers:
 * - a mocked adapter for the local refusals, the lock pair and the refusal wiring;
 * - both real adapters (cloud over a golden-answering `fetch`, local over a throwaway
 *   workspace) for what reaches the wire and the files. The factory mock delegates to the
 *   real `createAdapter` there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createAdapter, realCreateAdapter } = vi.hoisted(() => ({
  createAdapter: vi.fn(),
  realCreateAdapter: { current: undefined as undefined | ((...a: unknown[]) => unknown) },
}));
vi.mock('../src/adapters/factory.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/adapters/factory.js')>();
  realCreateAdapter.current = real.createAdapter as (...a: unknown[]) => unknown;
  return { ...real, createAdapter };
});
vi.mock('../src/write-target.js', () => ({ confirmWriteTarget: vi.fn(async () => {}) }));

import { docMetaCommand } from '../src/commands/doc-meta.js';
import { OrbitMapAPIError } from '../src/errors.js';
import { data, useTwoAdapterHarness } from './support/two-adapter-harness.js';

let out: string[];
let err: string[];
let updateDocumentMetadata: ReturnType<typeof vi.fn>;

const ACK = {
  data: {
    document_id: '019cc8a1-621b-71fa-ad96-75eb06a7aa9a',
    title: 'Contract Metadata Document, Relabelled',
    type: 'decision',
    context: null,
    slug: 'contract-golden-document',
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
  updateDocumentMetadata = vi.fn().mockResolvedValue(ACK);
  createAdapter.mockResolvedValue({ updateDocumentMetadata });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function refuse(code: string, status: number, message: string): void {
  updateDocumentMetadata.mockRejectedValue(new OrbitMapAPIError(message, code, status));
}

function assertRefusedLocally(fragment: string): void {
  expect(createAdapter, 'a local refusal must not build an adapter').not.toHaveBeenCalled();
  expect(updateDocumentMetadata).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(err.join('\n')).toContain(fragment);
}

describe('doc-meta — local refusals still come first', () => {
  it('refuses when none of the three metadata flags was given, lock or no lock', async () => {
    await docMetaCommand('contract-golden-document', {
      json: false,
      baseVersion: '4',
      changelog: 'nothing to see',
    });
    assertRefusedLocally('at least one of --title, --type, --context');
  });

  it('refuses a type outside DOCUMENT_TYPES', async () => {
    await docMetaCommand('contract-golden-document', { json: false, type: 'memo' });
    assertRefusedLocally('Invalid document type "memo"');
  });

  it('refuses a non-integer --base-version', async () => {
    await docMetaCommand('contract-golden-document', {
      json: false,
      title: 'T',
      baseVersion: 'four',
    });
    assertRefusedLocally('--base-version must be a positive integer');
  });

  it('--json refusal is the VALIDATION_ERROR envelope on stderr', async () => {
    await docMetaCommand('contract-golden-document', { json: true });
    expect(out).toEqual([]);
    const envelope = JSON.parse(err.join('\n')) as { error: Record<string, unknown> };
    expect(envelope.error.code).toBe('VALIDATION_ERROR');
    expect(envelope.error.status).toBe(422);
  });
});

describe('doc-meta — happy path with the lock', () => {
  it('hands the adapter the fields plus the lock pair, base_version as an integer', async () => {
    await docMetaCommand('contract-golden-document', {
      json: false,
      title: 'Contract Metadata Document, Relabelled',
      baseVersion: '4',
      changelog: 'Relabelled.',
    });

    expect(updateDocumentMetadata).toHaveBeenCalledWith('contract-golden-document', {
      title: 'Contract Metadata Document, Relabelled',
      type: undefined,
      context: undefined,
      base_version: 4,
      changelog: 'Relabelled.',
    });
    expect(process.exitCode ?? 0).toBe(0);
    expect(out.join('\n')).toContain('metadata updated');
    expect(out.join('\n')).toContain('version (4) untouched');
  });

  it('omits the lock when neither flag was given', async () => {
    await docMetaCommand('contract-golden-document', { json: false, type: 'decision' });

    const sent = updateDocumentMetadata.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sent.base_version).toBeUndefined();
    expect(sent.changelog).toBeUndefined();
    // Still no slug on the way out: renaming never moves a document.
    expect(sent).not.toHaveProperty('slug');
  });

  it('--json prints the raw envelope and nothing else', async () => {
    await docMetaCommand('contract-golden-document', { json: true, title: 'T', baseVersion: '4' });

    expect(process.exitCode ?? 0).toBe(0);
    expect(err).toEqual([]);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual(ACK);
  });
});

// The text of each refusal is proven once in doc-errors.test.ts; this pins that doc-meta
// routes its errors through that renderer.
describe('doc-meta — lifecycle refusals name the real cause', () => {
  it('--json keeps the wire code and status under the friendly text', async () => {
    refuse('VERSION_CONFLICT', 409, 'Document has been modified. Expected version 3, current is 4.');

    await docMetaCommand('contract-golden-document', { json: true, title: 'T', baseVersion: '3' });

    expect(process.exitCode).toBe(1);
    expect(out).toEqual([]);
    const envelope = JSON.parse(err.join('\n')) as { error: Record<string, unknown> };
    expect(envelope.error.code).toBe('VERSION_CONFLICT');
    expect(envelope.error.status).toBe(409);
    expect(String(envelope.error.message)).toContain('current is 4');
  });
});

// ── Both real adapters ──────────────────────────────────────────────────────

describe('doc-meta on the real adapters', () => {
  const h = useTwoAdapterHarness();

  beforeEach(() => {
    createAdapter.mockImplementation((...a: unknown[]) => realCreateAdapter.current!(...a));
  });

  describe('doc-meta (cloud)', () => {
    it('PATCHes /documents/{id_or_slug}/metadata with only the fields that were given', async () => {
      h.respondWith('document-metadata');

      await docMetaCommand('contract-golden-document', {
        json: false,
        title: 'Contract Metadata Document, Relabelled',
        type: 'decision',
      });

      h.assertClean();
      const request = h.sent();
      expect(request.method).toBe('PATCH');
      expect(request.path).toBe('/documents/contract-golden-document/metadata');
      expect(request.body).toEqual({
        title: 'Contract Metadata Document, Relabelled',
        type: 'decision',
      });
      // Never the content route, and never a slug: renaming a document must not move it.
      expect(request.body).not.toHaveProperty('slug');
      expect(request.body).not.toHaveProperty('content');
    });

    it('sends an empty --context, which is how a hint is cleared', async () => {
      h.respondWith('document-metadata');

      await docMetaCommand('contract-golden-document', { json: true, context: '' });

      expect(h.sent().body).toEqual({ context: '' });
    });

    it('parses the golden envelope and says the version did not move', async () => {
      h.respondWith('document-metadata');

      await docMetaCommand('contract-golden-document', { json: false, type: 'decision' });

      h.assertClean();
      expect(h.out.join('\n')).toContain('metadata updated');
      expect(h.out.join('\n')).toContain('version (4) untouched');
    });

    it('refuses when no field was given', async () => {
      h.respondWith('document-metadata');

      await docMetaCommand('contract-golden-document', { json: false });

      h.assertRefused('at least one of --title, --type, --context');
    });

    it('refuses a type outside the document vocabulary', async () => {
      h.respondWith('document-metadata');

      await docMetaCommand('contract-golden-document', { json: false, type: 'memo' });

      h.assertRefused('Invalid document type "memo"');
    });

    it('fails when the server answers updated: false', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation((async () =>
        new Response(
          JSON.stringify({
            data: {
              document_id: 'doc-1',
              title: 'T',
              type: 'spec',
              context: null,
              slug: 'spec',
              version: 4,
              updated: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as never);

      await docMetaCommand('spec', { json: false, title: 'T' });

      expect(process.exitCode).toBe(1);
      expect(h.out).toEqual([]);
      expect(h.err.join('\n')).toContain('WRITE_NOT_ACKNOWLEDGED');
    });
  });

  describe('doc-meta (local)', () => {
    beforeEach(h.startLocal);
    afterEach(h.stopLocal);

    it('rewrites title, type and context while version, slug and body stand still', async () => {
      await h.workspace.adapter.importDocument({
        title: 'Contract Metadata Document',
        type: 'spec',
        context: 'The hint it was imported with.',
        content: '# Heading\n\nBody that must not move.\n',
      });
      const before = data<Record<string, unknown>>(
        await h.workspace.adapter.getDocument('contract-metadata-document', 'inline'),
      );

      await docMetaCommand('contract-metadata-document', {
        json: true,
        title: 'Contract Metadata Document, Relabelled',
        type: 'decision',
        context: 'Relabelled by the golden contract snapshot.',
      });

      expect(process.exitCode ?? 0).toBe(0);
      expect(h.printedEnvelope<{ data: Record<string, unknown> }>().data).toMatchObject({
        title: 'Contract Metadata Document, Relabelled',
        type: 'decision',
        context: 'Relabelled by the golden contract snapshot.',
        slug: 'contract-metadata-document',
        version: before['version'],
        updated: true,
      });

      const after = data<Record<string, unknown>>(
        await h.workspace.adapter.getDocument('contract-metadata-document', 'inline'),
      );
      expect(after).toMatchObject({
        title: 'Contract Metadata Document, Relabelled',
        type: 'decision',
        context: 'Relabelled by the golden contract snapshot.',
        // The slug is immutable on the agent surfaces, even when the title changes: other
        // records address the document by it and cannot be found and fixed.
        slug: 'contract-metadata-document',
        // A metadata edit is not a content edit — the version must keep meaning "the content
        // changed", which is the whole reason this route is not the content PUT.
        version: before['version'],
      });
      expect(after['content']).toBe(before['content']);
    });

    it('clears the hint on an empty --context and leaves the rest alone', async () => {
      await h.workspace.adapter.importDocument({
        title: 'Hinted Document',
        type: 'guide',
        context: 'The hint it was imported with.',
        content: 'Body.',
      });

      await docMetaCommand('hinted-document', { json: true, context: '' });

      const after = data<Record<string, unknown>>(
        await h.workspace.adapter.getDocument('hinted-document'),
      );
      expect(after['context']).toBeNull();
      expect(after['title']).toBe('Hinted Document');
      expect(after['type']).toBe('guide');
    });

    it('refuses when no field was given', async () => {
      await h.workspace.adapter.importDocument({
        title: 'Hinted Document',
        type: 'guide',
        content: 'Body.',
      });

      await docMetaCommand('hinted-document', { json: false });

      expect(process.exitCode).toBe(1);
      expect(h.err.join('\n')).toContain('at least one of --title, --type, --context');
    });

    it('answers NOT_FOUND for a document that is not there', async () => {
      await docMetaCommand('no-such-document', { json: false, title: 'T' });

      expect(process.exitCode).toBe(1);
      expect(h.err.join('\n')).toContain('was not found');
    });
  });
});
