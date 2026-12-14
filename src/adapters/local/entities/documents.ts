/**
 * Local-mode documents — simple profile.
 *
 * Conventions every function follows:
 * - first parameter is the shared {@link LocalContext} (store, workspace, area slug);
 * - the remaining parameters are exactly the `WorkspaceAdapter` method parameters;
 * - the return value is the raw Agent API envelope (`{ data: … }`, plus `meta` where the
 *   fixtures have one); `../shapes.js` exposes `documentEntry` and `countSections`
 *   (the `##`-scan behind `sections_count` and the table of contents);
 * - validation goes through `../rules.js` (`assertDocumentType`, `assertDocumentStatus`,
 *   `assertUniqueDocumentSlug`), never re-implemented here.
 *
 * Presigned uploads and per-agent visibility are out of scope: the adapter answers those
 * methods with `NOT_SUPPORTED_IN_LOCAL_MODE` and never reaches this module. Sharing
 * (`shareDocument` / `unshareDocument`), `import --scope` and the area columns of the list
 * run here only when the store has the `documentAreas` capability (Postgres); on the files
 * store the adapter refuses them before getting here. Section-level
 * patching (`patchDocument`) IS here — it runs the web-app's section rules, ported to
 * `../markdown-structure.ts`.
 *
 * Lifecycle: `status` lives in the frontmatter and follows the cloud rules —
 * import lands as `published` unless the caller asked for a draft, the list narrows to
 * `published` by default, `setDocumentStatus` / `updateDocumentMetadata` are column writes
 * that leave `version` alone, and an archived document refuses content writes with
 * `DOCUMENT_ARCHIVED`. What local mode does NOT keep is a history: there is no version
 * table, so `changelog` is accepted for API parity and dropped (a Postgres store keeps it in
 * `document_versions`, with the author), and `base_version` is
 * checked against the frontmatter `version` only. The audit trail of a local document is
 * the Markdown file itself and the git history around it — nothing here pretends
 * otherwise.
 *
 * The table of contents is NEVER stored: both `sections_count` and `table_of_contents`
 * are computed by scanning the body for `##` headings every time a document is read.
 */

import { OrbitMapAPIError } from '../../../errors.js';
import { modeNameOf, newId, notSupported, requireAreaSlug, type LocalContext } from '../context.js';
import {
  assertDocumentStatus,
  assertDocumentType,
  assertUniqueDocumentSlug,
  validationError,
} from '../rules.js';
import {
  DEFAULT_STATUSES,
  appliedFilters,
  keepStatus,
  resolveAreaScope,
  resolvePaging,
  resolveStatusScope,
} from '../lists.js';
import { fenceReport, headings, sectionBounds } from '../markdown-structure.js';
import { areaRef, countSections, listEnvelope, rowAreaSlug } from '../shapes.js';
import { documentSlug, fileSafeSlug, nowIso, slugify } from '../store.js';
import type { AreaFile, DocumentRecord, DocumentStatus, DocumentFile } from '../types.js';

/**
 * A locally imported document starts at version 1 and, like on the server,
 * as `published` unless the caller passed `status: 'draft'`.
 */
const INITIAL_STATUS: DocumentStatus = 'published';
const INITIAL_VERSION = 1;

/** The statuses an import may start with — `archived` is reachable only through a flip. */
const IMPORT_STATUSES: readonly DocumentStatus[] = ['draft', 'published'];


/** Any Markdown heading of level 2 or deeper, e.g. `## Auth` / `### Tokens`. */
const HEADING_RE = /^(#{1,6})[ \t]+(.*?)[ \t]*$/;

/** One entry of the computed table of contents. */
interface TocEntry {
  heading: string;
  level: number;
}

// ── Headings ────────────────────────────────────────────────────────────────

/** Parse a line into `{ level, text }` when it is a Markdown ATX heading. */
function parseHeading(line: string): { level: number; text: string } | undefined {
  const match = HEADING_RE.exec(line);
  if (!match) return undefined;
  const text = match[2] ?? '';
  if (text.length === 0) return undefined;
  return { level: match[1]!.length, text };
}

/**
 * Table of contents: the `##` headings of the body, in document order.
 * `heading` carries the full heading line (`## Auth`) so it can be passed straight back
 * as `orbitmap doc <slug> --section "## Auth"`.
 */
export function tableOfContents(body: string): TocEntry[] {
  const entries: TocEntry[] = [];
  for (const line of body.split(/\r?\n/)) {
    const heading = parseHeading(line);
    if (!heading || heading.level !== 2) continue;
    entries.push({ heading: `## ${heading.text}`, level: heading.level });
  }
  return entries;
}

/** Normalise a section reference (`"## Auth"`, `"Auth"`, `"  auth "`) for comparison. */
function normaliseHeading(value: string): string {
  return value.trim().replace(/^#+[ \t]*/, '').trim().toLowerCase();
}

/**
 * Extract exactly one section: the matching heading line plus everything up to the next
 * heading of the same or a higher level. Nested sub-headings stay inside the section.
 */
export function extractSection(body: string, section: string): string | undefined {
  const wanted = normaliseHeading(section);
  if (wanted.length === 0) return undefined;

  const lines = body.split(/\r?\n/);
  let start = -1;
  let level = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const heading = parseHeading(lines[index]!);
    if (!heading) continue;
    if (normaliseHeading(heading.text) !== wanted) continue;
    start = index;
    level = heading.level;
    break;
  }
  if (start === -1) return undefined;

  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const heading = parseHeading(lines[index]!);
    if (heading && heading.level <= level) {
      end = index;
      break;
    }
  }

  return lines.slice(start, end).join('\n').replace(/\s+$/, '');
}

