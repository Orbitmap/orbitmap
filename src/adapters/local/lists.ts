/**
 * The filter / scope / paging half of a local list (Agent API 9.0.0).
 *
 * `shapes.ts` builds the envelope; this module works out what goes into it. It exists
 * because every local list has to answer the same four questions the API answers, and
 * answering them differently per entity is exactly how the two modes would drift apart:
 *
 * - **which areas** — every area of the workspace, unless the caller NAMED some. A
 *   directory-derived area must never narrow a list (it would hide rows the caller never
 *   asked to hide); only `--area` / `ORBITMAP_AREA` do, and they arrive as
 *   {@link LocalContext.areaFilter}.
 * - **which statuses** — each list has a default set (`todo,in_progress`, `open,investigating`,
 *   …) and `--status all` clears it. Local mode has no server to apply those defaults, so it
 *   applies them here, and reports how many rows they hid.
 * - **who holds it** — `--agent` / `--unassigned`, which locally can only ever mean the one
 *   implicit agent.
 * - **how much** — `--limit` (default 30, max 100) and an offset encoded as the opaque
 *   `cursor`, so `--all` can page through a local workspace exactly as it pages the API.
 *
 * A filter that cannot mean anything locally is REJECTED (`--orbit`), never dropped on the
 * floor: a silent no-op tells the agent it asked something it did not ask.
 */

import { OrbitMapAPIError } from '../../errors.js';
import {
  notSupported,
  orbitsNotSupported,
  type LocalContext,
} from './context.js';
import type { WorkspaceIdentity } from './identity.js';
import { validationError } from './rules.js';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  type AppliedListFilters,
} from './shapes.js';
import { ENTITY_PREFIXES, type EntityKind } from './types.js';

/** Default statuses each list applies when the caller named none (`src/list-options.ts`). */
export const DEFAULT_STATUSES = {
  task: ['todo', 'in_progress'],
  issue: ['open', 'investigating'],
  idea: ['pending', 'accepted'],
  intent: ['new', 'design', 'plan', 'build', 'in_review'],
  mission: ['new', 'active'],
  document: ['published'],
} as const;

/** The one spelling of "do not filter by status", accepted by every list since 9.0.0. */
const ALL_STATUSES = 'all';

// ── Paging ──────────────────────────────────────────────────────────────────

export interface ListPaging {
  /** First row of this page — decoded from `cursor`. */
  offset: number;
  /** Rows per page, already clamped to {@link MAX_LIST_LIMIT}. */
  limit: number;
}

/**
 * `--limit` and the opaque `cursor`.
 *
 * The limit is clamped rather than rejected (the help text promises "default 30, max 100",
 * so a bigger number is a request for the maximum). A cursor is opaque to the caller but not
 * arbitrary: one this adapter did not issue is a hard error, because silently restarting at
 * page 1 would make `--all` loop over the first page forever.
 */
export function resolvePaging(options?: {
  limit?: string | number;
  cursor?: string;
}): ListPaging {
  return { offset: decodeCursor(options?.cursor), limit: clampLimit(options?.limit) };
}

