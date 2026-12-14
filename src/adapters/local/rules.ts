/**
 * Local-mode domain rules — the code equivalent of the server's DB triggers and
 * service-layer validation.
 *
 * Everything here is a PURE FUNCTION over plain records: no file I/O, no imports from
 * `store.ts`, no network. The LocalAdapter reads the records it needs from the store and
 * hands them to these helpers. Every violation throws `OrbitMapAPIError` with code
 * `VALIDATION_ERROR` and a message that names the violated rule.
 *
 * The `*Like` interfaces below are deliberately minimal/structural so that the concrete
 * record types in `types.ts` satisfy them without this module depending on them.
 */

import { validationError } from '../../rules/errors.js';
import { assertParentCompletable, FINISHED_TASK_STATUSES } from '../../rules/parent-completable.js';
import { DOCUMENT_TYPES, INTENT_ROADMAP_PRIORITIES, ISSUE_STATUSES, PRIORITIES } from '../../enums.js';

// Re-exported so `rules.ts` stays the one import site for local-mode enums while the
// values themselves live in `src/enums.ts` (shared with the command layer).
export { DOCUMENT_TYPES, INTENT_ROADMAP_PRIORITIES, ISSUE_STATUSES, PRIORITIES };

/** Error code every rule violation carries (matches the API's validation envelope). */
export const VALIDATION_ERROR = 'VALIDATION_ERROR';

export { validationError };

// ────────────────────────────────────────────────────────────────────────────
// Rule 1 — enum validation (values exactly as the API's)
// ────────────────────────────────────────────────────────────────────────────

/** tasks.status */
export const TASK_STATUSES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'review_changes',
  'done',
  'blocked',
  'cancelled',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export { FINISHED_TASK_STATUSES };

/** tasks.priority (also ideas.priority) — defined once in `src/enums.ts`. */
export type Priority = (typeof PRIORITIES)[number];

/** tasks.delivery_status (nullable) */
export const DELIVERY_STATUSES = ['on_branch', 'merged', 'released'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** task_logs.type */
export const TASK_LOG_TYPES = ['note', 'code_change', 'decision', 'blocker'] as const;
export type TaskLogType = (typeof TASK_LOG_TYPES)[number];

/** issues.status — defined once in `src/enums.ts`, shared with the commands. */
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

/** issues.severity */
export const ISSUE_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type IssueSeverity = (typeof ISSUE_SEVERITIES)[number];

/** ideas.status */
export const IDEA_STATUSES = ['pending', 'accepted', 'used', 'rejected'] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];

/** vibes.type */
export const VIBE_TYPES = [
  'note',
  'code_change',
  'decision',
  'discovery',
  'idea',
  'exploration',
  'fix',
] as const;
export type VibeType = (typeof VIBE_TYPES)[number];

/** missions.status */
export const MISSION_STATUSES = ['new', 'active', 'completed', 'cancelled', 'archived'] as const;
export type MissionStatus = (typeof MISSION_STATUSES)[number];

/** intents.status */
export const INTENT_STATUSES = [
  'new',
  'design',
  'plan',
  'build',
  'in_review',
  'done',
  'cancelled',
] as const;
export type IntentStatus = (typeof INTENT_STATUSES)[number];

/** intents.roadmap_priority — defined once in `src/enums.ts`, shared with the commands. */
export type RoadmapPriority = (typeof INTENT_ROADMAP_PRIORITIES)[number];

/** documents.type — defined once in `src/enums.ts`, shared with the commands. */
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/** documents.status */
export const DOCUMENT_STATUSES = ['draft', 'published', 'archived'] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export interface EnumOptions {
  /** Accept `null`/`undefined` and return `null` instead of throwing. */
  nullable?: boolean;
}

/**
 * Rule 1 — assert `value` is one of `allowed`.
 * Returns the narrowed value (or `null` when nullable and empty).
 */
export function assertEnum<T extends string>(
  field: string,
  value: unknown,
  allowed: readonly T[],
  options: EnumOptions = {},
): T | null {
  if (value === null || value === undefined || value === '') {
    if (options.nullable) return null;
    throw validationError(
      'Enum validation',
      `${field} is required and must be one of: ${allowed.join(', ')}.`,
      { field, allowed: [...allowed] },
    );
  }
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw validationError(
      'Enum validation',
      `invalid ${field} "${String(value)}" — must be one of: ${allowed.join(', ')}.`,
      { field, value, allowed: [...allowed] },
    );
  }
  return value as T;
}