// ── Refusals (the cloud codes, verbatim) ────────────────────────────────────

/**
 * `409 DOCUMENT_ARCHIVED` — the same code and message the server answers a content write
 * on an archived document with (`error-409-document-archived` golden), so the command
 * layer's friendly text applies in both modes.
 */
function documentArchived(): OrbitMapAPIError {
  return new OrbitMapAPIError(
    'Document is archived — change its status back with PATCH /documents/{ref}/status before editing.',
    'DOCUMENT_ARCHIVED',
    409,
  );
}

/** `409 VERSION_CONFLICT` — the server's wording, version numbers included. */
function versionConflict(expected: number, current: number): OrbitMapAPIError {
  return new OrbitMapAPIError(
    `Document has been modified. Expected version ${expected}, current is ${current}.`,
    'VERSION_CONFLICT',
    409,
    { expected_version: expected, current_version: current },
  );
}

/** Refuse a content write when the document is archived. */
function assertWritable(doc: DocumentFile): void {
  if (doc.frontmatter.status === 'archived') {
    throw documentArchived();
  }
}

/**
 * The optimistic lock of a column write: `base_version`, when given, must equal the
 * frontmatter `version`. Nothing else is checked and nothing is bumped — a status or
 * metadata flip never moves the content version.
 */
function assertBaseVersion(doc: DocumentFile, baseVersion?: number): void {
  if (baseVersion === undefined) return;
  const current = Number(doc.frontmatter.version) || 0;
  if (baseVersion !== current) {
    throw versionConflict(baseVersion, current);
  }
}

// ── Lookups ─────────────────────────────────────────────────────────────────

/**
 * Resolve a document reference: its slug, its uuid, or a title that slugifies to an
 * existing slug. Throws `NOT_FOUND` when nothing matches.
 */
export async function requireDocument(
  ctx: LocalContext,
  idOrSlug: string,
): Promise<DocumentFile> {
  const trimmed = idOrSlug.trim();

  const bySlug = await ctx.store.findDocumentBySlug(trimmed);
  if (bySlug) return bySlug;

  const all = await ctx.store.listDocuments();
  const byRawSlug = all.find((doc) => doc.frontmatter.slug === trimmed);
  if (byRawSlug) return byRawSlug;
  const byId = all.find((doc) => doc.frontmatter.id === trimmed);
  if (byId) return byId;

  const slug = slugify(trimmed);
  const bySlugified = all.find((doc) => doc.frontmatter.slug === slug);
  if (bySlugified) return bySlugified;
  // `con` is stored as `con-doc` on creation (Windows device name) — still reachable by title.
  const bySafeSlug = all.find((doc) => doc.frontmatter.slug === fileSafeSlug(slug, 'doc'));
  if (bySafeSlug) return bySafeSlug;

  throw new OrbitMapAPIError(
    `Document \`${idOrSlug}\` was not found in this workspace.`,
    'NOT_FOUND',
    404,
  );
}

// ── Envelope builders (document-specific — shared ones live in ../shapes.ts) ──

/**
 * One row of `GET /documents`. `area` is the area the row is reported under and `workspaceLevel`
 * says the document is linked to no area — files documents are always the latter.
 */
function documentListItem(
  doc: DocumentFile,
  area: AreaFile | null = null,
  workspaceLevel = true,
): Record<string, unknown> {
  const record = doc.frontmatter;
  return {
    id: record.id,
    title: record.title,
    context: record.context ?? null,
    slug: record.slug,
    type: record.type,
    version: record.version,
    status: record.status,
    updated_at: record.updated_at,
    _shared: false,
    // Files documents are always workspace-scoped — same value ../shapes.ts
    // reports in the context envelope; keep the two consistent. With area links the cloud's
    // meaning applies: "zero document_area rows".
    _workspace: workspaceLevel,
    // The API's rows carry the owning area; a files document has none (it belongs to the
    // whole workspace), so both keys are present and null rather than absent — a reader
    // that groups by area must be able to ask, and get "workspace-level" for an answer.
    area_id: area?.area_id ?? null,
    area: area ? areaRef(area) : null,
    sections_count: countSections(doc.body),
  };
}

