/**
 * Local-mode document lifecycle: the same rules as cloud, kept in
 * the frontmatter:
 *
 * 1. import lands as `published` unless `--status draft` was passed; `archived` is refused
 *    at creation;
 * 2. `docs` narrows to `published` by default and counts what it hid in `hidden_by_status`;
 * 3. `doc-status` flips the frontmatter `status` there and back, leaves `version`, the slug
 *    and unknown keys alone, and honours `--base-version`;
 * 4. `doc-meta` rewrites title / type / context only, leaves slug, version and unknown
 *    keys alone, and honours `--base-version`;
 * 5. a content write to an archived document is refused with the cloud's own
 *    `DOCUMENT_ARCHIVED` 409 — and accepted again after the flip back.
 *
 * Local mode keeps no history: `changelog` is accepted and never written anywhere.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { OrbitMapAPIError } from '../src/errors.js';

let dir: string;
let workspacePath: string;
let store: LocalStore;
let adapter: LocalAdapter;

const AREA_SLUG = 'my-app';
const BODY = '# Guide\n\n## Overview\n\nThe overview body.';

interface Envelope<T> {
  data: T;
  meta?: Record<string, unknown>;
}
type Dict = Record<string, unknown>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-doc-lifecycle-'));
  workspacePath = join(dir, 'workspace');
  store = new LocalStore(workspacePath);
  await store.scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'My App', slug: AREA_SLUG },
  });
  adapter = new LocalAdapter({ workspacePath, area: AREA_SLUG });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function importDoc(
  title: string,
  extra: Partial<{ type: string; status: 'draft' | 'published'; context: string }> = {},
): Promise<Dict> {
  const response = (await adapter.importDocument({
    title,
    type: extra.type ?? 'guide',
    content: BODY,
    context: extra.context,
    status: extra.status,
  })) as Envelope<Dict>;
  return response.data;
}

async function expectApiError(
  run: () => Promise<unknown>,
  code: string,
): Promise<OrbitMapAPIError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OrbitMapAPIError);
  expect((caught as OrbitMapAPIError).code).toBe(code);
  return caught as OrbitMapAPIError;
}

/** Plant a frontmatter key no CLI version knows about — it must survive every write. */
async function plantUnknownKey(slug: string): Promise<void> {
  const file = await store.readDocument(slug);
  file.frontmatter.reviewed_by = 'someone';
  await store.writeDocument(file.frontmatter, file.body);
}

// ── Import ──────────────────────────────────────────────────────────────────

describe('doc-import status', () => {
  it('lands as published when no status is given', async () => {
    const data = await importDoc('Guide');
    expect(data.status).toBe('published');
    expect(data.imported).toBe(true);

    const file = await store.readDocument('guide');
    expect(file.frontmatter.status).toBe('published');
    expect(file.frontmatter.version).toBe(1);
  });

  it('honours --status draft', async () => {
    const data = await importDoc('Draft Guide', { status: 'draft' });
    expect(data.status).toBe('draft');

    const file = await store.readDocument('draft-guide');
    expect(file.frontmatter.status).toBe('draft');
  });

  it('refuses archived at creation with a 422', async () => {
    const error = await expectApiError(
      () =>
        adapter.importDocument({
          title: 'Dead',
          type: 'guide',
          content: BODY,
          status: 'archived' as never,
        }),
      'VALIDATION_ERROR',
    );
    expect(error.status).toBe(422);
    expect(error.message).toContain('draft, published');
  });
});

// ── List ────────────────────────────────────────────────────────────────────

