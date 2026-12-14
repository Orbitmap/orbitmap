/**
 * Local-mode issues, ideas and vibes.
 *
 * Conventions every function follows:
 * - first parameter is the shared {@link LocalContext} (store, workspace, area slug);
 * - the remaining parameters are exactly the `WorkspaceAdapter` method parameters;
 * - the return value is the raw Agent API envelope (`{ data: … }`, plus `meta` where the
 *   fixtures have one), built with helpers from `../shapes.js`;
 * - validation goes through `../rules.js`, never re-implemented here.
 *
 * Envelope field names/nesting mirror the golden fixtures
 * (`issue-create`, `issue-show`, `issues-list`, `idea-create`, `ideas-list`,
 * `vibe-show`, `vibes-list`); server-only fields carry the fixtures' placeholders.
 */

import { OrbitMapAPIError } from '../../../errors.js';
import {
  newId,
  requireAreaSlug,
  type LocalContext,
} from '../context.js';
import {
  assertDeliveryStatus,
  assertIntentExclusiveMission,
  assertIssueSeverity,
  assertPriority,
  assertReferencesResolve,
  assertVibeType,
  validationError,
} from '../rules.js';
import {
  appliedFilters,
  DEFAULT_STATUSES,
  keepRef,
  keepStatus,
  resolveAreaScope,
  resolvePaging,
  resolveRefScope,
  resolveStatusScope,
} from '../lists.js';
import { assertIntentOpen, checkIdeaStatusChange, planIssueStatusChange } from '../../../rules/index.js';
import { itemWorkLogs } from './logs.js';
import type { WorkspaceIdentity } from '../identity.js';
import { appendEntriesToLogFile } from './status-changes.js';
import { areaRef, listEnvelope, rowAreaSlug, stripEntityPrefix } from '../shapes.js';
import { nowIso } from '../store.js';
import type {
  AreaFile,
  FoundEntity,
  IdeaRecord,
  IssueRecord,
  VibeRecord,
} from '../types.js';
import type { IdeaScope } from '../../types.js';

type IssueFile = FoundEntity<'issue'>;
type IdeaFile = FoundEntity<'idea'>;
type VibeFile = FoundEntity<'vibe'>;

/** Statuses that make an issue "resolved" (they carry a resolver). */
const RESOLVED_STATUSES = ['resolved', 'wont_fix', 'duplicate'];

// ── Identity helpers ────────────────────────────────────────────────────────

/** A stamp (`agent:local-agent` / `user:me`) → the API's `{ type, id, name }` author block. */
function authorShape(
  identity: WorkspaceIdentity,
  value: string | null | undefined,
): { type: string; id: string | number; name: string } | null {
  return identity.authorOf(value);
}

/** `reported_by_agent_id` (null when the record was reported by a user). */
function agentIdOf(identity: WorkspaceIdentity, value: string | null | undefined): string | null {
  const author = identity.authorOf(value);
  return author && author.type === 'agent' ? String(author.id) : null;
}

/** `reported_by_user_id` (null when the record was reported by an agent). */
function userIdOf(identity: WorkspaceIdentity, value: string | null | undefined): number | null {
  const author = identity.authorOf(value);
  return author && author.type === 'user' ? Number(author.id) : null;
}

/**
 * The embedded `area` block of an area-scoped row, or `null` for a workspace-level record
 * (an issue or idea filed with no area resolved — `area_id NULL` server-side).
 */
type AreaRef = { id: string; slug: string; name: string } | null;

/**
 * Resolve an area slug to the `{ id, slug, name }` block the API embeds. Memoised per call
 * site so listing N rows of one area costs one directory read, not N.
 */
function areaRefResolver(ctx: LocalContext): (slug: string | null) => Promise<AreaRef> {
  const cache = new Map<string, Promise<AreaRef>>();
  return (slug) => {
    if (!slug) return Promise.resolve(null);
    let pending = cache.get(slug);
    if (!pending) {
      pending = ctx.store
        .findAreaBySlug(slug)
        .then((area) => (area ? areaRef(area) : null));
      cache.set(slug, pending);
    }
    return pending;
  };
}

/** `metadata` as the API renders it: the stored object, or `[]` when empty. */
function metadataShape(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.keys(value as Record<string, unknown>).length > 0 ? value : [];
  }
  return [];
}

// ── Shared filtering ────────────────────────────────────────────────────────

function splitFilter(value?: string): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}


/** Newest first: `created_at` descending, entity number descending as tie-break. */
function byNewest(
  a: { created_at?: string },
  b: { created_at?: string },
  numberA: string,
  numberB: string,
): number {
  const createdA = a.created_at ?? '';
  const createdB = b.created_at ?? '';
  if (createdA !== createdB) return createdA < createdB ? 1 : -1;
  if (numberA !== numberB) return numberA < numberB ? 1 : -1;
  return 0;
}

