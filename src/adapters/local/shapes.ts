/**
 * Envelope builders for local mode.
 *
 * Everything the LocalAdapter returns is produced here, byte-shape-compatible with the
 * Agent API envelopes the golden fixtures in `tests/contract/fixtures/` describe:
 * same field names, same nesting, same enums. Fields the local store cannot know
 * (server-only concepts) are filled with stable placeholders — never omitted.
 *
 * Pure functions only: no file I/O, no validation (that is `rules.ts`).
 */

import { LOCAL_MEMBER_ROLE } from './context.js';
import { LOCAL_CREATED_BY, type WorkspaceIdentity } from './identity.js';
import {
  DESCRIPTION_HEADING_RE,
  ENTRY_HEADING_RE,
  WORK_LOG_HEADING,
  WORK_LOG_HEADING_RE,
  WORK_LOG_NOTE,
} from './markdown-sections.js';
import type {
  AreaFile,
  DocumentRecord,
  IntentRecord,
  IssueRecord,
  MissionRecord,
  TaskRecord,
  WorkspaceFile,
} from './types.js';

// ── Entity numbers ──────────────────────────────────────────────────────────

/**
 * The API splits an entity number into `task_number` (the bare code) and
 * `display_number` (`TS-<code>`); locally we store the prefixed form.
 */
export function stripEntityPrefix(entityNumber: string): string {
  return entityNumber.replace(/^[A-Za-z]{2}-/, '');
}

// ── Identity ────────────────────────────────────────────────────────────────

/**
 * The acting identity, in the `/context` agent shape (files mode: the implicit local
 * agent). The agent block is a bare identity ping (API 10.0.0): it carries no
 * `introduction` field.
 */
export function agentShape(identity: WorkspaceIdentity): {
  id: string;
  name: string;
  slug: string;
  user_id?: number;
} {
  return {
    id: String(identity.actor.id),
    name: identity.actor.name,
    slug: identity.actor.slug,
    // A person acting (a Postgres workspace has no agents): the cloud's agent block has no
    // such field, so it is additive and absent for an agent.
    ...(identity.actor.type === 'user' ? { user_id: Number(identity.actor.id) } : {}),
  };
}

/** Workspace as embedded in `areas` list items. */
export function workspaceShape(workspace: WorkspaceFile): {
  id: string;
  name: string;
  slug: string;
} {
  return {
    id: workspace.workspace_id,
    name: workspace.name,
    slug: workspace.slug,
  };
}

/** Workspace as embedded in the task-detail `area` block (adds `docs_tenant_id`). */
export function workspaceShapeWithTenant(workspace: WorkspaceFile): {
  id: string;
  name: string;
  slug: string;
  docs_tenant_id: null;
} {
  return { ...workspaceShape(workspace), docs_tenant_id: null };
}

// ── Areas ───────────────────────────────────────────────────────────────────

/** Area block of `/context`. */
export function contextAreaShape(area: AreaFile): {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  git_url: string | null;
  default_branch: string;
} {
  return {
    id: area.area_id,
    name: area.name,
    slug: area.slug,
    description: area.description || null,
    git_url: area.git_url ?? null,
    default_branch: area.default_branch,
  };
}

/**
 * The compact `{ id, slug, name }` area reference the API embeds in the rows it returns for
 * area-scoped entities (tasks, issues, ideas, vibes). Alongside it the API always carries a
 * flat `area_id`; the two are redundant on purpose and both are part of the contract.
 */
export function areaRef(area: AreaFile): { id: string; slug: string; name: string } {
  return { id: area.area_id, slug: area.slug, name: area.name };
}

/** One row of the `areas` list. */
export function areaListItem(
  area: AreaFile,
  workspace: WorkspaceFile,
  current: boolean,
): Record<string, unknown> {
  return {
    id: area.area_id,
    name: area.name,
    slug: area.slug,
    description: area.description || null,
    git_url: area.git_url ?? null,
    updated_at: area.updated_at ?? area.created_at,
    role: LOCAL_MEMBER_ROLE,
    workspace: workspaceShape(workspace),
    _current: current,
  };
}

/** `GET /areas` envelope. */
export function areasListEnvelope(
  areas: readonly AreaFile[],
  workspace: WorkspaceFile,
  currentSlug?: string,
): { data: Array<Record<string, unknown>>; meta: { count: number } } {
  const data = areas.map((area) =>
    areaListItem(area, workspace, area.slug === currentSlug),
  );
  return { data, meta: { count: data.length } };
}

/** `POST /areas` envelope (create-area). */
export function areaCreateEnvelope(
  area: AreaFile,
  workspace: WorkspaceFile,
  identity: WorkspaceIdentity,
): { data: Record<string, unknown> } {
  const actorIsAgent = identity.actor.type === 'agent';
  return {
    data: {
      id: area.area_id,
      name: area.name,
      slug: area.slug,
      description: area.description || null,
      git_url: area.git_url ?? null,
      workspace_id: workspace.workspace_id,
      default_branch: area.default_branch,
      created_by_type: identity.actor.type,
      created_by_agent_id: actorIsAgent ? identity.actor.id : null,
      created_at: area.created_at,
      updated_at: area.updated_at ?? area.created_at,
    },
  };
}