/** The `data` block of `GET /documents/{id}` — the fixture shape, content excluded. */
async function documentShowData(
  ctx: LocalContext,
  doc: DocumentFile,
): Promise<Record<string, unknown>> {
  const record = doc.frontmatter;
  return {
    id: record.id,
    workspace_id: ctx.workspace.workspace_id,
    areas: await linkedAreaIds(ctx, doc),
    title: record.title,
    context: record.context ?? null,
    slug: record.slug,
    type: record.type,
    version: record.version,
    status: record.status,
    source_path: record.source_path ?? null,
    created_at: record.created_at,
    updated_at: record.updated_at,
    _shared: false,
    table_of_contents: tableOfContents(doc.body),
  };
}

/** Ids of the areas a document is linked to (the cloud's `areas`); `[]` on a files store. */
async function linkedAreaIds(ctx: LocalContext, doc: DocumentFile): Promise<string[]> {
  const links = ctx.store.documentAreas;
  if (!links) return Array.isArray(doc.frontmatter.areas) ? [...(doc.frontmatter.areas as string[])] : [];
  const slugs = await links.areasOf(doc.frontmatter.id);
  if (slugs.length === 0) return [];
  const areas = await ctx.store.listAreas();
  return slugs.flatMap((slug) => {
    const area = areas.find((candidate) => candidate.slug === slug);
    return area ? [area.area_id] : [];
  });
}

// ── Adapter surface ─────────────────────────────────────────────────────────

/**
 * `GET /documents` — every document in `docs/`, with the computed `sections_count` and the
 * `context` line the agent uses to decide what to read. Paged and reported like every other
 * list (API 9.0.0).
 *
 * `type` filters on the document type, `search` matches title, slug, context and body
 * case-insensitively.
 *
 * `status` narrows like every other local list (`resolveStatusScope`): `published` by
 * default, a comma-separated list, or `all`; the rows that fell out are counted in
 * `hidden_by_status` so the scope line can say why the list is short.
 *
 * One dimension the API has is genuinely absent on the files store, and is reported as absent
 * rather than faked: **area** — files documents are workspace-scoped, so there is no
 * per-area split. `areaId` therefore narrows nothing, and `per_area` is `[]`.
 *
 * A store with area links (Postgres) follows the cloud's list:
 * with no named area the list spans every area plus the workspace-level documents (no link);
 * naming areas narrows to the documents linked to at least one of them — workspace-level
 * documents are then left out, exactly as the API does. Each row is reported under the first
 * of the listed areas it is linked to; `per_area` counts every document once, workspace-level
 * ones in the trailing `slug: null` bucket.
 */
export async function getDocuments(
  ctx: LocalContext,
  options?: {
    type?: string;
    search?: string;
    areaId?: string | string[];
    status?: string;
    limit?: string | number;
    cursor?: string;
  },
): Promise<unknown> {
  const type = options?.type ? assertDocumentType(options.type) : undefined;
  const search = options?.search?.trim().toLowerCase();
  const paging = resolvePaging(options);
  const statusScope = resolveStatusScope(options?.status, DEFAULT_STATUSES.document);

  const documents = await ctx.store.listDocuments();
  const links = ctx.store.documentAreas ? await ctx.store.documentAreas.allLinks() : undefined;
  const areaScope = links ? await resolveAreaScope(ctx, options?.areaId) : undefined;
  const areas = links ? await ctx.store.listAreas() : [];
  const linkedOf = (doc: DocumentFile): string[] => links?.get(doc.frontmatter.id) ?? [];
  let hiddenByStatus = 0;
  const rows = documents
    .filter((doc) => {
      if (!areaScope?.narrowed) return true;
      return linkedOf(doc).some((slug) => areaScope.slugs.includes(slug));
    })
    .filter((doc) => (type ? doc.frontmatter.type === type : true))
    .filter((doc) => {
      if (!search) return true;
      const haystack = [
        doc.frontmatter.title,
        doc.frontmatter.slug,
        doc.frontmatter.context ?? '',
        doc.body,
      ]
        .join('\n')
        .toLowerCase();
      return haystack.includes(search);
    })
    // Counted, not just dropped: `hidden_by_status` is what turns a short list into an
    // answer ("2 hidden, add --status all") instead of a mystery.
    .filter((doc) => {
      if (keepStatus(statusScope, doc.frontmatter.status)) return true;
      hiddenByStatus += 1;
      return false;
    })
    .map((doc) => {
      if (!areaScope) return documentListItem(doc);
      const linked = linkedOf(doc);
      const slug = areaScope.slugs.find((candidate) => linked.includes(candidate));
      return documentListItem(
        doc,
        areas.find((area) => area.slug === slug) ?? null,
        linked.length === 0,
      );
    });

  const envelope = listEnvelope({
    rows,
    workspace: ctx.workspace,
    offset: paging.offset,
    limit: paging.limit,
    filters: appliedFilters({
      areas: areaScope?.label ?? null,
      status: statusScope.label,
      hiddenByStatus,
      limit: paging.limit,
    }),
    ...(areaScope ? { areaOf: rowAreaSlug } : {}),
  });
  if (areaScope) {
    // The API orders the buckets by slug with the workspace-level one last.
    const perArea = envelope.meta['per_area'] as Array<{ slug: string | null }>;
    perArea.sort((left, right) =>
      left.slug === right.slug ? 0 : left.slug === null ? 1 : right.slug === null ? -1 : left.slug < right.slug ? -1 : 1,
    );
  }
  return envelope;
}