/** Normalise an entity reference (`is-000001` → `IS-000001`). */
function normaliseNumber(ref: string, prefix: string): string[] {
  const trimmed = ref.trim();
  if (/^[A-Za-z]{2}-/.test(trimmed)) {
    return [`${trimmed.slice(0, 2).toUpperCase()}${trimmed.slice(2).toLowerCase()}`];
  }
  if (/^[0-9a-zA-Z]+$/.test(trimmed)) return [`${prefix}-${trimmed.toLowerCase()}`];
  return [];
}

// ── Issues ──────────────────────────────────────────────────────────────────

/** Resolve an issue by `IS-000001`, the bare code, or its uuid. */
async function requireIssueFile(
  ctx: LocalContext,
  ref: string,
): Promise<IssueFile> {
  for (const number of normaliseNumber(ref, 'IS')) {
    const found = await ctx.store.tryReadEntity('issue', number);
    if (found) return found;
  }

  const all = await ctx.store.listEntities('issue');
  const byId = all.find((file) => file.frontmatter.id === ref.trim());
  if (byId) return byId;

  throw new OrbitMapAPIError(
    `Issue \`${ref}\` was not found in this workspace.`,
    'NOT_FOUND',
    404,
  );
}

/** The area uuid of an issue file, or `null` for workspace-level issues. */
async function issueAreaId(
  ctx: LocalContext,
  file: IssueFile,
): Promise<string | null> {
  if (!file.area) return null;
  const area = await ctx.store.findAreaBySlug(file.area);
  return area?.area_id ?? null;
}

/** `POST /issues` envelope. */
function issueCreateEnvelope(
  issue: IssueRecord,
  area: AreaRef,
): { data: Record<string, unknown> } {
  return {
    data: {
      id: issue.id,
      issue_number: stripEntityPrefix(issue.issue_number),
      display_number: issue.issue_number,
      area_id: area?.id ?? null,
      area,
      title: issue.title,
      status: issue.status,
      severity: issue.severity,
      intent_id: issue.intent ?? null,
      created: true,
    },
  };
}

/** One row of `GET /issues`. */
function issueListItem(
  identity: WorkspaceIdentity,
  issue: IssueRecord,
  description: string | null,
  resolution: string | null,
  area: AreaRef,
): Record<string, unknown> {
  return {
    id: issue.id,
    issue_number: stripEntityPrefix(issue.issue_number),
    display_number: issue.issue_number,
    area_id: area?.id ?? null,
    area,
    title: issue.title,
    description,
    status: issue.status,
    severity: issue.severity,
    resolution,
    delivery_status: issue.delivery_status ?? null,
    related_task_id: issue.related_task ?? null,
    resolved_task_id: issue.resolved_task ?? null,
    reported_by_agent_id: agentIdOf(identity, issue.reported_by),
    reported_by_user_id: userIdOf(identity, issue.reported_by),
    orbit_id: null,
    intent_id: issue.intent ?? null,
    mission_id: issue.mission ?? null,
    assigned_user_id: identity.userIdOf(issue.assigned_user),
    assigned_agent_id: identity.agentIdOf(issue.assigned_agent),
    created_at: issue.created_at,
    updated_at: issue.updated_at,
  };
}

/** `GET /issues/{id}` envelope; `work_logs` come from `IS-….log.md` beside the issue (oldest first). */
function issueDetailEnvelope(
  identity: WorkspaceIdentity,
  issue: IssueRecord,
  areaId: string | null,
  description: string | null,
  resolution: string | null,
  workLogs: Array<Record<string, unknown>>,
): { data: Record<string, unknown> } {
  return {
    data: {
      id: issue.id,
      issue_number: stripEntityPrefix(issue.issue_number),
      display_number: issue.issue_number,
      area_id: areaId,
      title: issue.title,
      description,
      status: issue.status,
      severity: issue.severity,
      resolution,
      delivery_status: issue.delivery_status ?? null,
      orbit_id: null,
      intent_id: issue.intent ?? null,
      mission_id: issue.mission ?? null,
      assigned_user_id: identity.userIdOf(issue.assigned_user),
      assigned_agent_id: identity.agentIdOf(issue.assigned_agent),
      metadata: metadataShape(issue.metadata),
      reported_by: authorShape(identity, issue.reported_by),
      resolved_by: authorShape(identity, issue.resolved_by),
      related_task: issue.related_task ?? null,
      resolved_task: issue.resolved_task ?? null,
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      work_logs: workLogs,
    },
  };
}

/** `PATCH /issues/{id}/status` and `/resolve` envelope. */
function issueStatusEnvelope(
  issue: IssueRecord,
  resolution: string | null,
): { data: Record<string, unknown> } {
  return {
    data: {
      id: issue.id,
      issue_number: stripEntityPrefix(issue.issue_number),
      display_number: issue.issue_number,
      status: issue.status,
      resolution,
      delivery_status: issue.delivery_status ?? null,
      resolved_task: issue.resolved_task ?? null,
      updated: true,
    },
  };
}