/** `GET /areas/{id}/members` envelope — the identity's agents and users (files: `me` + `local-agent`). */
export function areaMembersEnvelope(identity: WorkspaceIdentity): {
  data: {
    agents: Array<Record<string, unknown>>;
    users: Array<Record<string, unknown>>;
  };
  meta: { agents_count: number; users_count: number };
} {
  return {
    data: {
      agents: identity.agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        slug: agent.slug,
        role: LOCAL_MEMBER_ROLE,
      })),
      users: identity.users.map((user) => ({
        id: user.id,
        name: user.name,
        email: user.email,
        role: LOCAL_MEMBER_ROLE,
      })),
    },
    meta: { agents_count: identity.agents.length, users_count: identity.users.length },
  };
}

/** Task counts by status, plus `total` — the `task_stats` block of the overview. */
export function taskStats(tasks: readonly TaskRecord[]): Record<string, number> {
  const stats: Record<string, number> = {
    backlog: 0,
    todo: 0,
    in_progress: 0,
    in_review: 0,
    review_changes: 0,
    done: 0,
    blocked: 0,
    cancelled: 0,
    total: 0,
  };
  for (const task of tasks) {
    if (typeof stats[task.status] === 'number') stats[task.status] += 1;
    stats.total += 1;
  }
  return stats;
}

/** `GET /areas/{id}/overview` envelope. */
export function areaOverviewEnvelope(
  area: AreaFile,
  tasks: readonly TaskRecord[],
): { data: Record<string, unknown> } {
  return {
    data: {
      area: {
        id: area.area_id,
        name: area.name,
        description: area.description || null,
        git_url: area.git_url ?? null,
        default_branch: area.default_branch,
        updated_at: area.updated_at ?? area.created_at,
      },
      task_stats: taskStats(tasks),
    },
  };
}

// ── Documents ───────────────────────────────────────────────────────────────

/** Number of `##` headings in a document body (the API's `sections_count`). */
export function countSections(body: string): number {
  return (body.match(/^##[ \t]+\S/gm) ?? []).length;
}

/** Document entry as embedded in task detail (`workspace_knowledge`). */
export function documentEntry(
  document: DocumentRecord,
  body: string,
): Record<string, unknown> {
  return {
    id: document.id,
    title: document.title,
    context: document.context ?? null,
    slug: document.slug,
    type: document.type,
    version: document.version,
    _shared: false,
    _workspace: true,
    sections_count: countSections(body),
  };
}

// ── TL;DR extraction (API 10.0.0) ───────────────────────────────────────────

/**
 * Maximum length of a best-effort (rule-less) TL;DR, in code points — the same limit the
 * server applies.
 */
const TLDR_MAX_LENGTH = 200;

/**
 * Extract the handle-tier TL;DR from an intent/mission field — a 1:1 port of the
 * server's TL;DR parser, so both adapters summarize identically.
 *
 * An explicit TL;DR is everything before the first `---` rule on its own line. Without
 * a rule, the first paragraph is truncated to {@link TLDR_MAX_LENGTH} code points on a
 * word boundary and flagged as `missing` (the lazy-backfill signal).
 */
export function extractTldr(field: string | null | undefined): {
  tldr: string | null;
  missing: boolean;
} {
  if (field === null || field === undefined || field.trim() === '') {
    return { tldr: null, missing: true };
  }

  const text = field.replace(/\r\n?/g, '\n');

  // Append a newline so a rule on the final line (no trailing newline) still counts as
  // a rule on its own line.
  const rulePos = (text + '\n').indexOf('\n---\n');

  if (rulePos !== -1) {
    const tldr = text.slice(0, rulePos).trim();
    if (tldr === '') {
      // Degenerate: nothing before the rule — no summary to return.
      return { tldr: null, missing: true };
    }
    return { tldr, missing: false };
  }

  const paragraph = (text.split(/\n\s*\n/)[0] ?? '').trim();
  return { tldr: truncateTldr(paragraph), missing: true };
}

/** Truncate to {@link TLDR_MAX_LENGTH} code points on a word boundary, with an ellipsis. */
function truncateTldr(text: string): string {
  const chars = [...text];
  if (chars.length <= TLDR_MAX_LENGTH) return text;

  let cut = chars.slice(0, TLDR_MAX_LENGTH).join('');
  const next = chars[TLDR_MAX_LENGTH]!;

  if (!/\s/u.test(next)) {
    // The cut landed mid-word: back off to the last word boundary.
    const match = /^(.*\S)\s+\S*$/su.exec(cut);
    if (match) cut = match[1]!;
  }

  return cut.replace(/\s+$/u, '') + '…';
}

/**
 * Parse the given raw fields into `*_tldr` keys on the entry, flagging `tldr_missing`
 * when any CONTENT-BEARING field lacks the `---` rule, exactly as the server does.
 * An empty field yields a null TL;DR and no
 * flag: there is nothing to backfill until a gate writes the field.
 */
function withTldrs(
  entry: Record<string, unknown>,
  fields: Record<string, string | null | undefined>,
): Record<string, unknown> {
  let missing = false;

  for (const [key, raw] of Object.entries(fields)) {
    const parsed = extractTldr(raw);
    entry[key] = parsed.tldr;
    if (parsed.missing && parsed.tldr !== null) missing = true;
  }

  if (missing) entry.tldr_missing = true;
  return entry;
}

// ── Context (API 10.0.0 — matching material, not a work queue) ──────────────

/**
 * Per-list cap for the capped intent lists, and how many upcoming missions ride along
 * after the active one — the server's own numbers.
 */
const CONTEXT_INTENT_LIST_CAP = 10;
const CONTEXT_NEXT_MISSIONS_CAP = 2;

/**
 * `meta.more` — one entry per handle type, how to fetch deeper. The server carries the same
 * text verbatim; do not paraphrase.
 */
export const CONTEXT_MORE: Readonly<Record<string, string>> = {
  intent: 'intent show IN-x · tasks --intent IN-x',
  mission: 'mission show MS-x · tasks --mission MS-x',
  task: 'task show TS-x',
  document: 'doc <slug>',
};

/** An intent as the store hands it out: frontmatter + its content (`outcome`). */
export interface IntentFileLike {
  frontmatter: IntentRecord;
  content: { outcome: string | null };
}

/**
 * The missions worth matching against: the active one, the latest closed one (recency
 * of outcome context) and the next {@link CONTEXT_NEXT_MISSIONS_CAP} in manual order —
 * the server's mission selection, over local records.
 */
export function selectContextMissions(
  missions: readonly MissionRecord[],
): MissionRecord[] {
  const bySort = (a: MissionRecord, b: MissionRecord): number =>
    a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at);

  const active =
    [...missions].filter((m) => m.status === 'active').sort(bySort)[0] ?? null;

  const previous =
    [...missions]
      .filter((m) => m.status === 'completed' || m.status === 'cancelled')
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0] ?? null;

  const next = [...missions]
    .filter(
      (m) => m.status === 'new' && (!active || m.sort_order >= active.sort_order),
    )
    .sort(bySort)
    .slice(0, CONTEXT_NEXT_MISSIONS_CAP);

  const selected: MissionRecord[] = [];
  for (const mission of [active, previous, ...next]) {
    if (mission && !selected.some((m) => m.id === mission.id)) selected.push(mission);
  }
  return selected;
}