/**
 * `GET /documents/{id}` in its three flavours:
 *
 * - default — context + computed table of contents (cheap);
 * - `options.section` — the requested section only, in `content`;
 * - `mode: 'file'` / `options.full` — the full body in `content`, plus `file_path`, the
 *   absolute path of the Markdown file on disk (local mode has no URLs).
 */
export async function getDocument(
  ctx: LocalContext,
  idOrSlug: string,
  mode?: 'inline' | 'file',
  options?: { full?: boolean; section?: string },
): Promise<unknown> {
  const doc = await requireDocument(ctx, idOrSlug);
  const data = await documentShowData(ctx, doc);

  if (options?.section !== undefined) {
    const content = extractSection(doc.body, options.section);
    if (content === undefined) {
      throw new OrbitMapAPIError(
        `Section "${options.section}" was not found in document \`${doc.frontmatter.slug}\`.`,
        'NOT_FOUND',
        404,
        {
          available_sections: tableOfContents(doc.body).map((entry) => entry.heading),
        },
      );
    }
    return { data: { ...data, content } };
  }

  if (mode === 'file' || mode === 'inline' || options?.full) {
    const filePath = ctx.store.documentLocation(doc);
    return {
      data: {
        ...data,
        content: doc.body,
        ...(filePath !== undefined && { file_path: filePath }),
      },
    };
  }

  return { data };
}

/**
 * `POST /documents` — write `documents/<slug>.md` (frontmatter + Markdown body): slug derived from
 * the title (unique per workspace), `version: 1`, `status: published` unless the caller
 * asked for `draft`. `archived` is refused at creation, as on the server (422).
 */
export async function importDocument(
  ctx: LocalContext,
  data: {
    title: string;
    type: string;
    content: string;
    source_path?: string;
    context?: string;
    workspace_id?: string;
    scope?: 'workspace' | 'area';
    status?: string;
  },
): Promise<unknown> {
  const title = data.title?.trim() ?? '';
  const type = assertDocumentType(data.type);
  const status = data.status === undefined ? INITIAL_STATUS : assertImportStatus(data.status);
  const slug = documentSlug(title);

  const existing = await ctx.store.listDocuments();
  assertUniqueDocumentSlug(
    slug,
    // `con` and `con-doc` are the same document: a reserved name is stored suffixed.
    existing.map((doc) => fileSafeSlug(doc.frontmatter.slug, 'doc')),
  );

  const timestamp = nowIso();
  const record: DocumentRecord = {
    id: newId(),
    title,
    slug,
    type,
    version: INITIAL_VERSION,
    status,
    context: data.context ?? null,
    source_path: data.source_path ?? null,
    created_by: ctx.identity.actor.stamp,
    created_at: timestamp,
    updated_at: timestamp,
  };

  // Where it lives (store with area links only; a files document is never linked). The cloud's
  // decision table: an explicit `scope` wins; without one a bare
  // `workspace_id` is the deprecated alias for workspace scope; otherwise the context area when
  // there is one, workspace scope when there is none. `scope: 'area'` with no area is refused
  // with `AREA_CONTEXT_REQUIRED` instead of being downgraded.
  const links = ctx.store.documentAreas;
  // The cloud reads `''` as absent and pins a given `workspace_id` to THIS workspace (id or
  // slug); anything else is refused. Files mode (no links) ignores it.
  const workspaceRef = data.workspace_id === '' ? undefined : data.workspace_id;
  if (links && workspaceRef !== undefined) {
    if (workspaceRef !== ctx.workspace.workspace_id && workspaceRef !== ctx.workspace.slug) {
      throw new OrbitMapAPIError(
        `Workspace '${workspaceRef}' not found in this account.`,
        'WORKSPACE_NOT_FOUND',
        404,
      );
    }
  }
  const area = !links
    ? undefined
    : data.scope === 'area'
      ? await requireAreaSlug(ctx)
      : data.scope === 'workspace' || workspaceRef !== undefined
        ? undefined
        : ctx.areaSlug;

  // The version history opens with the cloud's own first changelog entry.
  await ctx.store.writeDocument(record, data.content ?? '', { changelog: 'Initial import' });
  if (links) await links.setAreas(record.id, area ? [area] : []);

  // `version` is the document's change marker (API 10.1.0) — 1 on
  // import, the same key the update ack already answers with. `status` is the one the
  // document was actually created with — `doc-import` reads it off the ack.
  return {
    data: {
      document_id: record.id,
      slug: record.slug,
      version: record.version,
      status: record.status,
      imported: true,
      // Cloud: true exactly when no document_area row was written. Not a files-mode field.
      ...(links ? { _workspace: area === undefined } : {}),
    },
  };
}

