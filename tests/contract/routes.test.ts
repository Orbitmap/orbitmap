/**
 * Route contract for issues, ideas and documents: the REQUEST half of the consumer contract.
 *
 * The field-shape contract in `field-contracts.test.ts` cannot catch a route the provider
 * never served: a phantom route never returns a body to check. Such routes (`/issues/by-number/
 * {n}`, `.../resolve`, `/ideas/by-number/{n}`) would break `issue show`, `issue resolve`,
 * `idea show`, `idea status` and `get IS-`/`get ID-` for their most common reference form.
 * So this file pins what the CLI sends. Two independent guards:
 *
 * 1. **Adapter level** — a real `CloudAdapter` over a spied `fetch`: every issue/idea/document
 *    method is called and its exact method + path is compared against `REAL_ROUTES`, the
 *    closed list of routes the provider actually serves. Adding a method that invents a route
 *    fails here.
 * 2. **Command level** — the real command functions, driven with all three reference forms
 *    (uuid, `IS-xxxxxx`, bare code). All three must land on the SAME `{id_or_number}` route:
 *    display-number resolution is the server's job,
 *    so the CLI must never translate a number to a uuid client-side.
 *
 * Plus a cross-check against the vendored golden manifest: every route the CLI emits whose
 * shape the goldens cover must appear there verbatim, and the phantom segments must appear
 * nowhere in the adapter source. The document routes are closed in both directions: the
 * provider ships a golden for every one of them (schema 10.10.0).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../../src/adapters/factory.js';
import { CloudAdapter } from '../../src/adapters/cloud.js';
import { loadManifest } from './fixtures.js';
import { getCommand } from '../../src/commands/get.js';
import {
  ideaShowCommand,
  ideaStatusCommand,
  ideaUpdateCommand,
} from '../../src/commands/ideas.js';
import {
  issueShowCommand,
  issueResolveCommand,
  issueStatusCommand,
} from '../../src/commands/issues.js';
import { createCommand } from '../../src/commands/create.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';

const UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';
const CODE = 'fff777';

/**
 * The closed set of issue/idea routes the Agent API serves, as path TEMPLATES.
 * Source: the hosted API's route table, mirrored by the golden manifest. Anything the CLI emits must match one of these.
 *
 * Deliberately ABSENT — do not re-add:
 *   `/issues/by-number/{n}`, `/issues/by-number/{n}/resolve`, `/issues/by-number/{n}/status`,
 *   `/ideas/by-number/{n}`, `/ideas/by-number/{n}/status`, `/issues/{id}/resolve`.
 */
const ISSUE_IDEA_ROUTES: readonly string[] = [
  'POST /issues',
  'GET /issues',
  'GET /issues/{id_or_number}',
  'PATCH /issues/{id_or_number}/status',
  // API 10.12.0: content edit + work log, mirroring the task routes.
  'PATCH /issues/{id_or_number}/content',
  'POST /issues/{id_or_number}/logs',
  'POST /ideas',
  'GET /ideas',
  'GET /ideas/{id_or_number}',
  'PATCH /ideas/{id_or_number}/status',
  // API 10.14.0: an idea can be corrected after it was filed — title, text and
  // priority. Status keeps its own route above; this one does not accept it.
  'PATCH /ideas/{id_or_number}/content',
];

/**
 * The closed set of DOCUMENT routes (schema 10.10.0), same sources.
 *
 * Note the two spellings of the document slot: the document's own routes take
 * `{id_or_slug}` (a uuid OR a slug resolves), while everything under `/share` is
 * `{document_id}`. That is the provider's naming, mirrored here verbatim so a route that
 * silently moved between the two families shows up as a diff.
 */
const DOCUMENT_ROUTES: readonly string[] = [
  'POST /documents',
  'GET /documents',
  'GET /documents/{id_or_slug}',
  'PUT /documents/{id_or_slug}',
  'PATCH /documents/{id_or_slug}',
  'POST /documents/upload-url',
  'POST /documents/confirm-upload',
  'POST /documents/{id_or_slug}/upload-url',
  'POST /documents/{id_or_slug}/confirm-upload',
  'POST /documents/{document_id}/share',
  'DELETE /documents/{document_id}/share/{area_id}',
  'PUT /documents/{document_id}/share/{area_id}/visibility',
  // API 10.14.0: title/type/context as COLUMNS. Deliberately its own route and
  // not a wider `PUT /documents/{id_or_slug}` — that verb writes the body to storage and
  // bumps `version`, which must keep meaning "the content changed".
  'PATCH /documents/{id_or_slug}/metadata',
  // API 10.15.0: lifecycle. Status is a column write like metadata, on its own
  // route so `PUT /documents/{id_or_slug}` keeps meaning "the content changed". Absent on
  // purpose: no `/archive` or `/publish` verb routes — the target status is the body.
  'PATCH /documents/{id_or_slug}/status',
];