/**
 * The deduped union of the provider's four mechanical intent lists, over local files.
 * Deliberately NO status filter anywhere — a closed intent is valid matching context.
 *
 * Two local substitutions, both because the file store lacks a dimension the server has:
 *
 * - Lists (b) "what this agent touched last" and (d) "what anyone moved recently" are
 *   the same list here: intents carry no work-log tail locally (only tasks have a
 *   `## Work Log`) and there is exactly one agent, so `updated_at` DESC is
 *   the closest analogue of both recency signals.
 * - List (c), the backlog head, orders by `created_at` (creation order): local
 *   intents have no manual `sort_order`, and their codes are random.
 */
/**
 * Oldest first. Entity codes are random, so creation order comes from
 * `created_at`; the number only breaks ties within the same second, so the order is stable.
 */
export function oldestFirst(
  a: { created_at?: string },
  b: { created_at?: string },
  numberA: string,
  numberB: string,
): number {
  const createdA = a.created_at ?? '';
  const createdB = b.created_at ?? '';
  if (createdA !== createdB) return createdA < createdB ? -1 : 1;
  return numberA.localeCompare(numberB);
}

export function selectContextIntents(
  intents: readonly IntentFileLike[],
  missionNumbers: readonly string[],
): IntentFileLike[] {
  // (a) Intents of the selected missions — uncapped: these ARE the likeliest matches.
  const missionIntents = [...intents]
    .filter((file) => missionNumbers.includes(file.frontmatter.mission ?? ''))
    .sort((a, b) =>
      oldestFirst(
        a.frontmatter,
        b.frontmatter,
        a.frontmatter.intent_number,
        b.frontmatter.intent_number,
      ),
    );

  // (b) + (d) — recency, one list locally (see the doc block).
  const recent = [...intents]
    .sort((a, b) => b.frontmatter.updated_at.localeCompare(a.frontmatter.updated_at))
    .slice(0, CONTEXT_INTENT_LIST_CAP);

  // (c) The top of the backlog in creation order.
  const backlog = [...intents]
    .sort((a, b) =>
      oldestFirst(
        a.frontmatter,
        b.frontmatter,
        a.frontmatter.intent_number,
        b.frontmatter.intent_number,
      ),
    )
    .slice(0, CONTEXT_INTENT_LIST_CAP);

  const union: IntentFileLike[] = [];
  for (const file of [...missionIntents, ...recent, ...backlog]) {
    if (!union.some((f) => f.frontmatter.id === file.frontmatter.id)) union.push(file);
  }
  return union;
}

/** One `missions[]` entry: handle + outcome TL;DR. */
export function contextMissionEntry(mission: MissionRecord): Record<string, unknown> {
  return withTldrs(
    {
      number: mission.mission_number,
      name: mission.name,
      status: mission.status,
    },
    { outcome_tldr: mission.outcome },
  );
}

/**
 * One `intents[]` entry: handle, mission, areas and the three TL;DRs. `areas` is the
 * caller-resolved slug list — declared (`frontmatter.areas`) beats task-derived, both
 * computed by the adapter, exactly like the provider's declared-over-derived rule.
 */
export function contextIntentEntry(
  file: IntentFileLike,
  areas: readonly string[],
): Record<string, unknown> {
  const intent = file.frontmatter;
  return withTldrs(
    {
      number: intent.intent_number,
      name: intent.name,
      status: intent.status,
      mission: intent.mission ?? null,
      areas: [...new Set(areas)].sort(),
    },
    {
      outcome_tldr: file.content.outcome ?? '',
      design_tldr: intent.design,
      plan_tldr: intent.plan,
    },
  );
}