/** The `status` an import may carry: `draft` or `published`; anything else is a 422. */
function assertImportStatus(value: string): DocumentStatus {
  const status = assertDocumentStatus(value);
  if (!IMPORT_STATUSES.includes(status)) {
    throw validationError(
      'Document status',
      `"${value}" cannot be set at creation; use one of: ${IMPORT_STATUSES.join(', ')}.`,
    );
  }
  return status;
}

/**
 * `PUT /documents/{id}` — replace the body, bump `version` and `updated_at`. Unknown
 * frontmatter keys are preserved (read → modify → write). `changelog` is accepted for
 * API parity but the files store does not persist it (Postgres does): it keeps no version history — the file
 * and git are the trail.
 *
 * An archived document refuses the write with `DOCUMENT_ARCHIVED` (409), the same code and
 * message as the server, until `setDocumentStatus` brings it back.
 *
 * `context` — the when-is-this-relevant hint `orbitmap docs` lists — is rewritten ONLY when
 * the caller passed one, mirroring the server's present-means-write rule. An ordinary
 * `doc-update` with no `--context` leaves the stored hint exactly as it was; an empty
 * string clears it, which is the one way to say "this document needs no hint".
 */
export async function updateDocument(
  ctx: LocalContext,
  idOrSlug: string,
  content: string,
  changelog?: string,
  context?: string,
): Promise<unknown> {
  const doc = await requireDocument(ctx, idOrSlug);
  assertWritable(doc);

  const record: DocumentRecord = {
    ...doc.frontmatter,
    version: (Number(doc.frontmatter.version) || 0) + 1,
    updated_at: nowIso(),
    // `''` stores as `null`, not as an empty string: the server reads an empty request
    // string as null, so the same flag has to mean the same thing in both modes.
    ...(context !== undefined ? { context: context === '' ? null : context } : {}),
  };

  await ctx.store.writeDocument(record, content ?? '', {
    changelog: changelog?.trim() ? changelog : `Updated by ${ctx.identity.actor.name}`,
  });

  return { data: { document_id: record.id, version: record.version, updated: true } };
}

/**
 * `PATCH /documents/{id_or_slug}/metadata` — title, type and context, and nothing else
 * (API 10.14.0).
 *
 * The three things this must NOT do, all of them the reason the route exists separately
 * from the content `PUT`: the body is rewritten untouched, `version` is not bumped (it
 * means "the content changed"), and the slug is never re-derived from the new title —
 * documents are addressed by slug from skills, agent memory and other records, and an
 * agent renaming one must not break references it cannot see.
 *
 * `context` follows the same present-means-write rule as `updateDocument`: absent leaves
 * the stored hint alone, `''` clears it.
 *
 * The lock pair: `base_version` is compared against the frontmatter `version`
 * and refused with `VERSION_CONFLICT` when it differs; `changelog` is accepted and dropped
 * on the files store — it keeps no history row, the file and git are the audit trail. Metadata is not
 * content, so an archived document accepts this write (as on the server).
 */
export async function updateDocumentMetadata(
  ctx: LocalContext,
  idOrSlug: string,
  data: {
    title?: string;
    type?: string;
    context?: string;
    base_version?: number;
    changelog?: string;
  },
): Promise<unknown> {
  if (data.title === undefined && data.type === undefined && data.context === undefined) {
    throw validationError(
      'Document metadata update',
      'at least one field (title, type, context) must be provided.',
    );
  }

  const doc = await requireDocument(ctx, idOrSlug);
  assertBaseVersion(doc, data.base_version);

  const title = data.title?.trim();
  if (data.title !== undefined && (title ?? '').length === 0) {
    throw validationError('Document metadata update', 'title must not be empty.');
  }

  const record: DocumentRecord = {
    ...doc.frontmatter,
    ...(title !== undefined ? { title } : {}),
    ...(data.type !== undefined ? { type: assertDocumentType(data.type) } : {}),
    ...(data.context !== undefined
      ? { context: data.context === '' ? null : data.context }
      : {}),
    updated_at: nowIso(),
  };

  await ctx.store.writeDocument(record, doc.body, { changelog: data.changelog });

  return {
    data: {
      document_id: record.id,
      title: record.title,
      type: record.type,
      context: record.context ?? null,
      slug: record.slug,
      version: record.version,
      updated: true,
    },
  };
}