/** `PATCH /issues/{id_or_number}/content` envelope. */
function issueContentEnvelope(
  issue: IssueRecord,
  description: string | null,
): { data: Record<string, unknown> } {
  return {
    data: {
      issue_id: issue.id,
      display_number: issue.issue_number,
      title: issue.title,
      description,
      severity: issue.severity,
      updated: true,
    },
  };
}

/**
 * `POST /issues` — the issue records the resolved area (or `null`) in its `area` field and is
 * filed by the store: in its intent's folder when linked, else in `inbox/issues/`.
 */
export async function registerIssue(
  ctx: LocalContext,
  data: {
    title: string;
    description: string;
    severity?: string;
    related_task_id?: string;
    intent_id?: string;
  },
): Promise<unknown> {
  const title = (data.title ?? '').trim();
  if (title.length === 0) {
    throw validationError('Issue registration', 'title is required.');
  }

  const severity = assertIssueSeverity(data.severity ?? 'medium');
  // The server takes both references as a uuid, display number or bare code — so both
  // are RESOLVED here, not merely prefix-normalised.
  const intent = await resolveIntentNumber(ctx, data.intent_id);
  const relatedTask = await resolveTaskNumber(ctx, data.related_task_id);

  // Rules 3 + 4 apply to issues exactly as they do to tasks.
  await assertLinks(ctx, { intent, mission: null });

  const areaSlug = ctx.areaSlug ?? null;
  const now = nowIso();

  const created = await ctx.store.createEntity(
    'issue',
    (issueNumber) => ({
      frontmatter: {
        id: newId(),
        issue_number: issueNumber,
        title,
        status: 'open',
        severity,
        delivery_status: null,
        area: areaSlug,
        intent,
        mission: null,
        mission_position: null,
        related_task: relatedTask,
        resolved_task: null,
        assigned_agent: null,
        assigned_user: null,
        reported_by: ctx.identity.actor.stamp,
        resolved_by: null,
        created_at: now,
        updated_at: now,
      } satisfies IssueRecord,
      content: { description: data.description ?? null, resolution: null },
    }),
    { area: areaSlug },
  );

  return issueCreateEnvelope(
    created.frontmatter,
    await areaRefResolver(ctx)(areaSlug),
  );
}

/**
 * `GET /issues` — every area of the workspace plus the workspace-level ones (API 9.0.0).
 *
 * An issue with no area (`area_id NULL`) belongs to the workspace and is always visible;
 * every other issue is kept when its area survives the area filter. The CONTEXT area does
 * not narrow this — see `listTasks` for why.
 */
export async function listIssues(
  ctx: LocalContext,
  options?: {
    status?: string;
    severity?: string;
    areaId?: string | string[];
    intentId?: string;
    limit?: string | number;
    cursor?: string;
  },
): Promise<unknown> {
  const paging = resolvePaging(options);
  const areaScope = await resolveAreaScope(ctx, options?.areaId);
  const statusScope = resolveStatusScope(options?.status, DEFAULT_STATUSES.issue);
  const intent = await resolveRefScope(ctx, 'intent', options?.intentId);
  const severities = splitFilter(options?.severity);

  const scoped = (await ctx.store.listEntities('issue')).filter(
    (file) =>
      (file.area === null || areaScope.slugs.includes(file.area)) &&
      (severities.length === 0 || severities.includes(file.frontmatter.severity)) &&
      keepRef(intent, file.frontmatter.intent),
  );

  let hiddenByStatus = 0;
  const filtered = scoped
    .filter((file) => {
      if (keepStatus(statusScope, file.frontmatter.status)) return true;
      hiddenByStatus += 1;
      return false;
    })
    .sort((a, b) =>
      byNewest(
        a.frontmatter,
        b.frontmatter,
        a.frontmatter.issue_number,
        b.frontmatter.issue_number,
      ),
    );

  const resolveAreaRef = areaRefResolver(ctx);
  const rows = await Promise.all(
    filtered.map(async (file) =>
      issueListItem(
        ctx.identity,
        file.frontmatter,
        file.content.description,
        file.content.resolution,
        await resolveAreaRef(file.area),
      ),
    ),
  );

  return listEnvelope({
    rows,
    workspace: ctx.workspace,
    offset: paging.offset,
    limit: paging.limit,
    areaOf: rowAreaSlug,
    filters: appliedFilters({
      areas: areaScope.label,
      status: statusScope.label,
      hiddenByStatus,
      intent: intent.label,
      limit: paging.limit,
    }),
  });
}

/**
 * `GET /issues/{id_or_number}` — accepts a uuid, `IS-000001` or the bare code, exactly like
 * the API, which strips the prefix server-side. There is no `by-number` variant of this route.
 */