describe('docs list status scope', () => {
  beforeEach(async () => {
    await importDoc('Live');
    await importDoc('Sketch', { status: 'draft' });
    await importDoc('Old');
    await adapter.setDocumentStatus('old', 'archived');
  });

  it('shows published only by default and reports what it hid', async () => {
    const response = (await adapter.getDocuments()) as Envelope<Dict[]>;
    expect(response.data.map((row) => row.slug)).toEqual(['live']);
    expect(response.meta).toMatchObject({
      count: 1,
      total: 1,
      applied_filters: { status: 'published', hidden_by_status: 2 },
    });
  });

  it('narrows to the requested statuses, comma-separated', async () => {
    const drafts = (await adapter.getDocuments({ status: 'draft' })) as Envelope<Dict[]>;
    expect(drafts.data.map((row) => row.slug)).toEqual(['sketch']);
    expect(drafts.meta).toMatchObject({
      applied_filters: { status: 'draft', hidden_by_status: 2 },
    });

    const both = (await adapter.getDocuments({
      status: 'draft,archived',
    })) as Envelope<Dict[]>;
    expect(both.data.map((row) => row.slug).sort()).toEqual(['old', 'sketch']);
    expect(both.meta).toMatchObject({
      applied_filters: { status: 'draft,archived', hidden_by_status: 1 },
    });
  });

  it('`all` hides nothing', async () => {
    const all = (await adapter.getDocuments({ status: 'all' })) as Envelope<Dict[]>;
    expect(all.data).toHaveLength(3);
    expect(all.meta).toMatchObject({
      applied_filters: { status: 'all', hidden_by_status: 0 },
    });
  });

  it('counts status hides after the type and search filters, not before', async () => {
    // `old` is archived AND matches the search; `live` matches nothing → only `old` is
    // counted as hidden by status.
    const response = (await adapter.getDocuments({ search: 'old' })) as Envelope<Dict[]>;
    expect(response.data).toEqual([]);
    expect(response.meta).toMatchObject({
      applied_filters: { status: 'published', hidden_by_status: 1 },
    });
  });
});

// ── doc-status ──────────────────────────────────────────────────────────────

describe('doc-status', () => {
  it('flips the frontmatter status there and back, version and slug untouched', async () => {
    const created = await importDoc('Guide');
    await plantUnknownKey('guide');
    const before = await store.readDocument('guide');

    const archived = (await adapter.setDocumentStatus('guide', 'archived', {
      changelog: 'Superseded by the new guide',
    })) as Envelope<Dict>;

    expect(Object.keys(archived.data).sort()).toEqual(
      ['document_id', 'slug', 'status', 'updated', 'version'].sort(),
    );
    expect(archived.data).toEqual({
      document_id: created.document_id,
      slug: 'guide',
      status: 'archived',
      version: 1,
      updated: true,
    });

    const onDisk = await store.readDocument('guide');
    expect(onDisk.frontmatter).toMatchObject({
      id: created.document_id,
      slug: 'guide',
      status: 'archived',
      version: 1,
      reviewed_by: 'someone',
      created_at: before.frontmatter.created_at,
    });
    expect(onDisk.body).toBe(before.body);
    // The changelog is accepted for parity and never written — the file is the trail.
    const raw = await readFile(store.documentPath('guide'), 'utf8');
    expect(raw).not.toContain('Superseded by the new guide');

    const shown = (await adapter.getDocument('guide')) as Envelope<Dict>;
    expect(shown.data.status).toBe('archived');
    expect(shown.data.version).toBe(1);

    const back = (await adapter.setDocumentStatus('guide', 'published')) as Envelope<Dict>;
    expect(back.data).toMatchObject({ status: 'published', version: 1, updated: true });
    expect((await store.readDocument('guide')).frontmatter.status).toBe('published');
  });

  it('resolves the document by id as well as by slug', async () => {
    const created = await importDoc('Guide');
    const response = (await adapter.setDocumentStatus(
      created.document_id as string,
      'draft',
    )) as Envelope<Dict>;
    expect(response.data).toMatchObject({ slug: 'guide', status: 'draft' });
  });

  it('honours base_version with the cloud VERSION_CONFLICT wording', async () => {
    await importDoc('Guide');
    await adapter.updateDocument('guide', '## New\n\nBody.'); // version 2

    const conflict = await expectApiError(
      () => adapter.setDocumentStatus('guide', 'archived', { base_version: 1 }),
      'VERSION_CONFLICT',
    );
    expect(conflict.status).toBe(409);
    expect(conflict.message).toBe(
      'Document has been modified. Expected version 1, current is 2.',
    );
    expect((await store.readDocument('guide')).frontmatter.status).toBe('published');

    const ok = (await adapter.setDocumentStatus('guide', 'archived', {
      base_version: 2,
    })) as Envelope<Dict>;
    expect(ok.data).toMatchObject({ status: 'archived', version: 2 });
  });

  it('rejects an unknown status and an unknown document', async () => {
    await importDoc('Guide');
    await expectApiError(
      () => adapter.setDocumentStatus('guide', 'deleted' as never),
      'VALIDATION_ERROR',
    );
    await expectApiError(() => adapter.setDocumentStatus('missing', 'draft'), 'NOT_FOUND');
  });
});