/**
 * `PATCH /documents/{id_or_slug}/status` — the lifecycle flip. A column write
 * like the metadata one: the body is rewritten untouched, `version` (the CONTENT version)
 * does not move, the slug stays, unknown frontmatter keys survive, `updated_at` is
 * refreshed. `archived` is reachable only here, and the flip back to `published` (or
 * `draft`) is what lifts the `DOCUMENT_ARCHIVED` refusal on content writes.
 *
 * `base_version` is checked against the frontmatter `version` (`VERSION_CONFLICT` on a
 * mismatch). `changelog` is accepted for API parity and NOT stored on the files store, which has no
 * history table; so the only record of a flip is the changed file and the git history
 * around it.
 */
export async function setDocumentStatus(
  ctx: LocalContext,
  idOrSlug: string,
  status: string,
  lock?: { base_version?: number; changelog?: string },
): Promise<unknown> {
  const next = assertDocumentStatus(status);
  const doc = await requireDocument(ctx, idOrSlug);
  assertBaseVersion(doc, lock?.base_version);

  const record: DocumentRecord = {
    ...doc.frontmatter,
    status: next,
    updated_at: nowIso(),
  };

  await ctx.store.writeDocument(record, doc.body, { changelog: lock?.changelog });

  return {
    data: {
      document_id: record.id,
      slug: record.slug,
      status: record.status,
      version: record.version,
      updated: true,
    },
  };
}

// ── Sharing (stores with document↔area links) ───────────────────────────────

/** An area by slug or uuid, as the cloud resolves it; `AREA_NOT_FOUND` 404 otherwise. */
async function requireTargetArea(ctx: LocalContext, ref: string): Promise<AreaFile> {
  const areas = await ctx.store.listAreas();
  const area = areas.find((candidate) => candidate.slug === ref || candidate.area_id === ref);
  if (!area) throw new OrbitMapAPIError('Target area not found.', 'AREA_NOT_FOUND', 404);
  return area;
}

/**
 * `POST /documents/{id}/share` — link one more area to a document (a workspace-level one gets
 * its first, which makes it area-scoped). Cloud codes and ack: `ALREADY_SHARED` 409, `AREA_NOT_FOUND`
 * 404, `{ shared, document_id, area_id, restricted_to_agents, scope: 'area' }`. A per-agent
 * restriction (`agent_ids`) needs agents, which a Postgres workspace does not have: refused.
 */
export async function shareDocument(
  ctx: LocalContext,
  documentRef: string,
  areaRef: string,
  agentIds?: string[],
): Promise<unknown> {
  const links = ctx.store.documentAreas!;
  // The cloud looks the document up first, so a missing one answers NOT_FOUND before the refusal.
  const doc = await requireDocument(ctx, documentRef);
  if (agentIds && agentIds.length > 0) {
    throw notSupported(
      'Restricting a shared document to agents (`doc-share --agents`)',
      'A Postgres workspace has people, not agents — share without --agents.',
      modeNameOf(ctx.store),
    );
  }
  const area = await requireTargetArea(ctx, areaRef);

  const current = await links.areasOf(doc.frontmatter.id);
  if (current.includes(area.slug)) {
    throw new OrbitMapAPIError('Document is already shared with this area.', 'ALREADY_SHARED', 409);
  }
  await links.setAreas(doc.frontmatter.id, [...current, area.slug]);

  return {
    data: {
      shared: true,
      document_id: doc.frontmatter.id,
      area_id: area.area_id,
      restricted_to_agents: [],
      scope: 'area',
    },
  };
}

/**
 * `DELETE /documents/{id}/share/{area}` — detach an area. `NOT_SHARED` 404 when the link is not
 * there; detaching the LAST area widens the document to the whole workspace, so it is refused
 * with `LAST_AREA_DETACH` 409 unless `confirmWorkspaceScope` says that is intended.
 */
export async function unshareDocument(
  ctx: LocalContext,
  documentRef: string,
  areaRef: string,
  confirmWorkspaceScope?: boolean,
): Promise<unknown> {
  const links = ctx.store.documentAreas!;
  const doc = await requireDocument(ctx, documentRef);
  const area = await requireTargetArea(ctx, areaRef);

  const current = await links.areasOf(doc.frontmatter.id);
  if (!current.includes(area.slug)) {
    const where =
      current.length === 0
        ? 'it is workspace-level and attached to no area at all'
        : `it is attached to area(s) '${current.join("', '")}'`;
    throw new OrbitMapAPIError(
      `Document '${doc.frontmatter.slug}' is not shared with area '${areaRef}' — ${where}. ` +
        'There is nothing to detach.',
      'NOT_SHARED',
      404,
    );
  }

  const isLast = current.length === 1;
  if (isLast && !confirmWorkspaceScope) {
    throw new OrbitMapAPIError(
      `Area '${area.slug}' is the ONLY area document '${doc.frontmatter.slug}' is attached to. ` +
        `Detaching it makes the document workspace-level: it will be reachable from every area ` +
        `of workspace '${ctx.workspace.slug}'. Re-send with "confirm_workspace_scope": true to ` +
        'accept that, or attach another area first if the document should stay area-scoped.',
      'LAST_AREA_DETACH',
      409,
    );
  }
  await links.setAreas(
    doc.frontmatter.id,
    current.filter((slug) => slug !== area.slug),
  );

  return {
    data: {
      unshared: true,
      document_id: doc.frontmatter.id,
      area_id: area.area_id,
      scope: isLast ? 'workspace' : 'area',
    },
  };
}