/**
 * `workitems[]` — standalone mission work only: tasks and issues hanging directly off
 * a mission (`mission` set, `intent` null), never subtasks. Intent-linked work is
 * deliberately absent — it is reached through its intent on demand.
 */
export function contextWorkitemEntries(
  tasks: ReadonlyArray<{ frontmatter: TaskRecord; area: string | null }>,
  issues: ReadonlyArray<{ frontmatter: IssueRecord }>,
): Array<Record<string, unknown>> {
  const byCreation = (
    a: { created_at: string; number: string },
    b: { created_at: string; number: string },
  ): number => a.created_at.localeCompare(b.created_at) || a.number.localeCompare(b.number);

  const taskEntries = tasks
    .filter(
      (file) =>
        file.frontmatter.mission !== null &&
        file.frontmatter.intent === null &&
        file.frontmatter.parent_task === null,
    )
    .map((file) => ({
      created_at: file.frontmatter.created_at,
      number: file.frontmatter.task_number,
      entry: {
        number: file.frontmatter.task_number,
        title: file.frontmatter.title,
        status: file.frontmatter.status,
        area: file.area,
        mission: file.frontmatter.mission,
      },
    }));

  const issueEntries = issues
    .filter(
      (file) => file.frontmatter.mission !== null && file.frontmatter.intent === null,
    )
    .map((file) => ({
      created_at: file.frontmatter.created_at,
      number: file.frontmatter.issue_number,
      entry: {
        number: file.frontmatter.issue_number,
        title: file.frontmatter.title,
        status: file.frontmatter.status,
        area: file.frontmatter.area,
        mission: file.frontmatter.mission,
      },
    }));

  return [
    ...taskEntries.sort(byCreation),
    ...issueEntries.sort(byCreation),
  ].map((item) => item.entry);
}

/**
 * `documents[]` metadata entry. `when_to_use` is the `context` column renamed on the
 * wire (API 10.0.0); `scope` is always `workspace` locally — local documents belong to
 * the workspace, never to one area.
 */
export function contextDocumentEntry(document: DocumentRecord): Record<string, unknown> {
  return {
    slug: document.slug,
    title: document.title,
    when_to_use: document.context ?? null,
    scope: 'workspace',
  };
}

export interface ContextInput {
  identity: WorkspaceIdentity;
  workspace: WorkspaceFile;
  /** The resolved context area — its presence selects the area branch of the response. */
  area?: AreaFile;
  missions: Array<Record<string, unknown>>;
  intents: Array<Record<string, unknown>>;
  workitems: Array<Record<string, unknown>>;
  /** Every area of the workspace (the local "reach"), already ordered by name. */
  areas: readonly AreaFile[];
  documents: Array<Record<string, unknown>>;
}

/**
 * `GET /context` envelope (API 10.0.0). Identity first — `agent`, then `area` (area
 * branch) or `workspace` (workspace branch) — followed by the matching material:
 * missions, intents, workitems, areas, documents metadata and `meta.more`.
 */
export function contextEnvelope(input: ContextInput): {
  data: Record<string, unknown>;
} {
  return {
    data: {
      agent: agentShape(input.identity),
      ...(input.area
        ? { area: contextAreaShape(input.area) }
        : { workspace: workspaceShape(input.workspace) }),
      missions: input.missions,
      intents: input.intents,
      workitems: input.workitems,
      areas: input.areas.map((area) => ({
        slug: area.slug,
        name: area.name,
        description: area.description || null,
        default_branch: area.default_branch,
        git_url: area.git_url ?? null,
      })),
      documents: input.documents,
      meta: { more: { ...CONTEXT_MORE } },
    },
  };
}

// ── Lists (Agent API 9.0.0) ─────────────────────────────────────────────────

/**
 * Rows per page when the caller named no `--limit`, and the ceiling one may ask for.
 * Both are the API's own numbers (`LIMIT_HELP`: "Rows per page (default 30, max 100)"),
 * reimplemented here because in local mode there is no server to apply them.
 */
export const DEFAULT_LIST_LIMIT = 30;
export const MAX_LIST_LIMIT = 100;

/** One area's contribution to a page: what it showed, and what it holds. */
export interface PerAreaCount {
  slug: string | null;
  shown: number;
  total: number;
}

/**
 * `meta.applied_filters` — the caller's question, echoed back.
 *
 * ALWAYS present and ALWAYS complete: a short list must never be ambiguous between
 * "nothing exists" and "you did not ask for it". `null` means the dimension
 * does not apply to this list (intents and missions have no area; only tasks have an
 * assignee), never "no filter" — that is spelled `all` / `any`.
 */
export interface AppliedListFilters {
  areas: string | null;
  status: string | null;
  hidden_by_status: number;
  assignee: string | null;
  intent: string | null;
  mission: string | null;
  limit: number;
}

/** The list envelope every local list answers with. */
export interface ListEnvelope {
  data: Array<Record<string, unknown>>;
  meta: Record<string, unknown>;
}

