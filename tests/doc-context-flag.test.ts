/**
 * `--context` on the document UPDATE paths.
 *
 * The when-is-this-relevant hint `orbitmap docs` lists can be changed after import through
 * `doc-update` and `doc-patch`. `PUT`, `PATCH` and the presigned negotiation call all
 * accept the field.
 *
 * Four things are pinned here, each a way the field can silently go missing or do damage:
 *
 * 1. Every wire path carries it — `PUT /documents/{id}`, `PATCH /documents/{id}` and
 *    `POST /documents/{id}/upload-url`. The presigned one is the one that drops metadata
 *    quietly: the PUT to object storage
 *    sends only the file body, so a field missing from the negotiation call is lost with
 *    no error anywhere.
 * 2. An update WITHOUT `--context` sends no `context` key at all. The server writes the
 *    column whenever the key is present, so a defaulted `null` would wipe the hint of
 *    every document an ordinary `doc-update` touches — worse than never having the flag.
 * 3. The command hands the flag to both of its paths, presigned and direct JSON fallback,
 *    and `doc-patch` hands it to the patch call.
 * 4. Local mode stores it under the same rules, `''` clearing it the way the server's
 *    empty-string-to-null conversion clears it in cloud mode.
 *
 * That the flag is registered with Commander is in `command-flag-registration.test.ts`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, loadConfig: vi.fn().mockResolvedValue({}) };
});
vi.mock('../src/adapters/cloud.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/adapters/cloud.js')>()),
  createClient: vi.fn(),
}));

import { docUpdateCommand } from '../src/commands/doc-update.js';
import { docPatchCommand } from '../src/commands/doc-patch.js';
import { createClient } from '../src/adapters/cloud.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';

const mockCreateClient = vi.mocked(createClient);
const API_URL = 'https://test.orbitmap.ai/api/agent';
const CONTEXT = 'Read when wiring a new document write path.';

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
  tmp = mkdtempSync(join(tmpdir(), 'orbitmap-doc-context-'));
  file = join(tmp, 'doc.md');
  writeFileSync(file, '# Spec\n\nBody.\n');
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(tmp, { recursive: true, force: true });
});

// ── 1 + 2. the wire ─────────────────────────────────────────────────────────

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

  it('PUT /documents/{id} carries context', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).updateDocument(
      'spec',
      '# Spec',
      'Rewrote it',
      CONTEXT,
    );

    expect(String(fetchSpy.mock.calls[0]![0])).toContain('/documents/spec');
    expect(sentBody()['context']).toBe(CONTEXT);
    expect(sentBody()['content']).toBe('# Spec');
  });

  it('PUT /documents/{id} sends NO context key when the flag was not used', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).updateDocument(
      'spec',
      '# Spec',
      'Rewrote it',
    );

    // Absent, not null: a present key is a write, and `null` would clear the hint.
    expect('context' in sentBody()).toBe(false);
  });

  it('PATCH /documents/{id} carries context', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).patchDocument(
      'spec',
      [{ op: 'append', content: '## FAQ' }],
      7,
      'Added a FAQ',
      undefined,
      CONTEXT,
    );

    expect(String(fetchSpy.mock.calls[0]![0])).toContain('/documents/spec');
    expect(sentBody()['context']).toBe(CONTEXT);
    expect(sentBody()['base_version']).toBe(7);
  });

  it('PATCH /documents/{id} sends NO context key when the flag was not used', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).patchDocument('spec', [], 7);

    expect('context' in sentBody()).toBe(false);
  });

  it('POST /documents/{id}/upload-url carries context — the path that would drop it', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).requestUpdateUploadUrl(
      'spec',
      'Rewrote it',
      CONTEXT,
    );

    expect(String(fetchSpy.mock.calls[0]![0])).toContain('/documents/spec/upload-url');
    expect(sentBody()['context']).toBe(CONTEXT);
    expect(sentBody()['changelog']).toBe('Rewrote it');
  });

  it('POST /documents/{id}/upload-url sends no context key without the flag', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).requestUpdateUploadUrl('spec');

    expect('context' in sentBody()).toBe(false);
  });

  it('presignedUpdate puts context on the negotiation call, not on the storage PUT', async () => {
    fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/upload-url')) {
        return ok({
          data: {
            upload_id: 'u1',
            document_id: 'd1',
            version: 8,
            presigned_url: 'https://storage.example/put/d1',
            storage_path: 'docs/d1/8.md',
            expires_at: '2030-01-01T00:00:00Z',
          },
        });
      }
      if (url.startsWith('https://storage.example/')) {
        return new Response('', { status: 200 });
      }
      return ok({ data: { document_id: 'd1', version: 8, updated: true } });
    });

    const result = await new CloudAdapter('key', 'orbitmap-cli', API_URL).presignedUpdate(
      'spec',
      file,
      'Rewrote it',
      CONTEXT,
    );

    expect(result).toMatchObject({ data: { version: 8, updated: true } });
    const negotiation = fetchSpy.mock.calls.find((call) =>
      String(call[0]).endsWith('/upload-url'),
    );
    expect(negotiation).toBeDefined();
    expect(
      JSON.parse(String((negotiation![1] as RequestInit).body))['context'],
    ).toBe(CONTEXT);
  });
});

// ── 3. the commands hand the flag to every path they have ───────────────────

describe('doc-update --context', () => {
  it('sends context on the presigned path', async () => {
    const presignedUpdate = vi.fn().mockResolvedValue({
      data: { document_id: 'd1', version: 8, updated: true },
      upload_method: 'presigned',
    });
    mockCreateClient.mockResolvedValue({ presignedUpdate } as never);

    await docUpdateCommand('spec', { json: false, file, context: CONTEXT });

    expect(process.exitCode).toBeUndefined();
    // (idOrSlug, filePath, changelog, context, onProgress)
    expect(presignedUpdate.mock.calls[0]?.[3]).toBe(CONTEXT);
  });

  it('sends context on the direct JSON fallback', async () => {
    const updateDocument = vi
      .fn()
      .mockResolvedValue({ data: { document_id: 'd1', version: 8, updated: true } });
    mockCreateClient.mockResolvedValue({
      presignedUpdate: vi.fn().mockResolvedValue(null),
      updateDocument,
    } as never);

    await docUpdateCommand('spec', {
      json: false,
      file,
      changelog: 'Rewrote it',
      context: CONTEXT,
    });

    expect(process.exitCode).toBeUndefined();
    // (idOrSlug, content, changelog, context)
    expect(updateDocument.mock.calls[0]?.[3]).toBe(CONTEXT);
  });

  it('passes undefined on both paths when --context was not used', async () => {
    const updateDocument = vi
      .fn()
      .mockResolvedValue({ data: { document_id: 'd1', version: 8, updated: true } });
    const presignedUpdate = vi.fn().mockResolvedValue(null);
    mockCreateClient.mockResolvedValue({ presignedUpdate, updateDocument } as never);

    await docUpdateCommand('spec', { json: false, file });

    expect(presignedUpdate.mock.calls[0]?.[3]).toBeUndefined();
    expect(updateDocument.mock.calls[0]?.[3]).toBeUndefined();
  });
});

describe('doc-patch --context', () => {
  const baseOpts = { json: false, baseVersion: '7' };

  it('sends context with the operations', async () => {
    const patchDocument = vi.fn().mockResolvedValue({
      data: { document_id: 'd1', version: 8, updated: true },
    });
    mockCreateClient.mockResolvedValue({ patchDocument } as never);

    await docPatchCommand('spec', {
      ...baseOpts,
      append: true,
      content: '## FAQ',
      context: CONTEXT,
    });

    expect(process.exitCode).toBeUndefined();
    // (idOrSlug, operations, baseVersion, changelog, dryRun, context)
    expect(patchDocument.mock.calls[0]?.[5]).toBe(CONTEXT);
    expect(patchDocument.mock.calls[0]?.[1]).toEqual([{ op: 'append', content: '## FAQ' }]);
  });

  it('passes undefined when --context was not used', async () => {
    const patchDocument = vi.fn().mockResolvedValue({
      data: { document_id: 'd1', version: 8, updated: true },
    });
    mockCreateClient.mockResolvedValue({ patchDocument } as never);

    await docPatchCommand('spec', { ...baseOpts, append: true, content: '## FAQ' });

    expect(patchDocument.mock.calls[0]?.[5]).toBeUndefined();
  });
});

// ── 4. local mode records the same field under the same rules ───────────────

describe('local mode', () => {
  let dir: string;
  let store: LocalStore;
  let adapter: LocalAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-doc-context-'));
    const workspacePath = join(dir, 'workspace');
    store = new LocalStore(workspacePath);
    await store.scaffold({
      name: 'My Orbit',
      slug: 'my-orbit',
      area: { name: 'My App', slug: 'my-app' },
    });
    adapter = new LocalAdapter({ workspacePath, area: 'my-app' });
    await adapter.importDocument({
      title: 'Architecture Guide',
      type: 'architecture',
      content: '# Architecture Guide\n\nBody.\n',
      context: 'The original hint.',
    });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('rewrites the stored context and still bumps the version', async () => {
    const response = (await adapter.updateDocument(
      'architecture-guide',
      '# Architecture Guide\n\nRewritten.\n',
      'Rewrote it',
      CONTEXT,
    )) as { data: { version: number; updated: boolean } };

    expect(response.data).toMatchObject({ version: 2, updated: true });

    const doc = await store.readDocument('architecture-guide');
    expect(doc.frontmatter.context).toBe(CONTEXT);
    // The store normalises the trailing newline away on write.
    expect(doc.body).toBe('# Architecture Guide\n\nRewritten.');
  });

  it('leaves the stored context alone when no context was passed', async () => {
    await adapter.updateDocument('architecture-guide', '# Architecture Guide\n\nRewritten.\n');

    const doc = await store.readDocument('architecture-guide');
    expect(doc.frontmatter.context).toBe('The original hint.');
  });

  it('clears the hint on an empty context, the way the API does', async () => {
    await adapter.updateDocument(
      'architecture-guide',
      '# Architecture Guide\n\nRewritten.\n',
      undefined,
      '',
    );

    const doc = await store.readDocument('architecture-guide');
    expect(doc.frontmatter.context).toBeNull();
  });

  // doc-patch is supported in local mode; it carries --context like doc-update.
  it('doc-patch stores the context it is given', async () => {
    const current = await store.readDocument('architecture-guide');
    await adapter.patchDocument(
      'architecture-guide',
      [{ op: 'append', content: 'Appended.' }],
      current.frontmatter.version,
      undefined,
      undefined,
      CONTEXT,
    );

    const doc = await store.readDocument('architecture-guide');
    expect(doc.frontmatter.context).toBe(CONTEXT);
  });
});