export const assertTaskStatus = (value: unknown): TaskStatus =>
  assertEnum('task status', value, TASK_STATUSES) as TaskStatus;

export const assertPriority = (value: unknown): Priority =>
  assertEnum('priority', value, PRIORITIES) as Priority;

export const assertDeliveryStatus = (value: unknown): DeliveryStatus | null =>
  assertEnum('delivery status', value, DELIVERY_STATUSES, { nullable: true });

export const assertTaskLogType = (value: unknown): TaskLogType =>
  assertEnum('log type', value, TASK_LOG_TYPES) as TaskLogType;

export const assertIssueSeverity = (value: unknown): IssueSeverity =>
  assertEnum('severity', value, ISSUE_SEVERITIES) as IssueSeverity;

export const assertVibeType = (value: unknown): VibeType =>
  assertEnum('vibe type', value, VIBE_TYPES) as VibeType;

export const assertIntentStatus = (value: unknown): IntentStatus =>
  assertEnum('intent status', value, INTENT_STATUSES) as IntentStatus;

export const assertRoadmapPriority = (value: unknown): RoadmapPriority =>
  assertEnum('roadmap priority', value, INTENT_ROADMAP_PRIORITIES) as RoadmapPriority;

export const assertDocumentType = (value: unknown): DocumentType =>
  assertEnum('document type', value, DOCUMENT_TYPES) as DocumentType;

export const assertDocumentStatus = (value: unknown): DocumentStatus =>
  assertEnum('document status', value, DOCUMENT_STATUSES) as DocumentStatus;

// ────────────────────────────────────────────────────────────────────────────
// Structural input types
// ────────────────────────────────────────────────────────────────────────────

/** Minimal shape of a task record the rules need. */
export interface TaskLike {
  task_number: string;
  status: string;
  parent_task?: string | null;
  intent?: string | null;
  mission?: string | null;
  assigned_agent?: string | null;
  assigned_user?: string | null;
  sort_order?: number | null;
  created_at?: string | null;
  depends_on?: string[] | null;
}

/** An item (task or issue) that can carry intent/mission references. */
export interface LinkableLike {
  intent?: string | null;
  mission?: string | null;
}

/** Known entity numbers, used to resolve references (rule 3). */
export interface ReferenceIndex {
  intents: Iterable<string>;
  missions: Iterable<string>;
}

// ────────────────────────────────────────────────────────────────────────────
// Rule 2 — a parent task cannot go to `done` with unfinished subtasks
// ────────────────────────────────────────────────────────────────────────────

// Implemented in the storage-neutral layer (`src/rules/parent-completable.ts`); re-exported
// here so the local-mode rule index stays complete.
export { assertParentCompletable };

// ────────────────────────────────────────────────────────────────────────────
// DECLARED DIVERGENCE — no late-work-log warning in local mode
// ────────────────────────────────────────────────────────────────────────────
//
// The server flags a task on `PATCH /tasks/{id}/status` into in_review/done when all
// its client-authored log entries were evidently written in one burst at the end — a
// log reconstructed after the fact instead of kept during the work. That is a warning,
// not a refusal (API 10.25.0): the transition applies and the
// `task_close_check` instructions gain a first line asking the agent to backfill the
// task's own log (golden `task-update-status-close-late-log.json`).
//
// Local mode DELIBERATELY does not implement it. The check's evidence is the
// server's dispatch anchor discipline (when the work session started vs. when the
// entries arrived); a solo local task has no dispatch anchor and no second party
// to keep honest, so any local reimplementation would be guessing at timestamps
// it does not own. The cloud adapter prints the server's instructions verbatim; local
// status transitions stay gated only by the rules below (enums, Rule 2, containment).
//
// The contract suite's `Divergence` mechanism (tests/contract/commands.test.ts /
// normalise.ts) declares field-shape drops on SUCCESS envelopes and cannot express
// "this instructions line is never produced locally", so the divergence is declared here — the
// module that mirrors the server's validation — instead.