export interface ListEnvelopeInput {
  /** Every row matching every filter, in list order — BEFORE paging. */
  rows: ReadonlyArray<Record<string, unknown>>;
  workspace: WorkspaceFile;
  /** Where this page starts (decoded from `cursor`). */
  offset: number;
  /** Rows in this page. */
  limit: number;
  filters: AppliedListFilters;
  /**
   * How to read a row's area slug for `per_area`. Omit for a list with no area dimension
   * (intents, missions, and local documents, which are workspace-scoped): `per_area`
   * is then `[]`, exactly as the provider answers for `/intents` and `/missions`.
   */
  areaOf?: (row: Record<string, unknown>) => string | null;
}

/** `{ id, slug, name }` of the workspace, as `meta.workspace` carries it. */
function metaWorkspace(workspace: WorkspaceFile): Record<string, unknown> {
  return { id: workspace.workspace_id, slug: workspace.slug, name: workspace.name };
}

/**
 * The 9.0.0 list envelope, built once for every local list.
 *
 * Paging is a plain offset encoded as the opaque `next_cursor` (local mode has no keyset
 * to page on, and the cursor is documented as opaque). `total` counts everything the
 * filters matched, so the truncation line and `--all` behave exactly as they do against
 * the API; `per_area` splits that total per area and reports how much of each is on THIS
 * page.
 */
export function listEnvelope(input: ListEnvelopeInput): ListEnvelope {
  const { rows, offset, limit } = input;
  const page = rows.slice(offset, offset + limit);
  const nextOffset = offset + limit;

  return {
    data: [...page],
    meta: {
      count: page.length,
      total: rows.length,
      next_cursor: nextOffset < rows.length ? String(nextOffset) : null,
      per_area: input.areaOf ? perAreaCounts(rows, page, input.areaOf) : [],
      applied_filters: { ...input.filters },
      // Local lists always span the workspace — there is no other reach to have.
      scope: 'workspace',
      workspace: metaWorkspace(input.workspace),
    },
  };
}

/** `shown` from the page, `total` from everything the filters matched, in first-seen order. */
function perAreaCounts(
  rows: ReadonlyArray<Record<string, unknown>>,
  page: ReadonlyArray<Record<string, unknown>>,
  areaOf: (row: Record<string, unknown>) => string | null,
): PerAreaCount[] {
  const shown = new Map<string | null, number>();
  for (const row of page) {
    const slug = areaOf(row);
    shown.set(slug, (shown.get(slug) ?? 0) + 1);
  }

  const counts: PerAreaCount[] = [];
  const index = new Map<string | null, PerAreaCount>();
  for (const row of rows) {
    const slug = areaOf(row);
    let entry = index.get(slug);
    if (!entry) {
      entry = { slug, shown: shown.get(slug) ?? 0, total: 0 };
      index.set(slug, entry);
      counts.push(entry);
    }
    entry.total += 1;
  }
  return counts;
}

/** The area slug an area-scoped row carries in its `area` block, or `null`. */
export function rowAreaSlug(row: Record<string, unknown>): string | null {
  const area = row['area'];
  if (area === null || typeof area !== 'object') return null;
  const slug = (area as Record<string, unknown>)['slug'];
  return typeof slug === 'string' ? slug : null;
}

// ── Tasks ───────────────────────────────────────────────────────────────────

/**
 * One row of `GET /tasks`.
 *
 * Every row carries its `area` (API 9.0.0) — the list spans the whole workspace, so
 * "which area is this?" has to be answerable from the row — plus `agent_id` and
 * `assigned_user_id`: the list is not limited to the caller, so "mine, someone else's, or free"
 * has to be answerable from the row too.
 */
export function taskListItem(
  task: TaskRecord,
  description: string | null,
  area: AreaFile,
  identity: WorkspaceIdentity,
): Record<string, unknown> {
  return {
    area: areaRef(area),
    id: task.id,
    title: task.title,
    description,
    status: task.status,
    priority: task.priority,
    delivery_status: task.delivery_status ?? null,
    branch_name: task.branch_name ?? null,
    sort_order: task.sort_order ?? 0,
    estimated_effort: task.estimated_effort ?? null,
    created_at: task.created_at,
    updated_at: task.updated_at,
    task_number: stripEntityPrefix(task.task_number),
    display_number: task.task_number,
    orbit_id: null,
    orbit_name: null,
    orbit_slug: null,
    intent_id: task.intent ?? null,
    mission_id: task.mission ?? null,
    agent_id: identity.agentIdOf(task.assigned_agent),
    assigned_user_id: identity.userIdOf(task.assigned_user),
    blocked_by: [...(task.depends_on ?? [])],
  };
}

/**
 * `GET /tasks` envelope — {@link listEnvelope} with the task defaults, kept as a named
 * builder because `tasks.ts` is the only caller that needs no extra arguments.
 */
export function tasksListEnvelope(input: ListEnvelopeInput): ListEnvelope {
  return listEnvelope(input);
}

/**
 * The `task` block of the task-detail envelope.
 *
 * `logCount` feeds the freshness pair's second half (API 10.1.0): `last_log_id` is the
 * id of the newest `logs[]` entry, whose ids are `<task_number>-log-<n>` (see
 * {@link workLogEntryShape}) — so the newest is simply `-log-<logCount>`, or `null`
 * when the task has no log yet.
 */
