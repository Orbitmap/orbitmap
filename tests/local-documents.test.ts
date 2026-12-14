import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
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

/**
 * Fixture document: `##` sections, one of them carrying nested `###` sub-headings and
 * one of them the last section in the file.
 */
const DOC_BODY = [
  '# Architecture Guide',
  '',
  'Intro paragraph, before any section.',
  '',
  '## Overview',
  '',
  'The overview body.',
  '',
  '## Auth',
  '',
  'Auth intro.',
  '',
  '### Tokens',
  '',
  'Token details.',
  '',
  '### Sessions',
  '',
  'Session details.',
  '',
  '## Deployment',
  '',
  'The last section of the file.',
].join('\n');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-docs-'));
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

// ── Helpers ─────────────────────────────────────────────────────────────────

interface Envelope<T> {
  data: T;
  meta?: Record<string, unknown>;
}

type Dict = Record<string, unknown>;

async function importDoc(
  title: string,
  extra: Partial<{
    type: string;
    content: string;
    context: string;
    source_path: string;
  }> = {},
): Promise<Dict> {
  const response = (await adapter.importDocument({
    title,
    type: extra.type ?? 'architecture',
    content: extra.content ?? DOC_BODY,
    context: extra.context,
    source_path: extra.source_path,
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

// ── Import ──────────────────────────────────────────────────────────────────

describe('doc-import', () => {
  it('writes the documented file format with a title-derived slug', async () => {
    const data = await importDoc('Architecture Guide', {
      context: 'System architecture guide for contributors.',
      source_path: 'docs/architecture.md',
    });

    // `version` is the document's change marker; `status` the status it was actually created
    // with.
    expect(Object.keys(data).sort()).toEqual(
      ['document_id', 'imported', 'slug', 'status', 'version'].sort(),
    );
    expect(data.version).toBe(1);
    expect(data.status).toBe('published');
    expect(data.slug).toBe('architecture-guide');
    expect(data.imported).toBe(true);
    expect(data.document_id).toEqual(expect.any(String));

    const file = await store.readDocument('architecture-guide');
    expect(file.frontmatter).toMatchObject({
      id: data.document_id,
      title: 'Architecture Guide',
      slug: 'architecture-guide',
      type: 'architecture',
      version: 1,
      status: 'published',
      context: 'System architecture guide for contributors.',
      source_path: 'docs/architecture.md',
      created_by: 'agent:local-agent',
    });
    expect(file.frontmatter.created_at).toEqual(expect.any(String));
    expect(file.frontmatter.updated_at).toEqual(expect.any(String));
    expect(file.body).toBe(DOC_BODY);

    const raw = await readFile(store.documentPath('architecture-guide'), 'utf8');
    expect(raw.startsWith('---\n')).toBe(true);
  });

  it('rejects a duplicate slug and an invalid type', async () => {
    await importDoc('Architecture Guide');

    const duplicate = await expectApiError(
      () => importDoc('Architecture Guide'),
      'VALIDATION_ERROR',
    );
    expect(duplicate.message).toContain('architecture-guide');

    await expectApiError(
      () => importDoc('Other Doc', { type: 'not-a-type' }),
      'VALIDATION_ERROR',
    );
  });
});

// ── List ────────────────────────────────────────────────────────────────────

describe('docs list', () => {
  it('returns the contract row shape with a computed sections_count', async () => {
    await importDoc('Architecture Guide', { context: 'How the system fits together.' });
    await importDoc('API Reference', {
      type: 'api',
      content: '## Endpoints\n\nOne section only.',
    });

    const response = (await adapter.getDocuments()) as Envelope<Dict[]>;
    // The 9.0.0 list envelope. Documents are workspace-scoped locally, so the area
    // dimension is reported as INAPPLICABLE (`areas: null`, `per_area: []`) rather than
    // faked. Status narrows like cloud: `published` by default, nothing hidden
    // here because both imports landed as published.
    expect(response.meta).toMatchObject({
      count: 2,
      total: 2,
      next_cursor: null,
      per_area: [],
      scope: 'workspace',
      applied_filters: {
        areas: null,
        status: 'published',
        hidden_by_status: 0,
        limit: 30,
      },
    });

    const row = response.data.find((doc) => doc.slug === 'architecture-guide')!;
    expect(Object.keys(row).sort()).toEqual(
      [
        '_shared',
        '_workspace',
        'area',
        'area_id',
        'context',
        'id',
        'sections_count',
        'slug',
        'status',
        'title',
        'type',
        'updated_at',
        'version',
      ].sort(),
    );
    expect(row.area).toBeNull();
    expect(row.area_id).toBeNull();
    expect(row).toMatchObject({
      title: 'Architecture Guide',
      type: 'architecture',
      version: 1,
      status: 'published',
      _shared: false,
      context: 'How the system fits together.',
    });
    // `##` headings only — `#` and `###` do not count.
    expect(row.sections_count).toBe(3);

    const api = response.data.find((doc) => doc.slug === 'api-reference')!;
    expect(api.sections_count).toBe(1);
  });

  it('filters by type and by search term', async () => {
    await importDoc('Architecture Guide');
    await importDoc('API Reference', { type: 'api', content: '## Endpoints\n\nREST.' });

    const byType = (await adapter.getDocuments({ type: 'api' })) as Envelope<Dict[]>;
    expect(byType.meta?.count).toBe(1);
    expect(byType.data[0]!.slug).toBe('api-reference');

    const byTitle = (await adapter.getDocuments({
      search: 'architecture',
    })) as Envelope<Dict[]>;
    expect(byTitle.meta?.count).toBe(1);
    expect(byTitle.data[0]!.slug).toBe('architecture-guide');

    const byBody = (await adapter.getDocuments({ search: 'REST' })) as Envelope<Dict[]>;
    expect(byBody.meta?.count).toBe(1);
    expect(byBody.data[0]!.slug).toBe('api-reference');

    const none = (await adapter.getDocuments({ search: 'nothing here' })) as Envelope<
      Dict[]
    >;
    expect(none.data).toEqual([]);
    expect(none.meta?.count).toBe(0);
  });
});

// ── Show ────────────────────────────────────────────────────────────────────

describe('doc show', () => {
  it('computes the table of contents on read', async () => {
    await importDoc('Architecture Guide', { context: 'Read me first.' });

    const response = (await adapter.getDocument('architecture-guide')) as Envelope<Dict>;
    const data = response.data;

    expect(Object.keys(data).sort()).toEqual(
      [
        '_shared',
        'areas',
        'context',
        'created_at',
        'id',
        'slug',
        'source_path',
        'status',
        'table_of_contents',
        'title',
        'type',
        'updated_at',
        'version',
        'workspace_id',
      ].sort(),
    );
    expect(data.workspace_id).toBe((await store.readWorkspace()).workspace_id);
    expect(data.areas).toEqual([]);
    expect(data._shared).toBe(false);
    expect(data.source_path).toBeNull();
    expect(data.table_of_contents).toEqual([
      { heading: '## Overview', level: 2 },
      { heading: '## Auth', level: 2 },
      { heading: '## Deployment', level: 2 },
    ]);

    // The TOC is never persisted.
    const file = await store.readDocument('architecture-guide');
    expect(file.frontmatter.table_of_contents).toBeUndefined();
  });

  it('resolves a document by slug and by uuid', async () => {
    const created = await importDoc('Architecture Guide');

    const byId = (await adapter.getDocument(created.document_id as string)) as Envelope<
      Dict
    >;
    expect(byId.data.slug).toBe('architecture-guide');

    await expectApiError(() => adapter.getDocument('does-not-exist'), 'NOT_FOUND');
  });

  it('extracts a single section including nested sub-headings', async () => {
    await importDoc('Architecture Guide');

    const response = (await adapter.getDocument('architecture-guide', undefined, {
      section: '## Auth',
    })) as Envelope<Dict>;

    expect(response.data.content).toBe(
      [
        '## Auth',
        '',
        'Auth intro.',
        '',
        '### Tokens',
        '',
        'Token details.',
        '',
        '### Sessions',
        '',
        'Session details.',
      ].join('\n'),
    );
    // The detail fields still come along for the header line the command prints.
    expect(response.data.title).toBe('Architecture Guide');
    expect(response.data.version).toBe(1);
  });

  it('extracts the last section of the file and a section without children', async () => {
    await importDoc('Architecture Guide');

    const last = (await adapter.getDocument('architecture-guide', undefined, {
      section: '## Deployment',
    })) as Envelope<Dict>;
    expect(last.data.content).toBe(
      ['## Deployment', '', 'The last section of the file.'].join('\n'),
    );

    const middle = (await adapter.getDocument('architecture-guide', undefined, {
      section: 'Overview',
    })) as Envelope<Dict>;
    expect(middle.data.content).toBe(['## Overview', '', 'The overview body.'].join('\n'));

    const nested = (await adapter.getDocument('architecture-guide', undefined, {
      section: '### Tokens',
    })) as Envelope<Dict>;
    expect(nested.data.content).toBe(['### Tokens', '', 'Token details.'].join('\n'));
  });

  it('reports an unknown section with the available headings', async () => {
    await importDoc('Architecture Guide');

    const error = await expectApiError(
      () =>
        adapter.getDocument('architecture-guide', undefined, { section: '## Nope' }),
      'NOT_FOUND',
    );
    expect(error.details).toMatchObject({
      available_sections: ['## Overview', '## Auth', '## Deployment'],
    });
  });

  it('returns the full body and the local file path in file mode', async () => {
    await importDoc('Architecture Guide');

    const response = (await adapter.getDocument('architecture-guide', 'file', {
      full: true,
    })) as Envelope<Dict>;

    expect(response.data.content).toBe(DOC_BODY);
    expect(response.data.file_path).toBe(store.documentPath('architecture-guide'));
    // No network: local mode never hands the doc cache a URL to fetch.
    expect(response.data.download_url).toBeUndefined();

    const inline = (await adapter.getDocument(
      'architecture-guide',
      'inline',
    )) as Envelope<Dict>;
    expect(inline.data.content).toBe(DOC_BODY);
  });
});

// ── Update ──────────────────────────────────────────────────────────────────

describe('doc-update', () => {
  it('replaces the body, bumps the version and preserves unknown frontmatter keys', async () => {
    const created = await importDoc('Architecture Guide', { context: 'Keep me.' });

    // A key a newer CLI (or a human) might have written into the file.
    const file = await store.readDocument('architecture-guide');
    file.frontmatter.reviewed_by = 'someone';
    await store.writeDocument(file.frontmatter, file.body);

    const response = (await adapter.updateDocument(
      'architecture-guide',
      '## New\n\nRewritten body.',
      'Rewrote everything',
    )) as Envelope<Dict>;

    expect(Object.keys(response.data).sort()).toEqual(
      ['document_id', 'updated', 'version'].sort(),
    );
    expect(response.data).toMatchObject({
      document_id: created.document_id,
      version: 2,
      updated: true,
    });

    const updated = await store.readDocument('architecture-guide');
    expect(updated.body).toBe('## New\n\nRewritten body.');
    expect(updated.frontmatter).toMatchObject({
      id: created.document_id,
      title: 'Architecture Guide',
      slug: 'architecture-guide',
      type: 'architecture',
      status: 'published',
      context: 'Keep me.',
      version: 2,
      reviewed_by: 'someone',
    });
    expect(updated.frontmatter.created_at).toBe(file.frontmatter.created_at);

    const shown = (await adapter.getDocument('architecture-guide')) as Envelope<Dict>;
    expect(shown.data.version).toBe(2);
    expect(shown.data.table_of_contents).toEqual([{ heading: '## New', level: 2 }]);

    const again = (await adapter.updateDocument(
      'architecture-guide',
      '## New\n\nAgain.',
    )) as Envelope<Dict>;
    expect(again.data.version).toBe(3);
  });

  it('reports an unknown document', async () => {
    await expectApiError(
      () => adapter.updateDocument('missing-doc', 'content'),
      'NOT_FOUND',
    );
  });

  it('rewrites the file a document was found in, even when its name differs from the slug', async () => {
    const docsDir = join(workspacePath, 'docs');
    await mkdir(docsDir, { recursive: true });
    await writeFile(
      join(docsDir, 'renamed.md'),
      '---\nid: 11111111-1111-4111-8111-111111111111\nslug: original\ntitle: Renamed\ntype: guide\nstatus: published\nversion: 1\n---\n\nold body\n',
      'utf8',
    );

    await adapter.updateDocument('11111111-1111-4111-8111-111111111111', 'new body');

    expect(await readFile(join(docsDir, 'renamed.md'), 'utf8')).toContain('new body');
    expect((await readdir(docsDir)).filter((name) => name.endsWith('.md'))).toEqual(['renamed.md']);
  });

  it('rewrites a hand-written document without an id in its own file too', async () => {
    const docsDir = join(workspacePath, 'docs');
    await mkdir(docsDir, { recursive: true });
    await writeFile(
      join(docsDir, 'renamed.md'),
      '---\nslug: original\ntitle: Renamed\ntype: guide\nstatus: published\nversion: 1\n---\n\nold body\n',
      'utf8',
    );

    await adapter.updateDocument('renamed', 'new body');

    expect(await readFile(join(docsDir, 'renamed.md'), 'utf8')).toContain('new body');
    expect((await readdir(docsDir)).filter((name) => name.endsWith('.md'))).toEqual(['renamed.md']);
  });

  it('a new document never replaces a file that holds a document with another slug', async () => {
    const docsDir = join(workspacePath, 'docs');
    await mkdir(docsDir, { recursive: true });
    const taken = join(docsDir, 'architecture-guide.md');
    const other =
      '---\nid: 33333333-3333-4333-8333-333333333333\nslug: something-else\ntitle: Other\ntype: guide\nstatus: published\nversion: 1\n---\n\nkept body\n';
    await writeFile(taken, other, 'utf8');

    await expectApiError(() => importDoc('Architecture Guide'), 'LOCAL_STORE_ERROR');

    expect(await readFile(taken, 'utf8')).toBe(other);
  });

  // Security: a link committed into docs/ could point at any file on the machine.
  it('does not read a symbolic link in docs/ as a document', async () => {
    const docsDir = join(workspacePath, 'docs');
    await mkdir(docsDir, { recursive: true });
    const secret = join(dir, 'secret.md');
    await writeFile(secret, '---\nslug: leak\ntitle: Leak\n---\n\ntop secret\n', 'utf8');
    await symlink(secret, join(docsDir, 'leak.md'));

    await expectApiError(() => adapter.getDocument('leak'), 'NOT_FOUND');
  });

  // Security: files workspaces arrive through git clones, so a planted frontmatter slug must
  // never steer a write outside docs/.
  it('refuses a document whose stored slug is not a plain file name, and never writes outside docs/', async () => {
    const docsDir = join(workspacePath, 'docs');
    await mkdir(docsDir, { recursive: true });
    await writeFile(
      join(docsDir, 'runbook.md'),
      '---\nid: 22222222-2222-4222-8222-222222222222\nslug: ../../victim\ntitle: Runbook\ntype: guide\nstatus: published\nversion: 1\n---\n\nbody\n',
      'utf8',
    );
    const victim = join(dir, 'victim.md');

    await expectApiError(() => adapter.setDocumentStatus('runbook', 'draft'), 'LOCAL_STORE_ERROR');
    await expectApiError(
      () => adapter.updateDocument('22222222-2222-4222-8222-222222222222', 'x'),
      'NOT_FOUND',
    );
    await expect(readFile(victim, 'utf8')).rejects.toThrow();

    await importDoc('Guide');
    const listed = (await adapter.getDocuments()) as Envelope<Dict[]>;
    expect(listed.data.map((row) => row.slug)).toEqual(['guide']);
  });
});

// ── Unsupported surfaces ────────────────────────────────────────────────────

describe('unsupported document surfaces', () => {
  // doc-patch is supported in local mode: see tests/local-doc-patch.test.ts.
  it('rejects sharing and visibility with NOT_SUPPORTED_IN_LOCAL_MODE', async () => {
    await importDoc('Architecture Guide');

    const share = await expectApiError(
      () => adapter.shareDocument('architecture-guide', 'area'),
      'NOT_SUPPORTED_IN_LOCAL_MODE',
    );
    expect(share.status).toBe(400);
    expect(share.message).toContain('files mode');

    await expectApiError(
      () => adapter.unshareDocument('architecture-guide', 'area'),
      'NOT_SUPPORTED_IN_LOCAL_MODE',
    );
    await expectApiError(
      () => adapter.setDocumentVisibility('architecture-guide', 'workspace'),
      'NOT_SUPPORTED_IN_LOCAL_MODE',
    );
  });
});