const REAL_ROUTES: ReadonlySet<string> = new Set([...ISSUE_IDEA_ROUTES, ...DOCUMENT_ROUTES]);

let fetchSpy: ReturnType<typeof vi.spyOn>;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface Recorded {
  method: string;
  path: string;
}

function recorded(): Recorded[] {
  return fetchSpy.mock.calls.map((call) => {
    const url = String(call[0]);
    const init = call[1] as { method?: string } | undefined;
    return {
      method: init?.method ?? 'GET',
      path: url.startsWith(API_URL) ? url.slice(API_URL.length) : url,
    };
  });
}

/** Collapse a concrete reference (uuid, `IS-fff777`, `fff777`) back to `{id_or_number}`. */
function templatise(path: string): string {
  return path
    .replace(/\?.*$/, '')
    .split('/')
    .map((segment) =>
      segment === UUID || segment === CODE || segment === `IS-${CODE}` || segment === `ID-${CODE}`
        ? '{id_or_number}'
        : segment,
    )
    .join('/');
}

function route(call: Recorded): string {
  return `${call.method} ${templatise(call.path)}`;
}

/** A document reference the CLI accepts in the same slot a uuid goes in. */
const DOC_SLUG = 'contract-golden-document';
/** The area a share/unshare/visibility call targets — a different uuid from {@link UUID}. */
const AREA_UUID = '019cc8a1-621b-71fa-ad96-75eb06a7bb01';

/**
 * Collapse a concrete document path back to its provider template.
 *
 * The decision is made from the CONCRETE path alone — never from the route the case
 * expects — so a call that lands in the wrong family still fails: the document slot reads
 * `{document_id}` when it sits before a `/share` segment and `{id_or_slug}` otherwise,
 * which is exactly how the provider names the two families.
 */
function templatiseDocument(path: string): string {
  const parts = path.replace(/\?.*$/, '').split('/');
  const shareIdx = parts.indexOf('share');
  return parts
    .map((segment, i) => {
      if (segment === AREA_UUID) return '{area_id}';
      if (segment !== UUID && segment !== DOC_SLUG) return segment;
      return shareIdx !== -1 && i < shareIdx ? '{document_id}' : '{id_or_slug}';
    })
    .join('/');
}