// ────────────────────────────────────────────────────────────────────────────
// Rule 3 — reference containment (no dangling IN-…/MS-… refs)
// ────────────────────────────────────────────────────────────────────────────

function assertReference(
  ref: string | null | undefined,
  prefix: string,
  label: string,
  known: Iterable<string>,
): void {
  if (ref === null || ref === undefined || ref === '') return;
  if (!ref.startsWith(prefix)) {
    throw validationError(
      'Reference containment',
      `"${ref}" is not a valid ${label} reference — expected a ${prefix}… number.`,
      { reference: ref, expected_prefix: prefix },
    );
  }
  for (const candidate of known) {
    if (candidate === ref) return;
  }
  throw validationError(
    'Reference containment',
    `${label} ${ref} does not exist in this workspace.`,
    { reference: ref },
  );
}

/** Rule 3 — the referenced intent must exist in the workspace. */
export function assertIntentReference(
  ref: string | null | undefined,
  knownIntents: Iterable<string>,
): void {
  assertReference(ref, 'IN-', 'intent', knownIntents);
}

/** Rule 3 — the referenced mission must exist in the workspace. */
export function assertMissionReference(
  ref: string | null | undefined,
  knownMissions: Iterable<string>,
): void {
  assertReference(ref, 'MS-', 'mission', knownMissions);
}

/** Rule 3 — validate both references carried by a task/issue. */
export function assertReferencesResolve(
  item: LinkableLike,
  index: ReferenceIndex,
): void {
  assertIntentReference(item.intent, index.intents);
  assertMissionReference(item.mission, index.missions);
}

// ────────────────────────────────────────────────────────────────────────────
// Rule 4 — intent-exclusive mission
// ────────────────────────────────────────────────────────────────────────────

/**
 * Rule 4 — a task/issue may carry a direct `mission` only when `intent` is null;
 * with an intent set, the mission is derived through the intent.
 */
export function assertIntentExclusiveMission(item: LinkableLike): void {
  const hasIntent = item.intent !== null && item.intent !== undefined && item.intent !== '';
  const hasMission =
    item.mission !== null && item.mission !== undefined && item.mission !== '';
  if (hasIntent && hasMission) {
    throw validationError(
      'Intent-exclusive mission',
      `cannot set both intent ${item.intent} and mission ${item.mission} — an item linked ` +
        'to an intent inherits its mission through that intent. Remove the direct mission, ' +
        `or set the mission on ${item.intent} instead.`,
      { intent: item.intent, mission: item.mission },
    );
  }
}

/**
 * Rule 4 — link an item to an intent: sets `intent` and clears any direct `mission`.
 * Returns a NEW object; the input is not mutated. Pass `null` to unlink.
 */
export function applyIntentLink<T extends LinkableLike>(
  item: T,
  intentNumber: string | null,
): T {
  if (intentNumber === null) {
    return { ...item, intent: null };
  }
  return { ...item, intent: intentNumber, mission: null };
}

/**
 * Rule 4 — link an item directly to a mission. Rejected when the item already has an
 * intent (the mission must be set on the intent instead).
 */
export function applyMissionLink<T extends LinkableLike>(
  item: T,
  missionNumber: string | null,
): T {
  if (missionNumber === null) {
    return { ...item, mission: null };
  }
  const next = { ...item, mission: missionNumber };
  assertIntentExclusiveMission(next);
  return next;
}

// Rule 5 (at most one active mission) lives in the rules layer:
// `planMissionStatusChange` in `src/rules/status-gates.ts` refuses with MISSION_ALREADY_ACTIVE.

// ────────────────────────────────────────────────────────────────────────────
// Rule 6 — unique area slugs and document slugs
// ────────────────────────────────────────────────────────────────────────────

function assertUniqueSlug(
  rule: string,
  label: string,
  slug: string,
  existing: Iterable<string>,
): void {
  for (const candidate of existing) {
    if (candidate === slug) {
      throw validationError(
        rule,
        `${label} slug "${slug}" already exists in this workspace — pick another one.`,
        { slug },
      );
    }
  }
}

/** Rule 6 — area slugs are unique within a workspace. */
export function assertUniqueAreaSlug(slug: string, existing: Iterable<string>): void {
  assertUniqueSlug('Unique area slug', 'Area', slug, existing);
}