function clampLimit(limit?: string | number): number {
  if (limit === undefined || limit === null || limit === '') return DEFAULT_LIST_LIMIT;
  const parsed = typeof limit === 'number' ? limit : Number.parseInt(limit, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LIST_LIMIT;
  return Math.min(Math.trunc(parsed), MAX_LIST_LIMIT);
}

function decodeCursor(cursor?: string): number {
  const trimmed = (cursor ?? '').trim();
  if (trimmed === '') return 0;

  const parsed = Number.parseInt(trimmed, 10);
  if (!/^\d+$/.test(trimmed) || !Number.isFinite(parsed)) {
    throw validationError(
      'List paging',
      `\`${cursor}\` is not a cursor this workspace issued — pass back \`meta.next_cursor\` ` +
        'verbatim, or omit it to start from the first page.',
    );
  }
  return parsed;
}

// ── Areas ───────────────────────────────────────────────────────────────────

export interface AreaScope {
  /** The area slugs this list spans, in workspace order. */
  slugs: string[];
  /** `applied_filters.areas`. */
  label: string;
  /** The caller named areas explicitly (even when they cover the whole workspace). */
  narrowed: boolean;
}

/**
 * Which areas the list spans.
 *
 * Local files have no `agent_area_exclusions` and no workspace ceiling, so the reach IS the
 * workspace: every `areas/<slug>/` directory. The context area (the directory you are
 * standing in) deliberately plays no part — it is the write target and the single-read
 * context, never a list filter.
 *
 * A filter that names every area of the workspace hid nothing, so it is reported as the
 * unnarrowed `all reachable (N)`: the scope line exists to say what was left out, and
 * claiming a narrowing that removed no row would be the same lie in the other direction.
 */
export async function resolveAreaScope(
  ctx: LocalContext,
  areaId?: string | string[],
): Promise<AreaScope> {
  const areas = await ctx.store.listAreas();
  const reachable = areas.map((area) => area.slug);

  const refs = splitRefs(areaId).length > 0 ? splitRefs(areaId) : ctx.areaFilter ?? [];
  if (refs.length === 0) {
    return { slugs: reachable, label: allReachable(reachable.length), narrowed: false };
  }

  const slugs: string[] = [];
  for (const ref of refs) {
    const match =
      areas.find((area) => area.slug === ref) ?? areas.find((area) => area.area_id === ref);
    if (!match) {
      throw new OrbitMapAPIError(
        `Area \`${ref}\` was not found in this workspace.`,
        'NOT_FOUND',
        404,
        { available_areas: reachable },
      );
    }
    if (!slugs.includes(match.slug)) slugs.push(match.slug);
  }

  if (slugs.length >= reachable.length) {
    return { slugs, label: allReachable(reachable.length), narrowed: true };
  }
  return {
    slugs,
    label: `${slugs.join(',')} (${slugs.length} of ${reachable.length})`,
    narrowed: true,
  };
}

function allReachable(count: number): string {
  return `all reachable (${count})`;
}

/** Split one ref, a comma-separated list of them, or an array of either. */
function splitRefs(value: string | string[] | undefined): string[] {
  if (value === undefined || value === null) return [];
  const out: string[] = [];
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (trimmed !== '' && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out;
}

// ── Status ──────────────────────────────────────────────────────────────────

export interface StatusScope {
  /** Statuses to keep; empty means "every status". */
  statuses: string[];
  /** `applied_filters.status`. */
  label: string;
}

/**
 * The status filter: what the caller asked for, else this list's default, and `all` for the
 * lists that have no status dimension at all (vibes).
 */
export function resolveStatusScope(
  requested: string | undefined,
  fallback: readonly string[] = [],
): StatusScope {
  const asked = (requested ?? '').trim();

  if (asked.toLowerCase() === ALL_STATUSES) return { statuses: [], label: ALL_STATUSES };

  if (asked === '') {
    return fallback.length === 0
      ? { statuses: [], label: ALL_STATUSES }
      : { statuses: [...fallback], label: fallback.join(',') };
  }

  const statuses = asked
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  return statuses.length === 0
    ? { statuses: [], label: ALL_STATUSES }
    : { statuses, label: statuses.join(',') };
}

/** Does this record survive the status filter? */
export function keepStatus(scope: StatusScope, status: unknown): boolean {
  return scope.statuses.length === 0 || scope.statuses.includes(String(status));
}

// ── Assignee (tasks only) ───────────────────────────────────────────────────

export interface AssigneeScope {
  /** `applied_filters.assignee` — `any`, `me`, `unassigned`, or the ref as typed. */
  label: string;
  /** `undefined` when nothing narrows by holder. */
  match?: (record: { assigned_agent?: unknown; assigned_user?: unknown }) => boolean;
}

/**
 * `--agent` / `--unassigned`.
 *
 * The ref naming the acting identity (files mode: `me` and `local-agent`) matches what
 * the identity holds; any OTHER ref matches nothing — reported as that ref, so the scope
 * line says why the list came back empty instead of leaving it a mystery.
 */
export function resolveAssigneeScope(
  identity: WorkspaceIdentity,
  options?: {
    agentId?: string;
    unassigned?: boolean;
  },
): AssigneeScope {
  if (options?.unassigned) {
    return {
      label: 'unassigned',
      match: (record) => !record.assigned_agent && !record.assigned_user,
    };
  }

  const ref = (options?.agentId ?? '').trim();
  if (ref === '') return { label: 'any' };

  return { label: ref, match: identity.matcherForRef(ref) ?? (() => false) };
}

/** Does this record survive the assignee filter? */
export function keepAssignee(
  scope: AssigneeScope,
  record: { assigned_agent?: unknown; assigned_user?: unknown },
): boolean {
  return scope.match ? scope.match(record) : true;
}

// ── Intent / mission references ─────────────────────────────────────────────

export interface RefScope {
  /** `applied_filters.intent` / `.mission` — the ref as the caller typed it. */
  label: string | null;
  /** The entity number local records point at (`IN-a2b3c4`), when the ref resolved. */
  number?: string;
}

/**
 * Resolve `--intent` / `--mission` to the entity number local records carry.
 *
 * Accepts the same three forms every command does — `IN-a2b3c4`, the bare code `a2b3c4`, or
 * the uuid — and fails with `NOT_FOUND` when the workspace has no such intent/mission,
 * rather than answering an empty list that looks like "there is no work on it".
 */
export async function resolveRefScope(
  ctx: LocalContext,
  kind: 'intent' | 'mission',
  ref: string | undefined,
): Promise<RefScope> {
  const trimmed = (ref ?? '').trim();
  if (trimmed === '') return { label: null };

  const number = await resolveEntityNumber(ctx, kind, trimmed);
  return { label: trimmed, number };
}

async function resolveEntityNumber(
  ctx: LocalContext,
  kind: EntityKind,
  ref: string,
): Promise<string> {
  const prefix = ENTITY_PREFIXES[kind];
  const candidates: string[] = [];
  if (/^[A-Za-z]{2}-/.test(ref)) {
    candidates.push(`${ref.slice(0, 2).toUpperCase()}${ref.slice(2).toLowerCase()}`);
  } else if (/^[0-9a-zA-Z]+$/.test(ref)) {
    candidates.push(`${prefix}-${ref.toLowerCase()}`);
  }

  for (const candidate of candidates) {
    const found = await ctx.store.tryReadEntity(kind, candidate);
    if (found) return candidate;
  }

  const all = await ctx.store.listEntities(kind);
  const byId = all.find((file) => file.frontmatter.id === ref);
  if (byId) return String(byId.frontmatter[`${kind}_number`]);

  throw new OrbitMapAPIError(
    `${kind === 'intent' ? 'Intent' : 'Mission'} \`${ref}\` was not found in this workspace.`,
    'NOT_FOUND',
    404,
  );
}

/** Does this record point at the filtered intent/mission? */
export function keepRef(scope: RefScope, value: unknown): boolean {
  return scope.number === undefined || value === scope.number;
}

// ── Filters that local mode cannot honour ───────────────────────────────────

/**
 * `--orbit` on a list. Orbits are cloud-only, so there is no honest answer: an
 * unfiltered list would silently claim the filter matched everything.
 */
export function rejectOrbitFilter(orbit?: string, mode?: string): void {
  if ((orbit ?? '').trim() !== '') {
    throw orbitsNotSupported('Filtering a list by orbit (`--orbit`)', mode);
  }
}

// ── Assembling `applied_filters` ────────────────────────────────────────────

export interface AppliedFilterInput {
  areas?: string | null;
  status: string;
  hiddenByStatus: number;
  assignee?: string | null;
  intent?: string | null;
  mission?: string | null;
  limit: number;
}

/** `meta.applied_filters`, with every dimension present — `null` where it does not apply. */
export function appliedFilters(input: AppliedFilterInput): AppliedListFilters {
  return {
    areas: input.areas ?? null,
    status: input.status,
    hidden_by_status: input.hiddenByStatus,
    assignee: input.assignee ?? null,
    intent: input.intent ?? null,
    mission: input.mission ?? null,
    limit: input.limit,
  };
}