export async function getIssue(
  ctx: LocalContext,
  idOrNumber: string,
): Promise<unknown> {
  const file = await requireIssueFile(ctx, idOrNumber);
  return issueDetailEnvelope(
    ctx.identity,
    file.frontmatter,
    await issueAreaId(ctx, file),
    file.content.description,
    file.content.resolution,
    await itemWorkLogs(ctx, file.frontmatter.issue_number),
  );
}

/**
 * `PATCH /issues/{id_or_number}/content` — title/description/severity, mirroring
 * `editTaskContent`. The command layer already refuses with "at least one field" before
 * this is called; the guard is repeated here so the local backend cannot silently no-op if
 * ever called directly (same doubled guard as `editTaskContent`).
 */
export async function editIssueContent(
  ctx: LocalContext,
  idOrNumber: string,
  data: { title?: string; description?: string; severity?: string },
): Promise<unknown> {
  if (data.title === undefined && data.description === undefined && data.severity === undefined) {
    throw validationError(
      'Issue content update',
      'at least one field (title, description, severity) must be provided.',
    );
  }

  // Under the workspace lock so it cannot interleave with a status change (`applyIssueStatus`).
  return ctx.store.transaction('write', async () => {
    const file = await requireIssueFile(ctx, idOrNumber);
    const issue = file.frontmatter;

    if (data.title !== undefined) issue.title = data.title;
    if (data.severity !== undefined) issue.severity = assertIssueSeverity(data.severity);
    if (data.description !== undefined) {
      file.content.description = data.description.trim() || null;
    }

    issue.updated_at = nowIso();
    await ctx.store.writeEntity(file);

    return issueContentEnvelope(issue, file.content.description);
  });
}

function applyIssueStatus(
  ctx: LocalContext,
  idOrNumber: string,
  data: { status: string; resolution?: string; taskRef?: string; deliveryStatus?: string | null },
): Promise<unknown> {
  // Entity write and log append under one lock, like `updateIntent` / `updateTaskStatus`:
  // a concurrent `issue update` must not lose either write.
  return ctx.store.transaction('write', () => applyIssueStatusLocked(ctx, idOrNumber, data));
}

async function applyIssueStatusLocked(
  ctx: LocalContext,
  idOrNumber: string,
  data: { status: string; resolution?: string; taskRef?: string; deliveryStatus?: string | null },
): Promise<unknown> {
  const file = await requireIssueFile(ctx, idOrNumber);
  const issue = file.frontmatter;

  // The status maps are the rules layer's: refusals carry the cloud's codes and messages.
  const gate = planIssueStatusChange({
    from: issue.status,
    to: data.status,
    resolution: data.resolution ?? null,
    ...(data.deliveryStatus !== undefined ? { delivery_status: data.deliveryStatus } : {}),
    current_delivery_status: issue.delivery_status ?? null,
    actor: ctx.identity.actor.name,
  });
  if (gate.refused) throw gate.refused;
  const status = data.status as IssueRecord['status'];

  const resolvedTask = await resolveTaskNumber(ctx, data.taskRef);
  const resolution =
    data.resolution !== undefined && data.resolution !== null
      ? data.resolution.trim()
      : file.content.resolution;

  issue.status = status;
  if (resolvedTask) issue.resolved_task = resolvedTask;
  if (RESOLVED_STATUSES.includes(status)) {
    issue.resolved_by = ctx.identity.actor.stamp;
  } else {
    issue.resolved_by = null;
  }
  // `delivery_status` (API 10.12.0): sent through as-is, exactly like `updateTaskStatus`
  // — the "only with a resulting status of resolved" rule is server-owned, not reimplemented
  // client-side.
  if (data.deliveryStatus !== undefined) {
    issue.delivery_status = assertDeliveryStatus(data.deliveryStatus);
  }
  // Leaving `resolved` always clears the delivery marker (the gate's plan).
  if (gate.plan.delivery_status === null) issue.delivery_status = null;
  issue.updated_at = nowIso();

  file.content.resolution = resolution || null;
  await ctx.store.writeEntity(file);
  if (gate.plan.entry) {
    await appendEntriesToLogFile(ctx, issue.issue_number, [gate.plan.entry]);
  }

  return issueStatusEnvelope(issue, file.content.resolution);
}

/**
 * `PATCH /issues/{id_or_number}/status` — the only issue status-write route. `issue resolve`
 * rides on it too (the API has no `/issues/{id}/resolve`), so both paths return the same
 * envelope here, keeping the cloud/local contract identical.
 */
export async function updateIssueStatus(
  ctx: LocalContext,
  idOrNumber: string,
  data: {
    status: string;
    resolution?: string;
    resolved_task_id?: string;
    delivery_status?: string | null;
  },
): Promise<unknown> {
  return applyIssueStatus(ctx, idOrNumber, {
    status: data.status,
    resolution: data.resolution,
    taskRef: data.resolved_task_id,
    deliveryStatus: data.delivery_status,
  });
}

// ── Vibes ───────────────────────────────────────────────────────────────────