export function taskShape(
  task: TaskRecord,
  area: AreaFile,
  description: string | null,
  identity: WorkspaceIdentity,
  logCount = 0,
): Record<string, unknown> {
  return {
    id: task.id,
    area_id: area.area_id,
    orbit_id: null,
    orbit_name: null,
    orbit_slug: null,
    intent_id: task.intent ?? null,
    mission_id: task.mission ?? null,
    parent_task_id: task.parent_task ?? null,
    agent_id: identity.agentIdOf(task.assigned_agent),
    assigned_user_id: identity.userIdOf(task.assigned_user),
    title: task.title,
    description,
    status: task.status,
    priority: task.priority,
    delivery_status: task.delivery_status ?? null,
    agent_instructions: task.agent_instructions ?? null,
    branch_name: task.branch_name ?? null,
    sort_order: task.sort_order ?? 0,
    estimated_effort: task.estimated_effort ?? null,
    created_at: task.created_at,
    updated_at: task.updated_at,
    last_log_id: logCount > 0 ? `${task.task_number}-log-${logCount}` : null,
    task_number: stripEntityPrefix(task.task_number),
    display_number: task.task_number,
  };
}

/** Compact task shape used for subtasks and dependency references. */
export function taskSummary(task: TaskRecord): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    sort_order: task.sort_order ?? 0,
    task_number: stripEntityPrefix(task.task_number),
    display_number: task.task_number,
  };
}

export interface TaskDetailInput {
  identity: WorkspaceIdentity;
  task: TaskRecord;
  area: AreaFile;
  workspace: WorkspaceFile;
  description: string | null;
  logs: readonly WorkLogEntry[];
  subtasks: readonly TaskRecord[];
  dependsOn: readonly TaskRecord[];
  blocks: readonly TaskRecord[];
  related: readonly TaskRecord[];
  documents?: readonly Record<string, unknown>[];
}

/** `data` of `GET /tasks/{id}` — also the payload `start` returns. */
export function taskDetailData(input: TaskDetailInput): Record<string, unknown> {
  return {
    task: taskShape(input.task, input.area, input.description, input.identity, input.logs.length),
    logs: input.logs.map((entry, index) => workLogEntryShape(entry, input.task, index)),
    subtasks: input.subtasks.map(taskSummary),
    area: {
      name: input.area.name,
      git_url: input.area.git_url ?? null,
      default_branch: input.area.default_branch,
      agent_instructions_template: input.area.agent_instructions_template ?? null,
      workspace: workspaceShapeWithTenant(input.workspace),
    },
    dependencies: {
      depends_on: input.dependsOn.map(taskSummary),
      blocks: input.blocks.map(taskSummary),
      related: input.related.map(taskSummary),
    },
    available_docs: [],
    workspace_knowledge: [...(input.documents ?? [])],
    orbit_docs: [],
  };
}

/** `GET /tasks/{id}` envelope. */
export function taskDetailEnvelope(input: TaskDetailInput): {
  data: Record<string, unknown>;
} {
  return { data: taskDetailData(input) };
}

/** `POST /tasks` envelope. */
export function taskCreateEnvelope(
  task: TaskRecord,
  area: AreaFile,
  identity: WorkspaceIdentity,
  options: { sourceIssueNumber?: string | null; sourceIssueWarning?: string } = {},
): { data: Record<string, unknown> } {
  return {
    data: {
      task_id: task.id,
      area_id: area.area_id,
      title: task.title,
      status: task.status,
      priority: task.priority,
      task_number: stripEntityPrefix(task.task_number),
      display_number: task.task_number,
      agent_id: identity.agentIdOf(task.assigned_agent),
      intent_id: task.intent ?? null,
      created: true,
      source_issue_linked: Boolean(options.sourceIssueNumber),
      source_issue_number: options.sourceIssueNumber ?? null,
      ...(options.sourceIssueWarning ? { source_issue_warning: options.sourceIssueWarning } : {}),
    },
  };
}

/** `PATCH /tasks/{id}/status` envelope. */
export function taskStatusEnvelope(task: TaskRecord): {
  data: Record<string, unknown>;
} {
  return {
    data: {
      task_id: task.id,
      status: task.status,
      delivery_status: task.delivery_status ?? null,
      updated: true,
    },
  };
}

/** `POST /tasks/{id}/subtasks` envelope. */
export function subtasksEnvelope(
  parent: TaskRecord,
  subtasks: readonly TaskRecord[],
  identity: WorkspaceIdentity,
): { data: Record<string, unknown> } {
  return {
    data: {
      parent_task_id: parent.id,
      created_subtasks: subtasks.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        agent_id: identity.agentIdOf(task.assigned_agent),
        sort_order: task.sort_order ?? 0,
        task_number: stripEntityPrefix(task.task_number),
        display_number: task.task_number,
      })),
    },
  };
}

/**
 * `PATCH /tasks/{id}/content` envelope — flat, exactly as the provider answers it
 * (golden `task-edit-content`, API 10.14.0): the six editable fields plus `updated`.
 */
export function taskContentEnvelope(
  task: TaskRecord,
  description: string | null,
): { data: Record<string, unknown> } {
  return {
    data: {
      task_id: task.id,
      title: task.title,
      description,
      agent_instructions: task.agent_instructions ?? null,
      priority: task.priority,
      estimated_effort: task.estimated_effort ?? null,
      branch_name: task.branch_name ?? null,
      updated: true,
    },
  };
}