/** Rule 6 — document slugs are unique within a workspace. */
export function assertUniqueDocumentSlug(slug: string, existing: Iterable<string>): void {
  assertUniqueSlug('Unique document slug', 'Document', slug, existing);
}

// ────────────────────────────────────────────────────────────────────────────
// Rule 7 — depends_on cycles
// ────────────────────────────────────────────────────────────────────────────

/** Adjacency list: task number → the task numbers it depends on. */
export type DependencyGraph = ReadonlyMap<string, readonly string[]>;

/** Build a dependency graph from task records (edge: task → each of its `depends_on`). */
export function buildDependencyGraph(tasks: readonly TaskLike[]): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const task of tasks) {
    graph.set(task.task_number, [...(task.depends_on ?? [])]);
  }
  return graph;
}

/** DFS: is `to` reachable from `from` by following depends_on edges? */
function reaches(graph: DependencyGraph, from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (current === to) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of graph.get(current) ?? []) {
      if (!seen.has(next)) stack.push(next);
    }
  }
  return false;
}

/**
 * Rule 7 — reject a `depends_on` edge that would create a cycle.
 *
 * @param dependent  the task that would depend on `dependency` (edge source)
 * @param dependency the task depended upon (edge target)
 * @param graph      the current dependency graph (edge not yet added)
 */
export function assertNoDependencyCycle(
  dependent: string,
  dependency: string,
  graph: DependencyGraph,
): void {
  if (dependent === dependency) {
    throw validationError(
      'Dependency cycle',
      `${dependent} cannot depend on itself.`,
      { dependent, dependency },
    );
  }
  if (reaches(graph, dependency, dependent)) {
    throw validationError(
      'Dependency cycle',
      `adding "${dependent} depends on ${dependency}" would create a circular dependency ` +
        `(${dependency} already depends on ${dependent}, directly or transitively).`,
      { dependent, dependency },
    );
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Rule 8 — start-next selection
// ────────────────────────────────────────────────────────────────────────────

export interface SelectNextTaskOptions {
  /**
   * Record value of the acting agent (default `local-agent`; `null` = there is none, as in a
   * multi-person store). Tasks assigned to anyone else are skipped.
   */
  agent?: string | null;
  /** Record value of the acting user; tasks assigned to them are eligible too. */
  user?: string | null;
}

/**
 * Rule 8 — pick the task `orbitmap start` (no id) should begin: the first `todo` task of
 * the area, ordered by `sort_order` then `created_at`, restricted to tasks assigned to the
 * local agent or unassigned. Pure selection — the caller performs the status write.
 *
 * @param tasks   candidate tasks of the current area
 * @param options `agent` = the local agent identity (default `local-agent`)
 * @returns the selected task, or `null` when nothing is startable
 */
export function selectNextTask(
  tasks: readonly TaskLike[],
  options: SelectNextTaskOptions = {},
): TaskLike | null {
  const agent = options.agent === undefined ? 'local-agent' : options.agent;
  const user = options.user;
  const isEmpty = (value: string | null | undefined): boolean =>
    value === null || value === undefined || value === '';
  const candidates = tasks.filter((task) => {
    if (task.status !== 'todo') return false;
    // Assigned to the local agent → eligible, even if a user is named on it too.
    if (agent !== null && task.assigned_agent === agent) return true;
    // Assigned to the acting user (a multi-person store has no agents) → eligible too.
    if (user && task.assigned_user === user) return true;
    // Otherwise only genuinely unassigned tasks are eligible: a task the human took for
    // themselves (`assigned_user` set) must not be grabbed by the agent.
    return isEmpty(task.assigned_agent) && isEmpty(task.assigned_user);
  });
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort(compareStartOrder);
  return sorted[0] ?? null;
}

/** Ordering used by `selectNextTask`: sort_order ascending, then created_at ascending. */
export function compareStartOrder(a: TaskLike, b: TaskLike): number {
  const orderA = a.sort_order ?? 0;
  const orderB = b.sort_order ?? 0;
  if (orderA !== orderB) return orderA - orderB;
  const createdA = a.created_at ?? '';
  const createdB = b.created_at ?? '';
  if (createdA !== createdB) return createdA < createdB ? -1 : 1;
  return 0;
}