// ── Section patch ───────────────────────────────────────────────────────────

const PATCH_OPS = ['replace_section', 'insert_section', 'delete_section', 'append'] as const;

interface PatchOperation {
  op: (typeof PATCH_OPS)[number];
  heading?: string;
  after_heading?: string | null;
  content?: string;
}

/** The server's patch request rules, minus the transport-level ones. */
function validatePatchRequest(
  operations: unknown,
  baseVersion: unknown,
  context: string | undefined,
  changelog: string | undefined,
): PatchOperation[] {
  const rule = 'Document patch';
  if (!Array.isArray(operations) || operations.length === 0) {
    throw validationError(rule, 'At least one operation is required.');
  }
  if (!Number.isInteger(baseVersion) || (baseVersion as number) < 1) {
    throw validationError(rule, 'base_version is required for optimistic concurrency control.');
  }
  if (context !== undefined && context.length > 500) {
    throw validationError(rule, 'context must not be greater than 500 characters.');
  }
  if (changelog !== undefined && changelog.length > 5000) {
    throw validationError(rule, 'changelog must not be greater than 5000 characters.');
  }

  operations.forEach((raw, index) => {
    const op = (raw ?? {}) as Record<string, unknown>;
    if (typeof op['op'] !== 'string' || !(PATCH_OPS as readonly string[]).includes(op['op'])) {
      throw validationError(
        rule,
        `operations.${index}.op: Supported operations: ${PATCH_OPS.join(', ')}.`,
      );
    }
    const needsHeading = op['op'] === 'replace_section' || op['op'] === 'delete_section';
    if (needsHeading && typeof op['heading'] !== 'string') {
      throw validationError(rule, `operations.${index}.heading is required for ${op['op']}.`);
    }
    if (op['after_heading'] != null && typeof op['after_heading'] !== 'string') {
      throw validationError(rule, `operations.${index}.after_heading must be a string.`);
    }
    if (op['op'] !== 'delete_section') {
      if (typeof op['content'] !== 'string') {
        throw validationError(rule, `operations.${index}.content must be a string.`);
      }
      if (op['content'].length > 1048576) {
        throw validationError(rule, `operations.${index}.content is too long.`);
      }
    }
  });

  return operations as PatchOperation[];
}

type Bounds = { start: number; end: number };

/**
 * Apply one operation to `lines` in place. `error` is the server's wording on failure;
 * `bounds` is the section range the operation actually used (null when it looked up none).
 */
function applyPatchOperation(
  lines: string[],
  op: PatchOperation,
): { error: string | null; bounds: Bounds | null } {
  const text = lines.join('\n');
  const notFound = (heading: string | null | undefined) => ({
    error: `Heading '${heading}' not found in document.`,
    bounds: null,
  });

  switch (op.op) {
    case 'replace_section': {
      const bounds = sectionBounds(text, op.heading!);
      if (!bounds) return notFound(op.heading);
      // Keep the heading line, replace only the body below it.
      lines.splice(bounds.start, bounds.end - bounds.start, ...op.content!.split('\n'));
      return { error: null, bounds };
    }
    case 'insert_section': {
      const after = op.after_heading ?? null;
      let bounds: Bounds | null = null;
      let insertIdx: number;
      if (after === null) {
        // No anchor: right after the document title, i.e. before the first heading after it.
        const found = headings(text);
        if (found.length === 0) {
          insertIdx = lines.length;
        } else if (found[0]!.level === 1) {
          insertIdx = found[1] ? found[1].line_start - 1 : lines.length;
        } else {
          insertIdx = found[0]!.line_start - 1;
        }
      } else {
        bounds = sectionBounds(text, after);
        if (!bounds) return notFound(after);
        insertIdx = bounds.end;
      }
      lines.splice(insertIdx, 0, ...op.content!.split('\n'));
      return { error: null, bounds };
    }
    case 'delete_section': {
      const bounds = sectionBounds(text, op.heading!);
      if (!bounds) return notFound(op.heading);
      lines.splice(bounds.start - 1, bounds.end - bounds.start + 1);
      return { error: null, bounds };
    }
    case 'append':
      lines.push(...op.content!.split('\n'));
      return { error: null, bounds: null };
  }
}

/**
 * `PATCH /documents/{id_or_slug}` — section-level edits with optimistic locking, on the
 * file's body. Same order of refusals, codes, messages and envelope as the server:
 * `DOCUMENT_ARCHIVED`, `VERSION_CONFLICT`, `DOCUMENT_FENCES_IMBALANCED` (input guard),
 * `PATCH_OPERATION_FAILED`, `PATCH_RESULT_EMPTY`, `PATCH_RESULT_MALFORMED`. A dry run runs
 * everything but the write and reports the CURRENT version. A write bumps `version`;
 * `context` is rewritten only when passed (`''` clears); `changelog` is accepted and dropped
 * (no history on the files store — the file and git are the trail).
 *
 * Divergence: the stored body is whitespace-trimmed (store round-trip), so `lines_before`
 * does not count a trailing newline the server's raw content would.
 */