/** `POST /tasks/{id}/assign` envelope. */
export function assignTaskEnvelope(
  task: TaskRecord,
  identity: WorkspaceIdentity,
): { data: Record<string, unknown> } {
  const isUser = Boolean(task.assigned_user);
  return {
    data: {
      task_id: task.id,
      agent_id: isUser ? null : identity.agentIdOf(task.assigned_agent),
      agent_name: isUser ? null : identity.agentNameOf(task.assigned_agent),
      user_id: identity.userIdOf(task.assigned_user),
      user_name: identity.userNameOf(task.assigned_user),
      assigned: true,
    },
  };
}

/** `POST /assign` (generic item assignment) envelope. */
export function assignItemEnvelope(
  id: string,
  assignedAgent: string | null,
  assignedUser: string | null,
  identity: WorkspaceIdentity,
): { data: Record<string, unknown> } {
  return {
    data: {
      id,
      assigned_agent_id: assignedAgent,
      assigned_user_id: identity.userIdOf(assignedUser),
      assigned: true,
    },
  };
}

/** `POST /tasks/{id}/dependencies` envelope. */
export function dependencyAddEnvelope(
  task: TaskRecord,
  target: TaskRecord,
  type: string,
  note: string | null,
): { data: Record<string, unknown> } {
  return {
    data: {
      task_id: task.id,
      target_task_id: target.id,
      type,
      note,
      created: true,
    },
  };
}

/** `DELETE /tasks/{id}/dependencies/{target}` envelope. */
export function dependencyRemoveEnvelope(
  task: TaskRecord,
  target: TaskRecord,
  type: string,
): { data: Record<string, unknown> } {
  return {
    data: {
      task_id: task.id,
      target_task_id: target.id,
      type,
      removed: true,
    },
  };
}

/** `POST /tasks/{id}/logs` envelope. */
export function logWorkEnvelope(
  logId: string,
  task: TaskRecord,
  type: string,
): { data: Record<string, unknown> } {
  return {
    data: {
      log_id: logId,
      task_id: task.id,
      type,
      logged: true,
    },
  };
}

// ── Task body: `## Description` + `## Work Log` ─────────────────────────────

/** One parsed `### <iso> · <type> · <author>` work-log entry. */
export interface WorkLogEntry {
  created_at: string;
  type: string;
  author: string;
  content: string;
  /** The author's name and the agent tool they used, when the store records them (Postgres). */
  author_name?: string;
  client?: string;
  /** `--meta` payload; absent when the entry carries none. */
  metadata?: Record<string, unknown>;
}

/**
 * Metadata rides in the entry as ONE trailing HTML comment line. An older CLI (0.20.1)
 * parses an entry as "everything under the heading", so it keeps the comment as part of
 * the content instead of failing — and Markdown renderers hide it. `<` and `>` are
 * escaped inside the JSON so the payload can never close the comment early.
 */
const METADATA_LINE_RE = /^<!-- orbitmap:metadata (\{.*\}) -->$/;

function encodeMetadataLine(metadata: Record<string, unknown>): string {
  const json = JSON.stringify(metadata).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `<!-- orbitmap:metadata ${json} -->`;
}

/** Split a trailing metadata comment off an entry's raw content. */
function extractMetadata(raw: string): { content: string; metadata?: Record<string, unknown> } {
  const lines = raw.split('\n');
  const last = lines[lines.length - 1]?.trim() ?? '';
  const match = METADATA_LINE_RE.exec(last);
  if (!match) return { content: raw };
  try {
    const parsed: unknown = JSON.parse(match[1]!);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { content: raw };
    }
    return { content: trimBlock(lines.slice(0, -1).join('\n')), metadata: parsed as Record<string, unknown> };
  } catch {
    return { content: raw };
  }
}

/**
 * Split a task body into its description text and the *raw* work-log section
 * (starting at the `## Work Log` heading). The work-log slice is returned verbatim so
 * rewrites never reflow existing entries.
 */
export function splitTaskBody(body: string): {
  description: string;
  workLog: string;
} {
  const lines = body.split(/\r?\n/);
  const workLogIndex = lines.findIndex((line) => WORK_LOG_HEADING_RE.test(line));

  const head = workLogIndex === -1 ? lines : lines.slice(0, workLogIndex);
  const workLog = workLogIndex === -1 ? '' : lines.slice(workLogIndex).join('\n');

  const descriptionStart = head.findIndex((line) => DESCRIPTION_HEADING_RE.test(line));
  const descriptionLines =
    descriptionStart === -1 ? head : head.slice(descriptionStart + 1);

  return { description: trimBlock(descriptionLines.join('\n')), workLog };
}

/** Parse the `## Work Log` section into entries, oldest first. */
export function parseWorkLog(body: string): WorkLogEntry[] {
  const { workLog } = splitTaskBody(body);
  if (workLog.length === 0) return [];

  const entries: WorkLogEntry[] = [];
  let current: WorkLogEntry | undefined;
  let buffer: string[] = [];

  const flush = (): void => {
    if (current) {
      const { content, metadata } = extractMetadata(trimBlock(buffer.join('\n')));
      current.content = content;
      if (metadata) current.metadata = metadata;
      entries.push(current);
    }
    buffer = [];
  };

  for (const line of workLog.split(/\r?\n/)) {
    const heading = ENTRY_HEADING_RE.exec(line);
    if (heading) {
      flush();
      current = parseEntryHeading(heading[1] ?? '');
      continue;
    }
    if (current) buffer.push(line);
  }
  flush();

  return entries;
}