// ── doc-meta ────────────────────────────────────────────────────────────────

describe('doc-meta', () => {
  it('rewrites title, type and context; slug, version and unknown keys stay', async () => {
    const created = await importDoc('Guide', { context: 'Old hint.' });
    await adapter.updateDocument('guide', '## New\n\nBody.'); // version 2
    await plantUnknownKey('guide');
    const before = await store.readDocument('guide');

    const response = (await adapter.updateDocumentMetadata('guide', {
      title: 'Renamed Guide',
      type: 'decision',
      context: 'New hint.',
      changelog: 'Relabelled',
    })) as Envelope<Dict>;

    expect(response.data).toEqual({
      document_id: created.document_id,
      title: 'Renamed Guide',
      type: 'decision',
      context: 'New hint.',
      slug: 'guide',
      version: 2,
      updated: true,
    });

    const onDisk = await store.readDocument('guide');
    expect(onDisk.frontmatter).toMatchObject({
      id: created.document_id,
      title: 'Renamed Guide',
      type: 'decision',
      context: 'New hint.',
      slug: 'guide',
      version: 2,
      status: 'published',
      reviewed_by: 'someone',
      created_at: before.frontmatter.created_at,
    });
    expect(onDisk.body).toBe(before.body);
    expect(await store.findDocumentBySlug('renamed-guide')).toBeUndefined();
    const raw = await readFile(store.documentPath('guide'), 'utf8');
    expect(raw).not.toContain('Relabelled');
  });

  it('honours base_version and is allowed on an archived document', async () => {
    await importDoc('Guide');
    await adapter.setDocumentStatus('guide', 'archived');

    await expectApiError(
      () => adapter.updateDocumentMetadata('guide', { title: 'X', base_version: 7 }),
      'VERSION_CONFLICT',
    );

    const ok = (await adapter.updateDocumentMetadata('guide', {
      title: 'Archived Guide',
      base_version: 1,
    })) as Envelope<Dict>;
    expect(ok.data).toMatchObject({ title: 'Archived Guide', version: 1, updated: true });
    expect((await store.readDocument('guide')).frontmatter.status).toBe('archived');
  });
});

// ── Archived refuses content writes ─────────────────────────────────────────

describe('archived document', () => {
  it('refuses a content write with the cloud DOCUMENT_ARCHIVED 409, then accepts it after the flip back', async () => {
    await importDoc('Guide');
    await adapter.setDocumentStatus('guide', 'archived');

    const refused = await expectApiError(
      () => adapter.updateDocument('guide', '## Edited\n\nNope.'),
      'DOCUMENT_ARCHIVED',
    );
    expect(refused.status).toBe(409);
    expect(refused.message).toBe(
      'Document is archived — change its status back with PATCH /documents/{ref}/status before editing.',
    );

    const untouched = await store.readDocument('guide');
    expect(untouched.body).toBe(BODY);
    expect(untouched.frontmatter.version).toBe(1);

    await adapter.setDocumentStatus('guide', 'published');
    const updated = (await adapter.updateDocument(
      'guide',
      '## Edited\n\nYes.',
    )) as Envelope<Dict>;
    expect(updated.data).toMatchObject({ version: 2, updated: true });
  });

  it('keeps drafts and archived documents out of the agent context', async () => {
    // The provider's context takes only
    // `status = 'published'`, and so does the local one.
    await importDoc('Published Guide');
    await importDoc('Draft Guide', { status: 'draft' });
    await importDoc('Archived Guide');
    await adapter.setDocumentStatus('archived-guide', 'archived');

    const response = (await adapter.getContext()) as Envelope<Dict>;
    const slugs = (response.data.documents as Dict[]).map((doc) => doc.slug);
    expect(slugs).toEqual(['published-guide']);

    await adapter.setDocumentStatus('archived-guide', 'published');
    const restored = (await adapter.getContext()) as Envelope<Dict>;
    expect((restored.data.documents as Dict[]).map((doc) => doc.slug).sort()).toEqual([
      'archived-guide',
      'published-guide',
    ]);
  });
});