/** Resolve a vibe by `VB-000001`, the bare code, or its uuid. */
async function requireVibeFile(ctx: LocalContext, ref: string): Promise<VibeFile> {
  for (const number of normaliseNumber(ref, 'VB')) {
    const found = await ctx.store.tryReadEntity('vibe', number);
    if (found) return found;
  }

  const all = await ctx.store.listEntities('vibe');
  const byId = all.find((file) => file.frontmatter.id === ref.trim());
  if (byId) return byId;

  throw new OrbitMapAPIError(
    `Vibe \`${ref}\` was not found in this workspace.`,
    'NOT_FOUND',
    404,
  );
}

/** `POST /vibes` / `PATCH /vibes/{id}` envelope. */
function vibeWriteEnvelope(
  vibe: VibeRecord,
  key: 'logged' | 'updated',
): { data: Record<string, unknown> } {
  return {
    data: {
      id: vibe.id,
      vibe_number: stripEntityPrefix(vibe.vibe_number),
      display_number: vibe.vibe_number,
      type: vibe.type,
      [key]: true,
    },
  };
}

/** One row of `GET /vibes`. */
function vibeListItem(
  identity: WorkspaceIdentity,
  vibe: VibeRecord,
  area: AreaFile,
  content: string,
): Record<string, unknown> {
  return {
    id: vibe.id,
    vibe_number: stripEntityPrefix(vibe.vibe_number),
    display_number: vibe.vibe_number,
    area_id: area.area_id,
    area: areaRef(area),
    task_id: vibe.task ?? null,
    type: vibe.type,
    title: vibe.title ?? null,
    content,
    metadata: metadataShape(vibe.metadata),
    author: authorShape(identity, vibe.author),
    created_at: vibe.created_at,
    updated_at: (vibe.updated_at as string | undefined) ?? vibe.created_at,
  };
}

/** `GET /vibes/{id}` envelope. */
function vibeDetailEnvelope(
  identity: WorkspaceIdentity,
  vibe: VibeRecord,
  area: AreaFile,
  content: string,
): { data: Record<string, unknown> } {
  return {
    data: {
      id: vibe.id,
      vibe_number: stripEntityPrefix(vibe.vibe_number),
      display_number: vibe.vibe_number,
      area_id: area.area_id,
      type: vibe.type,
      title: vibe.title ?? null,
      content,
      metadata: metadataShape(vibe.metadata),
      author: authorShape(identity, vibe.author),
      task: vibe.task ?? null,
      created_at: vibe.created_at,
      updated_at: (vibe.updated_at as string | undefined) ?? vibe.created_at,
    },
  };
}

/** `POST /vibes` — area-scoped, with an optional `TS-…` task link. */
export async function logVibe(
  ctx: LocalContext,
  data: { content: string; type: string; title?: string; task_id?: string },
): Promise<unknown> {
  const content = (data.content ?? '').trim();
  if (content.length === 0) {
    throw validationError('Vibe log', 'content must not be empty.');
  }

  const type = assertVibeType(data.type);
  const areaSlug = await requireAreaSlug(ctx);
  const task = await resolveTaskNumber(ctx, data.task_id);
  const now = nowIso();

  const created = await ctx.store.createEntity(
    'vibe',
    (vibeNumber) => ({
      frontmatter: {
        id: newId(),
        vibe_number: vibeNumber,
        area: areaSlug,
        type,
        title: data.title ?? null,
        task,
        author: ctx.identity.actor.stamp,
        created_at: now,
        updated_at: now,
      } satisfies VibeRecord,
      content: { content: content || null },
    }),
    { area: areaSlug },
  );

  return vibeWriteEnvelope(created.frontmatter, 'logged');
}

/**
 * `GET /vibes` — every area of the workspace, newest first (API 9.0.0).
 *
 * Vibes carry no status, so `applied_filters.status` is always `all`: the field is part of
 * the contract even where the dimension does not exist, and saying `all` is the honest way
 * to report "nothing was hidden here".
 */
export async function listVibes(
  ctx: LocalContext,
  options?: {
    type?: string;
    since?: string;
    areaId?: string | string[];
    limit?: string | number;
    cursor?: string;
  },
): Promise<unknown> {
  const paging = resolvePaging(options);
  const areaScope = await resolveAreaScope(ctx, options?.areaId);
  const statusScope = resolveStatusScope(undefined);

  const types = splitFilter(options?.type);
  const since = options?.since?.trim();

  const rows: Array<Record<string, unknown>> = [];
  const files: Array<{ file: VibeFile; area: AreaFile }> = [];

  for (const slug of areaScope.slugs) {
    const area = await ctx.store.readArea(slug);
    for (const file of await ctx.store.listEntities('vibe', { area: slug })) {
      if (types.length > 0 && !types.includes(file.frontmatter.type)) continue;
      if (since && file.frontmatter.created_at < since) continue;
      files.push({ file, area });
    }
  }

  files.sort((a, b) =>
    byNewest(
      a.file.frontmatter,
      b.file.frontmatter,
      a.file.frontmatter.vibe_number,
      b.file.frontmatter.vibe_number,
    ),
  );

  for (const { file, area } of files) {
    rows.push(vibeListItem(ctx.identity, file.frontmatter, area, file.content.content ?? ''));
  }

  return listEnvelope({
    rows,
    workspace: ctx.workspace,
    offset: paging.offset,
    limit: paging.limit,
    areaOf: rowAreaSlug,
    filters: appliedFilters({
      areas: areaScope.label,
      status: statusScope.label,
      hiddenByStatus: 0,
      limit: paging.limit,
    }),
  });
}