function parseEntryHeading(heading: string): WorkLogEntry {
  const parts = heading
    .split('·')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return {
    created_at: parts[0] ?? '',
    type: parts[1] ?? 'note',
    author: parts[2] ?? LOCAL_CREATED_BY,
    content: '',
  };
}

/**
 * Append one work-log entry. The existing body — including every earlier entry — is
 * copied verbatim; only new bytes are added at the end (append-only).
 */
export function appendWorkLogEntry(body: string, entry: WorkLogEntry): string {
  let next = body.replace(/\s+$/, '');
  if (!next.split(/\r?\n/).some((line) => WORK_LOG_HEADING_RE.test(line))) {
    next += `${next.length > 0 ? '\n\n' : ''}${WORK_LOG_HEADING}\n\n${WORK_LOG_NOTE}`;
  }
  const heading = `### ${entry.created_at} · ${entry.type} · ${entry.author}`;
  const metadata =
    entry.metadata && Object.keys(entry.metadata).length > 0
      ? `\n${encodeMetadataLine(entry.metadata)}`
      : '';
  return `${next}\n\n${heading}\n\n${entry.content.trim()}${metadata}`;
}

/** `author_name` / `client` when the store knows who wrote the entry and with which tool. */
function writerFields(entry: WorkLogEntry): Record<string, unknown> {
  return entry.author_name === undefined ? {} : { author_name: entry.author_name, client: entry.client ?? null };
}

/** Work-log entry in the API's `logs[]` shape. */
export function workLogEntryShape(
  entry: WorkLogEntry,
  task: TaskRecord,
  index: number,
): Record<string, unknown> {
  return {
    id: `${task.task_number}-log-${index + 1}`,
    type: entry.type,
    content: entry.content,
    metadata: entry.metadata ?? {},
    created_at: entry.created_at,
    author: entry.author,
    ...writerFields(entry),
  };
}

/**
 * Work-log entry on an intent, mission or issue, in the API's `work_logs[]` shape. Empty
 * metadata is `[]` there (an empty array, not `{}`), as in the golden `issue-show` fixture.
 */
export function itemWorkLogShape(
  entry: WorkLogEntry,
  ref: string,
  index: number,
): Record<string, unknown> {
  return {
    id: `${ref}-log-${index + 1}`,
    type: entry.type,
    content: entry.content,
    metadata: entry.metadata ?? [],
    created_at: entry.created_at,
    author: entry.author,
    ...writerFields(entry),
  };
}

function trimBlock(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');
}

// ── Prompts ─────────────────────────────────────────────────────────────────

/** `GET /prompts/work-on-next-task` envelope, built from local records. */
export function workPromptEnvelope(
  area: AreaFile,
  task: TaskRecord | null,
  description: string | null,
  identity: WorkspaceIdentity,
): { data: { content: string; has_task: boolean } } {
  const header = `You are **${identity.actor.name}** working on area **${area.name}**.`;

  if (!task) {
    return {
      data: {
        content: `${header}\n\nNo pending tasks. All done!`,
        has_task: false,
      },
    };
  }

  const content =
    `${header}\n\n` +
    `## Next task: ${task.title}\n` +
    `**ID:** ${task.task_number}\n` +
    `**Priority:** ${task.priority}\n\n` +
    `### Description\n${description ?? '(no description)'}\n\n` +
    '### Steps\n' +
    `1. Run \`orbitmap start ${task.task_number}\` to begin\n` +
    '2. Create the git branch locally\n' +
    '3. Read relevant documentation\n' +
    '4. Implement the task\n' +
    `5. Log your progress with \`orbitmap log ${task.task_number} "…" --type code_change\`\n` +
    `6. When done, run \`orbitmap status ${task.task_number} in_review\`\n`;

  return { data: { content, has_task: true } };
}

/** `GET /prompts/import-docs` envelope. */
export function importDocsPromptEnvelope(
  area: AreaFile,
  identity: WorkspaceIdentity,
): {
  data: { content: string };
} {
  const content =
    `You are **${identity.actor.name}** on area **${area.name}**.\n\n` +
    '## Task: Import documentation\n\n' +
    'Please import Markdown files from the local `docs/` directory into OrbitMap.\n\n' +
    'For each `.md` file:\n' +
    '1. Read its content\n' +
    '2. Determine the document type (spec, architecture, api, guide, decision, changelog, other)\n' +
    '3. Run `orbitmap doc-import <file> --title "…" --type <type>` for each file\n' +
    '4. Report which files were imported successfully\n';

  return { data: { content } };
}

// ── Planning helpers shared with sibling modules ────────────────────────────

/** The active mission of the workspace, or `null`. */
export function findActiveMission(
  missions: readonly MissionRecord[],
): MissionRecord | null {
  return missions.find((mission) => mission.status === 'active') ?? null;
}

/** Intent numbers, for reference validation (rules.ts rule 3). */
export function intentNumbers(intents: readonly IntentRecord[]): string[] {
  return intents.map((intent) => intent.intent_number);
}

/** Mission numbers, for reference validation (rules.ts rule 3). */
export function missionNumbers(missions: readonly MissionRecord[]): string[] {
  return missions.map((mission) => mission.mission_number);
}