function docRoute(call: Recorded): string {
  return `${call.method} ${templatiseDocument(call.path)}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchSpy = vi.spyOn(globalThis, 'fetch');
  fetchSpy.mockImplementation((async () =>
    jsonResponse({
      data: {
        id: UUID,
        task_id: UUID,
        area_id: 'area-1',
        issue_number: CODE,
        idea_number: CODE,
        task_number: CODE,
        display_number: `IS-${CODE}`,
        title: 'T',
        description: 'd',
        content: 'c',
        severity: 'high',
        priority: 'medium',
        status: 'open',
        related_task_id: null,
        resolved_by_task_id: null,
        resolution: null,
        created_by: null,
        metadata: null,
        created_at: '2026-01-01T00:00:00+00:00',
        updated_at: '2026-01-01T00:00:00+00:00',
      },
      meta: { count: 1 },
    })) as never);
  vi.mocked(createAdapter).mockImplementation(
    async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

// ── 1. Adapter level ────────────────────────────────────────────────────────

describe('CloudAdapter emits only routes the API serves', () => {
  const CALLS: Array<[string, (c: CloudAdapter) => Promise<unknown>, string]> = [
    ['registerIssue', (c) => c.registerIssue({ title: 'T', description: 'd' }), 'POST /issues'],
    ['listIssues', (c) => c.listIssues(), 'GET /issues'],
    ['getIssue', (c) => c.getIssue(UUID), 'GET /issues/{id_or_number}'],
    [
      'updateIssueStatus',
      (c) => c.updateIssueStatus(UUID, { status: 'resolved' }),
      'PATCH /issues/{id_or_number}/status',
    ],
    ['createIdea', (c) => c.createIdea({ content: 'c' }), 'POST /ideas'],
    ['listIdeas', (c) => c.listIdeas(), 'GET /ideas'],
    ['getIdea', (c) => c.getIdea(UUID), 'GET /ideas/{id_or_number}'],
    [
      'updateIdeaStatus',
      (c) => c.updateIdeaStatus(UUID, { status: 'accepted' }),
      'PATCH /ideas/{id_or_number}/status',
    ],
    [
      'editIdeaContent',
      (c) => c.editIdeaContent(UUID, { title: 'T' }),
      'PATCH /ideas/{id_or_number}/content',
    ],
  ];

  it.each(CALLS)('%s → %s', async (_name, call, expected) => {
    const adapter = new CloudAdapter('test-key', 'test-area', API_URL);
    await call(adapter);

    const calls = recorded();
    expect(calls).toHaveLength(1);
    expect(route(calls[0]!)).toBe(expected);
    expect(REAL_ROUTES.has(route(calls[0]!))).toBe(true);
  });

  it('never spells a phantom segment in the adapter source', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, '..', '..', 'src', 'adapters', 'cloud.ts'), 'utf8');
    // Strip comments — the ban is on built URLs, the doc blocks name the routes on purpose.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    expect(code).not.toContain('/issues/by-number/');
    expect(code).not.toContain('/ideas/by-number/');
    expect(code).not.toMatch(/\/issues\/\$\{[^}]+\}\/resolve/);
  });
});

describe('CloudAdapter emits only document routes the API serves', () => {
  // Every document method, including the ones that had no golden before 10.10.0. The
  // reference forms are mixed on purpose: a slug where the provider says `{id_or_slug}`,
  // a uuid where it says `{document_id}` — if a method started translating one into the
  // other client-side, the emitted path would stop matching its template.
  const DOC_CALLS: Array<[string, (c: CloudAdapter) => Promise<unknown>, string]> = [
    ['getDocuments', (c) => c.getDocuments(), 'GET /documents'],
    ['getDocument', (c) => c.getDocument(DOC_SLUG), 'GET /documents/{id_or_slug}'],
    [
      'importDocument',
      (c) => c.importDocument({ title: 'T', type: 'spec', content: 'c' }),
      'POST /documents',
    ],
    ['updateDocument', (c) => c.updateDocument(DOC_SLUG, 'c'), 'PUT /documents/{id_or_slug}'],
    ['patchDocument', (c) => c.patchDocument(DOC_SLUG, [], 1), 'PATCH /documents/{id_or_slug}'],
    [
      'requestUploadUrl',
      (c) => c.requestUploadUrl({ title: 'T', type: 'spec' }),
      'POST /documents/upload-url',
    ],
    ['confirmUpload', (c) => c.confirmUpload(UUID), 'POST /documents/confirm-upload'],
    [
      'requestUpdateUploadUrl',
      (c) => c.requestUpdateUploadUrl(DOC_SLUG),
      'POST /documents/{id_or_slug}/upload-url',
    ],
    [
      'confirmUpdateUpload',
      (c) => c.confirmUpdateUpload(DOC_SLUG, UUID),
      'POST /documents/{id_or_slug}/confirm-upload',
    ],
    [
      'shareDocument',
      (c) => c.shareDocument(UUID, AREA_UUID),
      'POST /documents/{document_id}/share',
    ],
    [
      'unshareDocument',
      (c) => c.unshareDocument(UUID, AREA_UUID),
      'DELETE /documents/{document_id}/share/{area_id}',
    ],
    [
      'unshareDocument (--confirm-workspace-scope)',
      (c) => c.unshareDocument(UUID, AREA_UUID, true),
      'DELETE /documents/{document_id}/share/{area_id}',
    ],
    [
      'setDocumentVisibility',
      (c) => c.setDocumentVisibility(UUID, AREA_UUID, []),
      'PUT /documents/{document_id}/share/{area_id}/visibility',
    ],
    [
      'updateDocumentMetadata',
      (c) => c.updateDocumentMetadata(DOC_SLUG, { title: 'T' }),
      'PATCH /documents/{id_or_slug}/metadata',
    ],
    [
      'setDocumentStatus',
      (c) => c.setDocumentStatus(DOC_SLUG, 'archived'),
      'PATCH /documents/{id_or_slug}/status',
    ],
  ];

  it.each(DOC_CALLS)('%s → %s', async (_name, call, expected) => {
    const adapter = new CloudAdapter('test-key', 'test-area', API_URL);
    await call(adapter);

    const calls = recorded();
    expect(calls).toHaveLength(1);
    expect(docRoute(calls[0]!)).toBe(expected);
    expect(REAL_ROUTES.has(docRoute(calls[0]!))).toBe(true);
  });

  it('covers every document route the provider serves — no method left unpinned', () => {
    const covered = new Set(DOC_CALLS.map(([, , expected]) => expected));
    for (const template of DOCUMENT_ROUTES) {
      expect(covered.has(template), `${template} has no adapter call pinned above`).toBe(true);
    }
  });

  // The document surface has no by-number form: a document is addressed by uuid or slug.
  it('never builds a by-number document route', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, '..', '..', 'src', 'adapters', 'cloud.ts'), 'utf8');
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    expect(code).not.toContain('/documents/by-number/');
    expect(code).not.toContain('/documents/by-slug/');
  });
});

// ── 2. Command level ────────────────────────────────────────────────────────

describe('every reference form lands on the same {id_or_number} route', () => {
  const REFS = [UUID, `IS-${CODE}`, CODE];
  const IDEA_REFS = [UUID, `ID-${CODE}`, CODE];

  const CASES: Array<[string, string[], (ref: string) => Promise<void>, string]> = [
    ['issue show', REFS, (ref) => issueShowCommand(ref, { json: true }), 'GET /issues/{id_or_number}'],
    [
      'issue resolve',
      REFS,
      (ref) => issueResolveCommand(ref, { json: true, status: 'resolved', resolution: 'Fixed' }),
      'PATCH /issues/{id_or_number}/status',
    ],
    [
      'issue status',
      REFS,
      (ref) => issueStatusCommand(ref, 'investigating', { json: true }),
      'PATCH /issues/{id_or_number}/status',
    ],
    ['idea show', IDEA_REFS, (ref) => ideaShowCommand(ref, { json: true }), 'GET /ideas/{id_or_number}'],
    [
      'idea status',
      IDEA_REFS,
      (ref) => ideaStatusCommand(ref, { json: true, status: 'accepted' }),
      'PATCH /ideas/{id_or_number}/status',
    ],
    [
      'idea update',
      IDEA_REFS,
      (ref) => ideaUpdateCommand(ref, { json: true, title: 'Sharpened' }),
      'PATCH /ideas/{id_or_number}/content',
    ],
  ];

  it.each(CASES)('%s → %s for uuid, prefixed and bare alike', async (name, refs, run, expected) => {
    for (const ref of refs) {
      vi.clearAllMocks();
      await run(ref);
      expect(process.exitCode, `${name} (${ref})`).toBeUndefined();
      const calls = recorded();
      // Exactly one round trip: no client-side number→uuid resolution hop.
      expect(calls, `${name} (${ref})`).toHaveLength(1);
      expect(route(calls[0]!), `${name} (${ref})`).toBe(expected);
      expect(REAL_ROUTES.has(route(calls[0]!))).toBe(true);
    }
  });

  it('get IS-/ID- read through the same routes', async () => {
    await getCommand(`IS-${CODE}`, { json: true });
    expect(route(recorded()[0]!)).toBe('GET /issues/{id_or_number}');

    vi.clearAllMocks();
    await getCommand(`ID-${CODE}`, { json: true });
    expect(route(recorded()[0]!)).toBe('GET /ideas/{id_or_number}');
  });

  it('get TS-/VB- read the task by number and the vibe by reference, in one request', async () => {
    await getCommand(`TS-${CODE}`, { json: true });
    expect(recorded().map(route)).toEqual(['GET /tasks/by-number/{id_or_number}']);

    vi.clearAllMocks();
    await getCommand(`VB-${CODE}`, { json: true });
    expect(recorded().map(route)).toEqual(['GET /vibes/{id_or_number}']);
  });

  it('get refuses a reference without a known prefix before any request', async () => {
    for (const ref of ['invalid', 'XX-abc123']) {
      vi.clearAllMocks();
      process.exitCode = undefined;
      await getCommand(ref, { json: true });
      expect(process.exitCode, ref).toBe(1);
      expect(recorded(), ref).toEqual([]);
      const errors = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
      expect(JSON.parse(errors).error.message, ref).toContain('Invalid prefixed ID');
    }
  });

  // The server resolves an `IS-` number in `source_issue_id` itself, so
  // `create --from-issue` makes no lookup hop first —
  // the same rule the CASES above enforce for reads.
  it('create --from-issue sends the reference to POST /tasks in one round trip', async () => {
    for (const ref of [UUID, `IS-${CODE}`, CODE]) {
      vi.clearAllMocks();
      await createCommand('New task', { json: true, fromIssue: ref });
      const routes = recorded().map(route);
      expect(routes, `--from-issue ${ref}`).toEqual(['POST /tasks']);
    }
  });
});

// ── 3. Cross-check against the vendored goldens ─────────────────────────────

describe('REAL_ROUTES agrees with the golden manifest', () => {
  /** `{method} {path}` for every golden whose route matches `family`, api prefix stripped. */
  function goldenRoutes(family: RegExp): Set<string> {
    return new Set(
      loadManifest()
        .fixtures.map((entry) => `${entry.method} ${entry.path.replace('/api/agent', '')}`)
        .filter((r) => family.test(r)),
    );
  }

  it('pins every issue/idea/document route the goldens cover', () => {
    for (const r of goldenRoutes(/ \/(issues|ideas|documents)\b/)) {
      expect(REAL_ROUTES.has(r), `${r} is served but not pinned in REAL_ROUTES`).toBe(true);
    }
  });

  // Closed in BOTH directions for documents (10.10.0): the goldens cover the whole
  // surface, so a route pinned here that the provider does not ship is as much a drift
  // signal as one it ships that is missing here.
  it('the document goldens and DOCUMENT_ROUTES describe the same fourteen routes', () => {
    expect([...goldenRoutes(/ \/documents\b/)].sort()).toEqual([...DOCUMENT_ROUTES].sort());
  });
});