/** `GET /vibes/{id}` — accepts a uuid, `VB-000001` or the bare code. */
export async function getVibe(ctx: LocalContext, id: string): Promise<unknown> {
  const file = await requireVibeFile(ctx, id);
  const area = await ctx.store.readArea(file.area ?? (await requireAreaSlug(ctx)));
  return vibeDetailEnvelope(ctx.identity, file.frontmatter, area, file.content.content ?? '');
}

/** `PATCH /vibes/{id}`. */
export async function updateVibe(
  ctx: LocalContext,
  id: string,
  data: {
    type?: string;
    title?: string;
    content?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<unknown> {
  const file = await requireVibeFile(ctx, id);
  const vibe = file.frontmatter;
  let changed = false;

  if (data.type !== undefined) {
    vibe.type = assertVibeType(data.type);
    changed = true;
  }
  if (data.title !== undefined) {
    vibe.title = data.title;
    changed = true;
  }
  if (data.content !== undefined) {
    file.content.content = data.content;
    changed = true;
  }
  if (data.metadata !== undefined) {
    vibe.metadata = data.metadata;
    changed = true;
  }

  if (!changed) {
    throw validationError(
      'Vibe update',
      'at least one of type, title, content or metadata must be provided.',
    );
  }

  vibe.updated_at = nowIso();
  await ctx.store.writeEntity(file);

  return vibeWriteEnvelope(vibe, 'updated');
}

/**
 * `DELETE /vibes/{id}` — a hard delete of `vibes/VB-….md`.
 *
 * The provider also clears the vibe's orbit links, because nothing else would. Local mode
 * has no orbits at all, so there is no link to clean up here — the file IS the whole vibe.
 *
 * The confirmation belongs to the command layer: an adapter method that asked a question
 * could not be called from `--json` or from a script.
 */
export async function deleteVibe(ctx: LocalContext, id: string): Promise<unknown> {
  const file = await requireVibeFile(ctx, id);
  const vibe = file.frontmatter;
  await ctx.store.deleteEntity(file);

  return {
    data: {
      id: vibe.id,
      display_number: vibe.vibe_number,
      deleted: true,
    },
  };
}

// ── Ideas ───────────────────────────────────────────────────────────────────

/** Resolve an idea by `ID-000001`, the bare code, or its uuid. */
async function requireIdeaFile(ctx: LocalContext, ref: string): Promise<IdeaFile> {
  for (const number of normaliseNumber(ref, 'ID')) {
    const found = await ctx.store.tryReadEntity('idea', number);
    if (found) return found;
  }

  const all = await ctx.store.listEntities('idea');
  const byId = all.find((file) => file.frontmatter.id === ref.trim());
  if (byId) return byId;

  throw new OrbitMapAPIError(
    `Idea \`${ref}\` was not found in this workspace.`,
    'NOT_FOUND',
    404,
  );
}

/** `POST /ideas` envelope. */
function ideaCreateEnvelope(
  idea: IdeaRecord,
  area: AreaRef,
  workspaceId: string,
): { data: Record<string, unknown> } {
  return {
    data: {
      id: idea.id,
      idea_number: stripEntityPrefix(idea.idea_number),
      display_number: idea.idea_number,
      // Since API 10.6.0 the create envelope names where the idea landed: `area_id`/`area`
      // are null for a workspace-level idea, and `workspace_id` is always set.
      area_id: area?.id ?? null,
      area,
      workspace_id: workspaceId,
      title: idea.title,
      status: idea.status,
      priority: idea.priority,
      created: true,
    },
  };
}

/**
 * One row of `GET /ideas` — also the `GET /ideas/{id}` payload.
 *
 * An idea is workspace-level and carries a list of areas; the API still reports a single
 * `area_id`/`area` (the first one it is attached to, `null` when attached to none).
 */
function ideaShape(
  identity: WorkspaceIdentity,
  idea: IdeaRecord,
  content: string,
  area: AreaRef,
): Record<string, unknown> {
  return {
    id: idea.id,
    idea_number: stripEntityPrefix(idea.idea_number),
    display_number: idea.idea_number,
    area_id: area?.id ?? null,
    area,
    title: idea.title,
    content,
    status: idea.status,
    priority: idea.priority,
    mission_id: idea.mission ?? null,
    assigned_user_id: identity.userIdOf(idea.assigned_user),
    assigned_agent_id: identity.agentIdOf(idea.assigned_agent),
    created_by: authorShape(identity, idea.created_by),
    metadata: metadataShape(idea.metadata),
    created_at: idea.created_at,
    updated_at: idea.updated_at,
  };
}

/** `PATCH /ideas/{id}/content` envelope (API 10.14.0) — mirrors `issueContentEnvelope`. */
function ideaContentEnvelope(
  idea: IdeaRecord,
  content: string,
): { data: Record<string, unknown> } {
  return {
    data: {
      idea_id: idea.id,
      display_number: idea.idea_number,
      title: idea.title,
      content,
      priority: idea.priority,
      updated: true,
    },
  };
}

/** `PATCH /ideas/{id}/status` envelope. */
function ideaStatusEnvelope(idea: IdeaRecord): { data: Record<string, unknown> } {
  return {
    data: {
      id: idea.id,
      idea_number: stripEntityPrefix(idea.idea_number),
      display_number: idea.idea_number,
      status: idea.status,
      updated: true,
    },
  };
}

/**
 * `GET /ideas` — workspace level, newest first (API 9.0.0).
 *
 * An idea's area is its first `areas` entry (locally a slug), so the area filter applies to
 * that; an idea with no area is workspace-level and always visible.
 */
export async function listIdeas(
  ctx: LocalContext,
  options?: {
    status?: string;
    priority?: string;
    areaId?: string | string[];
    limit?: string | number;
    cursor?: string;
  },
): Promise<unknown> {
  const paging = resolvePaging(options);
  const areaScope = await resolveAreaScope(ctx, options?.areaId);
  const statusScope = resolveStatusScope(options?.status, DEFAULT_STATUSES.idea);
  const priorities = splitFilter(options?.priority);

  const scoped = (await ctx.store.listEntities('idea')).filter((file) => {
    const area = file.frontmatter.areas?.[0] ?? null;
    return (
      (area === null || areaScope.slugs.includes(area)) &&
      (priorities.length === 0 || priorities.includes(file.frontmatter.priority))
    );
  });

  let hiddenByStatus = 0;
  const filtered = scoped
    .filter((file) => {
      if (keepStatus(statusScope, file.frontmatter.status)) return true;
      hiddenByStatus += 1;
      return false;
    })
    .sort((a, b) =>
      byNewest(
        a.frontmatter,
        b.frontmatter,
        a.frontmatter.idea_number,
        b.frontmatter.idea_number,
      ),
    );

  const resolveAreaRef = areaRefResolver(ctx);
  const rows = await Promise.all(
    filtered.map(async (file) =>
      ideaShape(
        ctx.identity,
        file.frontmatter,
        file.content.content ?? '',
        await resolveAreaRef(file.frontmatter.areas[0] ?? null),
      ),
    ),
  );

  return listEnvelope({
    rows,
    workspace: ctx.workspace,
    offset: paging.offset,
    limit: paging.limit,
    areaOf: rowAreaSlug,
    filters: appliedFilters({
      areas: areaScope.label,
      status: statusScope.label,
      hiddenByStatus,
      limit: paging.limit,
    }),
  });
}

/**
 * `GET /ideas/{id_or_number}` — accepts a uuid, `ID-000001` or the bare code, exactly like
 * the API. There is no `by-number` variant of this route.
 */
export async function getIdea(
  ctx: LocalContext,
  idOrNumber: string,
): Promise<unknown> {
  const file = await requireIdeaFile(ctx, idOrNumber);
  return {
    data: ideaShape(
      ctx.identity,
      file.frontmatter,
      file.content.content ?? '',
      await areaRefResolver(ctx)(file.frontmatter.areas[0] ?? null),
    ),
  };
}

/**
 * `POST /ideas` — workspace-level; the resolved area (if any) is recorded in `areas`.
 *
 * `scope` is the same field the cloud adapter puts in the request body, and it decides the
 * same thing here: `'workspace'` records no area even when the invocation resolved one (the
 * `--workspace` flag from inside an area directory), anything else keeps the default
 * behaviour — the resolved area, or none when the command ran from the workspace root.
 * Local and cloud must agree on where an idea lands, so the flag cannot be honoured in one
 * mode only.
 */
export async function createIdea(
  ctx: LocalContext,
  data: {
    content: string;
    title?: string;
    priority?: string;
    metadata?: Record<string, unknown>;
    scope?: IdeaScope;
  },
): Promise<unknown> {
  const content = (data.content ?? '').trim();
  if (content.length === 0) {
    throw validationError('Idea creation', 'content is required.');
  }

  const priority = assertPriority(data.priority ?? 'medium');
  const now = nowIso();
  const areaSlug = data.scope === 'workspace' ? undefined : ctx.areaSlug;

  const created = await ctx.store.createEntity('idea', (ideaNumber) => ({
    frontmatter: {
      id: newId(),
      idea_number: ideaNumber,
      title: data.title ?? null,
      status: 'pending',
      priority,
      mission: null,
      mission_position: null,
      areas: areaSlug ? [areaSlug] : [],
      orbit: null,
      assigned_agent: null,
      assigned_user: null,
      metadata: data.metadata ?? {},
      created_by: ctx.identity.actor.stamp,
      created_at: now,
      updated_at: now,
    } satisfies IdeaRecord,
    content: { content: content || null },
  }));

  return ideaCreateEnvelope(
    created.frontmatter,
    await areaRefResolver(ctx)(areaSlug ?? null),
    ctx.workspace.workspace_id,
  );
}

/** `PATCH /ideas/{id_or_number}/status`. */
export async function updateIdeaStatus(
  ctx: LocalContext,
  idOrNumber: string,
  data: { status: string },
): Promise<unknown> {
  const file = await requireIdeaFile(ctx, idOrNumber);
  const gate = checkIdeaStatusChange(file.frontmatter.status, data.status);
  if (gate.refused) throw gate.refused;
  file.frontmatter.status = data.status as IdeaRecord['status'];
  file.frontmatter.updated_at = nowIso();
  await ctx.store.writeEntity(file);
  return ideaStatusEnvelope(file.frontmatter);
}

/**
 * `PATCH /ideas/{id_or_number}/content` — title/content/priority, the idea counterpart of
 * {@link editIssueContent}. The idea's STATUS is not reachable from here, exactly as on the
 * provider: it keeps its own endpoint.
 *
 * The "at least one field" guard is repeated here even though the command layer already
 * refuses, for the same reason `editIssueContent` repeats it: the local backend must not
 * silently no-op when called directly.
 */
export async function editIdeaContent(
  ctx: LocalContext,
  idOrNumber: string,
  data: { title?: string; content?: string; priority?: string },
): Promise<unknown> {
  if (data.title === undefined && data.content === undefined && data.priority === undefined) {
    throw validationError(
      'Idea content update',
      'at least one field (title, content, priority) must be provided.',
    );
  }

  const file = await requireIdeaFile(ctx, idOrNumber);
  const idea = file.frontmatter;

  if (data.title !== undefined) idea.title = data.title;
  if (data.priority !== undefined) idea.priority = assertPriority(data.priority);
  if (data.content !== undefined) file.content.content = data.content;

  idea.updated_at = nowIso();
  await ctx.store.writeEntity(file);

  return ideaContentEnvelope(idea, file.content.content ?? '');
}

// ── Internals ───────────────────────────────────────────────────────────────

/** Rules 3 + 4: references must resolve and a direct mission is intent-exclusive. */
async function assertLinks(
  ctx: LocalContext,
  item: { intent: string | null; mission: string | null },
): Promise<void> {
  assertIntentExclusiveMission(item);
  const intents = await ctx.store.listEntities('intent');
  const missions = await ctx.store.listEntities('mission');
  assertReferencesResolve(item, {
    intents: intents.map((entry) => entry.frontmatter.intent_number),
    missions: missions.map((entry) => entry.frontmatter.mission_number),
  });
  const intent = intents.find((entry) => entry.frontmatter.intent_number === item.intent)?.frontmatter;
  if (intent) assertIntentOpen({ number: intent.intent_number, status: intent.status });
}

/** Resolve a task reference to its `TS-…` number; `null` when none was given. */
async function resolveTaskNumber(
  ctx: LocalContext,
  ref?: string | null,
): Promise<string | null> {
  if (ref === undefined || ref === null || ref.trim().length === 0) return null;

  for (const number of normaliseNumber(ref, 'TS')) {
    const task = await ctx.store.tryReadEntity('task', number);
    if (task) return task.frontmatter.task_number;
  }

  const found = await ctx.store.findEntity(ref.trim());
  if (!found || found.kind !== 'task') {
    throw validationError(
      'Reference containment',
      `task \`${ref}\` does not exist in this workspace.`,
    );
  }
  return String(found.frontmatter.task_number);
}

/**
 * Resolve an intent reference to its `IN-…` number; `null` when none was given.
 * Mirrors {@link resolveTaskNumber}: the server accepts a uuid, `IN-abc123` or the bare
 * code for `intent_id`, so the local adapter must resolve the same three forms.
 */
async function resolveIntentNumber(
  ctx: LocalContext,
  ref?: string | null,
): Promise<string | null> {
  if (ref === undefined || ref === null || ref.trim().length === 0) return null;

  for (const number of normaliseNumber(ref, 'IN')) {
    const intent = await ctx.store.tryReadEntity('intent', number);
    if (intent) return intent.frontmatter.intent_number;
  }

  const found = await ctx.store.findEntity(ref.trim());
  if (!found || found.kind !== 'intent') {
    throw validationError(
      'Reference containment',
      `intent \`${ref}\` does not exist in this workspace.`,
    );
  }
  return String(found.frontmatter.intent_number);
}