export async function patchDocument(
  ctx: LocalContext,
  idOrSlug: string,
  operations: Array<Record<string, unknown>>,
  baseVersion: number,
  changelog?: string,
  dryRun?: boolean,
  context?: string,
): Promise<unknown> {
  // The base_version check and the write are one step: without the lock two patches on the
  // same version could both pass the check and the second would overwrite the first.
  return ctx.store.transaction('write', () =>
    patchDocumentLocked(ctx, idOrSlug, operations, baseVersion, changelog, dryRun, context),
  );
}

async function patchDocumentLocked(
  ctx: LocalContext,
  idOrSlug: string,
  operations: Array<Record<string, unknown>>,
  baseVersion: number,
  changelog?: string,
  dryRun?: boolean,
  context?: string,
): Promise<unknown> {
  const ops = validatePatchRequest(operations, baseVersion, context, changelog);
  const doc = await requireDocument(ctx, idOrSlug);
  assertWritable(doc);

  const current = Number(doc.frontmatter.version) || 0;
  if (current !== baseVersion) {
    throw versionConflict(baseVersion, current);
  }

  const content = doc.body.replaceAll('\r\n', '\n');

  // With an unclosed fence every section boundary is a guess, so every operation is refused.
  const before = fenceReport(content);
  if (!before.balanced) {
    throw new OrbitMapAPIError(
      `Document has an unclosed code fence opened at line ${before.open_line}.` +
        ' Section boundaries cannot be computed reliably.' +
        ' Repair the document with a full update (PUT /api/agent/documents/{id_or_slug})' +
        ' — patch operations are refused until the fences balance.',
      'DOCUMENT_FENCES_IMBALANCED',
      422,
    );
  }

  const lines = content.split('\n');
  const linesBefore = lines.length;
  const tocBefore = headings(content).length;
  const warnings: string[] = [];
  const reports: Array<Record<string, unknown>> = [];

  ops.forEach((op, index) => {
    const linesBeforeOp = lines.length;
    const { error: failure, bounds } = applyPatchOperation(lines, op);
    // A dry run reports every miss instead of stopping at the first one.
    if (failure !== null && !dryRun) {
      throw new OrbitMapAPIError(
        `Operation #${index} (${op.op}): ${failure}`,
        'PATCH_OPERATION_FAILED',
        422,
      );
    }
    reports.push({
      index,
      op: op.op,
      heading: op.heading ?? op.after_heading ?? null,
      matched: failure === null,
      line_start: bounds?.start ?? null,
      line_end: bounds?.end ?? null,
      lines_delta: lines.length - linesBeforeOp,
    });
  });

  const newContent = lines.join('\n');
  const linesAfter = lines.length;

  if (linesAfter === 1 && lines[0] === '' && linesBefore > 1) {
    throw new OrbitMapAPIError(
      `Patch would result in an empty document (was ${linesBefore} lines). Aborted to prevent data loss.`,
      'PATCH_RESULT_EMPTY',
      422,
    );
  }

  const after = fenceReport(newContent);
  if (!after.balanced) {
    throw new OrbitMapAPIError(
      `Patch would leave an unclosed code fence opened at line ${after.open_line}.` +
        ' Aborted to prevent corrupting the document.',
      'PATCH_RESULT_MALFORMED',
      422,
    );
  }

  // TOC regression stays a warning: the heuristic false-positives on an intentional delete.
  const tocAfter = headings(newContent).length;
  if (tocBefore > 5 && tocAfter < tocBefore * 0.8) {
    warnings.push(
      `TOC regression: sections dropped from ${tocBefore} to ${tocAfter} (-${tocBefore - tocAfter}). ` +
        'This may indicate corrupted markdown structure (e.g. unclosed code block).',
    );
  }

  if (dryRun) {
    return {
      data: {
        document_id: doc.frontmatter.id,
        version: current,
        dry_run: true,
        lines_before: linesBefore,
        lines_after: linesAfter,
        operations: reports,
        warnings,
      },
    };
  }

  const record: DocumentRecord = {
    ...doc.frontmatter,
    version: current + 1,
    updated_at: nowIso(),
    ...(context !== undefined ? { context: context === '' ? null : context } : {}),
  };
  await ctx.store.writeDocument(record, newContent, {
    changelog: changelog?.trim() ? changelog : `Patched by ${ctx.identity.actor.name}`,
  });

  return {
    data: {
      document_id: record.id,
      version: record.version,
      updated: true,
      lines_before: linesBefore,
      lines_after: linesAfter,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  };
}
