/**
 * Local-mode task surface.
 *
 * Every function takes the shared {@link LocalContext} and returns the Agent API
 * envelope for the matching endpoint. Domain validation is delegated to `rules.ts`;
 * envelope construction to `shapes.ts`; all file I/O to `store.ts`.
 */

import { OrbitMapAPIError, REASSIGN_CONFIRMATION_REQUIRED } from '../../../errors.js';
import {
  modeNameOf,
  newId,
  requireAreaFile,
  resolveAreaRef,
  type LocalContext,
} from '../context.js';
import {
  assertDeliveryStatus,
  assertEnum,
  assertIntentExclusiveMission,
  assertNoDependencyCycle,
  assertPriority,
  assertReferencesResolve,
  assertTaskStatus,
  buildDependencyGraph,
  compareStartOrder,
  selectNextTask,
  TASK_LOG_TYPES,
  validationError,
} from '../rules.js';
import { assertGuardedContent } from './logs.js';
import { appendEntriesToLog, withInstructions } from './status-changes.js';
import { createFilesRulesReader } from '../rules-reader.js';
import { assertIntentOpen, statusChangeEntry, subtasksRetired, taskCloseCheckFor, type AuthoredEntry, type CallerLogEntry, type Instructions, type LogTarget } from '../../../rules/index.js';
import { assertParentCompletable } from '../../../rules/parent-completable.js';
import {
  appliedFilters,
  DEFAULT_STATUSES,
  keepAssignee,
  keepRef,
  keepStatus,
  rejectOrbitFilter,
  resolveAreaScope,
  resolveAssigneeScope,
  resolvePaging,
  resolveRefScope,
  resolveStatusScope,
} from '../lists.js';
import {
  assignItemEnvelope,
  assignTaskEnvelope,
  dependencyAddEnvelope,
  dependencyRemoveEnvelope,
  documentEntry,
  logWorkEnvelope,
  rowAreaSlug,
  subtasksEnvelope,
  taskContentEnvelope,
  taskCreateEnvelope,
  taskDetailData,
  taskListItem,
  taskStatusEnvelope,
  tasksListEnvelope,
} from '../shapes.js';
import { nowIso } from '../store.js';
import type { AreaFile, FoundEntity, TaskRecord } from '../types.js';

/** Dependency relationship types the API supports. */
const DEPENDENCY_TYPES = ['depends_on', 'related'] as const;

type TaskFile = FoundEntity<'task'>;

/** `createTask` payload — mirrors `POST /tasks`, including `mission_id`. */
export interface CreateTaskInput {
  title: string;
  description?: string;
  status?: string;
  priority?: string;
  agent_instructions?: string;
  branch_name?: string;
  estimated_effort?: string;
  agent_id?: string;
  area_id?: string;
  source_issue_id?: string;
  intent_id?: string;
  mission_id?: string;
  orbit_id?: string | null;
}

// ── Ownership (team claim rule) ─────────────────────────────────────────────

/**
 * The cloud's task-ownership check and confirmed takeover, for a store whose identity
 * can see a second person (`otherHolder`; the files identity has none, so nothing here ever
 * fires in files mode). Returns the other holder, `null` when the actor may act on the task.
 */
function otherHolder(ctx: LocalContext, file: TaskFile): { name: string; id?: number; slug?: string } | null {
  return ctx.identity.otherHolder?.(file.frontmatter) ?? null;
}

/** 403 `TASK_NOT_OWNED` — the cloud's refusal, details and all, for a task someone else holds. */
function taskNotOwned(holder: { name: string; id?: number; slug?: string }): OrbitMapAPIError {
  return new OrbitMapAPIError(
    "This task is assigned to another person. You can view it but cannot modify it. To take it over on the user's explicit confirmation, call PATCH /tasks/{id}/assign or POST /tasks/{id}/start with confirm_reassign=true.",
    'TASK_NOT_OWNED',
    403,
    {
      current_owner: { user_id: holder.id ?? null, name: holder.name, slug: holder.slug ?? null },
      supported_path: 'PATCH /tasks/{id}/assign with confirm_reassign=true',
    },
  );
}

/**
 * The ownership gate: a task held by someone else refuses every operation the cloud guards
 * (start by id, status, content edit, split, assign) unless `allowTakeover` — passed only for a
 * confirmed takeover whose target is the actor.
 */
function assertOwned(ctx: LocalContext, file: TaskFile, allowTakeover = false): void {
  const holder = otherHolder(ctx, file);
  if (holder && !allowTakeover) throw taskNotOwned(holder);
}

/** The takeover record start and assign share (as the cloud logs a takeover). */
function takeoverEntry(holder: { id?: number }, text: string): CallerLogEntry {
  return {
    type: 'note',
    content: text,
    metadata: { previous_user_id: holder.id ?? null, confirmed_reassign: true },
  };
}

// ── Lookups ─────────────────────────────────────────────────────────────────

/**
 * Resolve a task reference: `TS-000001`, the bare code `000001`, or the task uuid.
 * Throws `NOT_FOUND` when nothing matches.
 */
export async function requireTaskFile(
  ctx: LocalContext,
  ref: string,
): Promise<TaskFile> {
  const trimmed = ref.trim();

  const numbers: string[] = [];
  if (/^[A-Za-z]{2}-/.test(trimmed)) {
    numbers.push(`${trimmed.slice(0, 2).toUpperCase()}${trimmed.slice(2).toLowerCase()}`);
  } else if (/^[0-9a-zA-Z]+$/.test(trimmed)) {
    numbers.push(`TS-${trimmed.toLowerCase()}`);
  }

  for (const number of numbers) {
    const found = await ctx.store.tryReadEntity('task', number);
    if (found) return found;
  }

  const all = await ctx.store.listEntities('task');
  const byId = all.find((file) => file.frontmatter.id === trimmed);
  if (byId) return byId;

  throw new OrbitMapAPIError(
    `Task \`${ref}\` was not found in this workspace.`,
    'NOT_FOUND',
    404,
  );
}

/** The `area.yml` a task file lives in. */
async function areaOfTask(ctx: LocalContext, file: TaskFile): Promise<AreaFile> {
  if (file.area) return ctx.store.readArea(file.area);
  return requireAreaFile(ctx);
}

// ── Detail assembly ─────────────────────────────────────────────────────────

async function detailFor(
  ctx: LocalContext,
  file: TaskFile,
): Promise<Record<string, unknown>> {
  const area = await areaOfTask(ctx, file);
  const task = file.frontmatter;
  const areaTasks = (await ctx.store.listEntities('task', { area: file.area, light: true })).map(
    (entry) => entry.frontmatter,
  );

  const byNumber = new Map(areaTasks.map((entry) => [entry.task_number, entry]));
  const resolve = (numbers: readonly string[]): TaskRecord[] =>
    numbers
      .map((number) => byNumber.get(number))
      .filter((entry): entry is TaskRecord => entry !== undefined);

  const documents = await documentEntries(ctx);

  return taskDetailData({
    identity: ctx.identity,
    task,
    area,
    workspace: ctx.workspace,
    description: file.content.description,
    logs: await ctx.store.readWorkLog(taskTarget(task.task_number)),
    subtasks: areaTasks.filter((entry) => entry.parent_task === task.task_number),
    dependsOn: resolve(task.depends_on ?? []),
    blocks: areaTasks.filter((entry) =>
      (entry.depends_on ?? []).includes(task.task_number),
    ),
    related: resolve(task.related ?? []),
    documents,
  });
}

async function documentEntries(
  ctx: LocalContext,
): Promise<Array<Record<string, unknown>>> {
  const docs = await ctx.store.listDocuments();
  return docs.map((doc) => documentEntry(doc.frontmatter, doc.body));
}

// ── Read surface ────────────────────────────────────────────────────────────

/**
 * `GET /tasks` — every area of the workspace, every assignee, 30 rows a page (API 9.0.0).
 *
 * The listing deliberately ignores the context area: `orbitmap tasks` run inside one area's
 * directory still lists every area, so a list never hides work merely because of where it
 * was run. Only an EXPLICIT `--area` / `ORBITMAP_AREA` narrows it, and it arrives as
 * {@link LocalContext.areaFilter} (or per call as `areaId`), never as the context.
 *
 * Ordering mirrors the API exactly — area name, then priority rank (critical → low), then
 * `sort_order`, then created_at — so rows arrive already grouped and a renderer only has to
 * insert the headers.
 */
export async function listTasks(
  ctx: LocalContext,
  options: {
    status?: string;
    priority?: string;
    areaId?: string | string[];
    orbit?: string;
    intentId?: string;
    missionId?: string;
    agentId?: string;
    unassigned?: boolean;
    limit?: string | number;
    cursor?: string;
  } = {},
  // Auto-pick compares every row at once: no page, no descriptions, no count of the rest.
  { everyRow = false }: { everyRow?: boolean } = {},
): Promise<unknown> {
  rejectOrbitFilter(options.orbit, modeNameOf(ctx.store));

  const paging = everyRow ? { offset: 0, limit: Number.MAX_SAFE_INTEGER } : resolvePaging(options);
  const areaScope = await resolveAreaScope(ctx, options.areaId);
  const statusScope = resolveStatusScope(options.status, DEFAULT_STATUSES.task);
  const assignee = resolveAssigneeScope(ctx.identity, options);
  const intent = await resolveRefScope(ctx, 'intent', options.intentId);
  const mission = await resolveRefScope(ctx, 'mission', options.missionId);
  const priorities = splitFilter(options.priority);

  const areas = (await ctx.store.listAreas())
    .filter((area) => areaScope.slugs.includes(area.slug))
    .sort((a, b) => a.name.localeCompare(b.name));

  const rows: Array<Record<string, unknown>> = [];
  let hiddenByStatus = 0;

  for (const area of areas) {
    const files = (
      await ctx.store.listEntities('task', {
        area: area.slug,
        light: true,
        ...(everyRow ? { statuses: statusScope.statuses } : {}),
      })
    ).filter(
      (file) =>
        (priorities.length === 0 || priorities.includes(file.frontmatter.priority)) &&
        keepAssignee(assignee, file.frontmatter) &&
        keepRef(intent, file.frontmatter.intent) &&
        keepRef(mission, file.frontmatter.mission),
    );

    // Counted, not just dropped: `hidden_by_status` is what turns a short list into an
    // answer ("46 hidden, add --status all") instead of a mystery.
    const kept = files.filter((file) => {
      if (keepStatus(statusScope, file.frontmatter.status)) return true;
      hiddenByStatus += 1;
      return false;
    });

    kept.sort(
      (a, b) =>
        byPriorityRank(a.frontmatter, b.frontmatter) ||
        byListOrder(a.frontmatter, b.frontmatter),
    );

    for (const file of kept) {
      rows.push(taskListItem(file.frontmatter, file.content.description, area, ctx.identity));
    }
  }

  // A store that scanned without bodies (Postgres) gets the descriptions of the rows of THIS page
  // only: the page is a window of the sorted rows, so a 30-row page costs 30 bodies, not 5 000.
  if (ctx.store.lightListing && !everyRow) {
    const window = rows.slice(paging.offset, paging.offset + paging.limit);
    if (window.length > 0) {
      const full = await ctx.store.listEntities('task', {
        numbers: window.map((row) => String(row['display_number'])),
      });
      const descriptions = new Map(full.map((file) => [file.frontmatter.task_number, file.content.description]));
      for (const row of window) row['description'] = descriptions.get(String(row['display_number'])) ?? null;
    }
  }

  return tasksListEnvelope({
    rows,
    workspace: ctx.workspace,
    offset: paging.offset,
    limit: paging.limit,
    areaOf: rowAreaSlug,
    filters: appliedFilters({
      areas: areaScope.label,
      status: statusScope.label,
      hiddenByStatus,
      assignee: assignee.label,
      intent: intent.label,
      mission: mission.label,
      limit: paging.limit,
    }),
  });
}

/** `critical` → `low`; unknown priorities sort last. */
function byPriorityRank(a: TaskRecord, b: TaskRecord): number {
  return priorityRank(a.priority) - priorityRank(b.priority);
}

const PRIORITY_ORDER = ['critical', 'high', 'medium', 'low'];

function priorityRank(priority: string): number {
  const index = PRIORITY_ORDER.indexOf(priority);
  return index === -1 ? PRIORITY_ORDER.length : index;
}

/** `GET /tasks/{id}` — accepts a uuid, `TS-000001` or the bare code. */
export async function getTask(ctx: LocalContext, taskId: string): Promise<unknown> {
  const file = await requireTaskFile(ctx, taskId);
  return { data: await detailFor(ctx, file) };
}

/** `GET /tasks/by-number/{number}` — the CLI strips the `TS-` prefix first. */
export async function getTaskByNumber(
  ctx: LocalContext,
  taskNumber: string,
): Promise<unknown> {
  return getTask(ctx, taskNumber);
}

// ── Create ──────────────────────────────────────────────────────────────────

/** `POST /tasks`. */
export async function createTask(
  ctx: LocalContext,
  data: CreateTaskInput,
): Promise<unknown> {
  const title = (data.title ?? '').trim();
  if (title.length === 0) {
    throw validationError('Task creation', 'title is required.');
  }

  const area = await resolveAreaRef(ctx, data.area_id);
  const status = assertTaskStatus(data.status ?? 'todo');
  const priority = assertPriority(data.priority ?? 'medium');

  const intent = normaliseRef(data.intent_id);
  // Exclusivity before resolution, matching the provider: when both are
  // given, the 422 names both fields even if the mission reference would not resolve.
  assertIntentExclusiveMission({ intent, mission: normaliseRef(data.mission_id) });
  const mission = await resolveMissionNumber(ctx, data.mission_id);
  await assertLinks(ctx, { intent, mission });

  const sourceIssue = await requireSourceIssue(ctx, data.source_issue_id);
  // As in the cloud, only an issue of the task's own area is linked.
  const linkedIssue = sourceIssue?.frontmatter.area === area.slug ? sourceIssue : undefined;
  const sortOrder = await nextSortOrder(ctx, area.slug);
  const now = nowIso();

  const created = await ctx.store.createEntity(
    'task',
    (taskNumber) => ({
      frontmatter: {
        id: newId(),
        task_number: taskNumber,
        title,
        area: area.slug,
        status,
        priority,
        parent_task: null,
        intent,
        mission,
        mission_position: null,
        orbit: null,
        ...(data.agent_id !== undefined && data.agent_id !== null
          ? { assigned_agent: data.agent_id, assigned_user: null }
          : {
              assigned_agent: ctx.identity.assigneeOnCreate.agent,
              assigned_user: ctx.identity.assigneeOnCreate.user,
            }),
        branch_name: data.branch_name ?? null,
        delivery_status: null,
        estimated_effort: data.estimated_effort ?? null,
        sort_order: sortOrder,
        depends_on: [],
        related: [],
        agent_instructions: data.agent_instructions ?? null,
        source_issue: linkedIssue?.frontmatter.issue_number ?? null,
        created_by: ctx.identity.actor.stamp,
        created_at: now,
        updated_at: now,
      } satisfies TaskRecord,
      content: { description: data.description ?? null },
    }),
    { area: area.slug },
  );

  if (linkedIssue) {
    linkedIssue.frontmatter.resolved_task = created.frontmatter.task_number;
    if (linkedIssue.frontmatter.status === 'open') linkedIssue.frontmatter.status = 'investigating';
    linkedIssue.frontmatter.updated_at = now;
    await ctx.store.writeEntity(linkedIssue);
  }

  return taskCreateEnvelope(created.frontmatter, area, ctx.identity, {
    sourceIssueNumber: linkedIssue?.frontmatter.issue_number,
    ...(sourceIssue && !linkedIssue
      ? { sourceIssueWarning: `Issue '${data.source_issue_id}' not found in area.` }
      : {}),
  });
}

/**
 * `POST /tasks/{id}/split` — N ordinary task files, no `parent_task`.
 *
 * Splitting does not nest: each piece inherits the parent's
 * intent, mission and agent, and the parent gains a `depends_on` entry for it,
 * so the file-backed mode expresses the split the same way the cloud does.
 * Files that carry `parent_task` were written by older CLI versions.
 */
export async function createSubtasks(
  ctx: LocalContext,
  parentId: string,
  subtasks: Array<{
    title: string;
    description?: string;
    priority?: string;
    estimated_effort?: string;
  }>,
): Promise<unknown> {
  const parentFile = await requireTaskFile(ctx, parentId);
  assertOwned(ctx, parentFile);
  const parent = parentFile.frontmatter;
  const area = await areaOfTask(ctx, parentFile);

  if (!Array.isArray(subtasks) || subtasks.length === 0) {
    throw validationError('Subtask creation', 'at least one subtask is required.');
  }

  const created: TaskRecord[] = [];
  const inherited = ctx.identity.inheritAssignee(parent);
  let sortOrder = await nextSortOrder(ctx, area.slug);

  for (const input of subtasks) {
    const title = (input.title ?? '').trim();
    if (title.length === 0) {
      throw validationError('Subtask creation', 'every subtask needs a title.');
    }
    const priority = assertPriority(input.priority ?? parent.priority ?? 'medium');
    const now = nowIso();

    const file = await ctx.store.createEntity(
      'task',
      (taskNumber) => ({
        frontmatter: {
          id: newId(),
          task_number: taskNumber,
          title,
          area: area.slug,
          status: 'todo',
          priority,
          // Explicitly null, not absent: the field stays in the file schema
          // because files written by older CLI versions still carry a value.
          parent_task: null,
          intent: parent.intent ?? null,
          mission: parent.mission ?? null,
          mission_position: null,
          orbit: null,
          assigned_agent: inherited.agent,
          assigned_user: inherited.user,
          branch_name: null,
          delivery_status: null,
          estimated_effort: input.estimated_effort ?? null,
          sort_order: sortOrder,
          depends_on: [],
          related: [],
          agent_instructions: null,
          created_by: ctx.identity.actor.stamp,
          created_at: now,
          updated_at: now,
        } satisfies TaskRecord,
        content: { description: input.description ?? null },
      }),
      { area: area.slug },
    );

    created.push(file.frontmatter);
    sortOrder += 1;
  }

  // The parent waits for every piece — the same edge `dep add` writes, so the
  // local rule about a parent with unfinished work reads it without changing.
  for (const piece of created) {
    parent.depends_on = addUnique(parent.depends_on, piece.task_number);
  }
  // The cloud's split leaves a note on the parent naming the pieces.
  parent.updated_at = nowIso();
  await ctx.store.transaction('write', async () => {
    await ctx.store.writeEntity(parentFile);
    await appendEntriesToLog(ctx, taskTarget(parent.task_number), [
      {
        type: 'note',
        content: `Split into ${created.length} task(s): ${created.map((piece) => piece.task_number).join(', ')}.`,
      },
    ]);
  });

  return withInstructions(
    subtasksEnvelope(parent, created, ctx.identity),
    subtasksRetired(
      parent,
      created.map((piece) => piece.task_number),
    ),
  );
}

// ── Edit ────────────────────────────────────────────────────────────────────

/**
 * `PATCH /tasks/{id}/content` — the six editable fields (API 10.14.0).
 *
 * `priority`, `estimated_effort` and `branch_name` write the same frontmatter keys
 * `createTask` sets, so a task corrected here reads back exactly like one created that way.
 * `estimated_effort` is free text server-side ('4h', '30m'), so nothing parses it.
 */
export async function editTaskContent(
  ctx: LocalContext,
  taskId: string,
  data: {
    title?: string;
    description?: string;
    agent_instructions?: string;
    priority?: string;
    estimated_effort?: string;
    branch_name?: string;
  },
): Promise<unknown> {
  const file = await requireTaskFile(ctx, taskId);
  assertOwned(ctx, file);
  const updated: string[] = [];

  if (data.title !== undefined) {
    file.frontmatter.title = data.title;
    updated.push('title');
  }
  if (data.agent_instructions !== undefined) {
    file.frontmatter.agent_instructions = data.agent_instructions;
    updated.push('agent_instructions');
  }
  if (data.description !== undefined) {
    file.content.description = data.description.trim() || null;
    updated.push('description');
  }
  if (data.priority !== undefined) {
    file.frontmatter.priority = assertPriority(data.priority);
    updated.push('priority');
  }
  if (data.estimated_effort !== undefined) {
    file.frontmatter.estimated_effort = data.estimated_effort;
    updated.push('estimated_effort');
  }
  if (data.branch_name !== undefined) {
    file.frontmatter.branch_name = data.branch_name;
    updated.push('branch_name');
  }

  if (updated.length === 0) {
    throw validationError(
      'Task content update',
      'at least one of title, description, agent_instructions, priority, estimated_effort ' +
        'or branch_name must be provided.',
    );
  }

  file.frontmatter.updated_at = nowIso();
  await ctx.store.writeEntity(file);

  return taskContentEnvelope(file.frontmatter, file.content.description);
}

// ── Assignment ──────────────────────────────────────────────────────────────

/**
 * `PATCH /tasks/{id}/assign` — only members of the workspace identity are accepted.
 *
 * Ownership as in the cloud: a task someone else holds is refused (403 `TASK_NOT_OWNED`) unless
 * `confirmReassign` is set AND the assignment names the actor — a takeover is the caller becoming
 * the assignee, nothing else (handing it to a third person stays refused whatever the flag says).
 */
export async function assignTask(
  ctx: LocalContext,
  taskId: string,
  assignment: { agent_id: string } | { user_id: number },
  options: { confirmReassign?: boolean } = {},
): Promise<unknown> {
  const file = await requireTaskFile(ctx, taskId);
  const holder = otherHolder(ctx, file);
  const targetsActor =
    'user_id' in assignment && ctx.identity.recordValueForUser(Number(assignment.user_id)) === ctx.identity.actor.stamp;
  const takeover = holder !== null && options.confirmReassign === true && targetsActor;
  assertOwned(ctx, file, takeover);
  applyAssignment(ctx.identity, file.frontmatter, assignment);
  file.frontmatter.updated_at = nowIso();
  await ctx.store.writeEntity(file);
  if (takeover && holder) {
    await appendEntriesToLog(ctx, taskTarget(file.frontmatter.task_number), [
      takeoverEntry(holder, 'Reassigned to this person on explicit user confirmation.'),
    ]);
  }
  return assignTaskEnvelope(file.frontmatter, ctx.identity);
}

/** `POST /assign` — generic assignment for tasks, issues, ideas and intents. */
export async function assignItem(
  ctx: LocalContext,
  objectType: 'task' | 'issue' | 'idea' | 'intent',
  objectId: string,
  assignment: { agent_id: string } | { user_id: number },
  options: { confirmReassign?: boolean } = {},
): Promise<unknown> {
  if (objectType === 'task') {
    return assignTask(ctx, objectId, assignment, options);
  }

  const file = await ctx.store.requireEntity(objectId);
  if (file.kind !== objectType) {
    throw validationError(
      'Assignment',
      `${objectId} is a ${file.kind}, not a ${objectType}.`,
    );
  }

  const record = file.frontmatter as Record<string, unknown>;
  applyAssignment(ctx.identity, record, assignment);
  record.updated_at = nowIso();
  await ctx.store.writeEntity(file);

  return assignItemEnvelope(
    String(record.id),
    (record.assigned_agent as string | null) ?? null,
    (record.assigned_user as string | null) ?? null,
    ctx.identity,
  );
}

function applyAssignment(
  identity: LocalContext['identity'],
  record: Record<string, unknown>,
  assignment: { agent_id: string } | { user_id: number },
): void {
  if ('user_id' in assignment) {
    const value = identity.recordValueForUser(Number(assignment.user_id));
    if (value === null) {
      throw validationError('Local assignment', identity.unknownUserMessage(assignment.user_id));
    }
    record.assigned_user = value;
    record.assigned_agent = null;
    return;
  }

  const value = identity.recordValueForAgent(assignment.agent_id);
  if (value === null) {
    throw validationError('Local assignment', identity.unknownAgentMessage(assignment.agent_id));
  }
  record.assigned_agent = value;
  record.assigned_user = null;
}

// ── Start / status ──────────────────────────────────────────────────────────

/** 409 `REASSIGN_CONFIRMATION_REQUIRED` — the cloud's auto-pick answer when only another person's work is left. */
function reassignConfirmationRequired(ctx: LocalContext, area: AreaFile, file: TaskFile): OrbitMapAPIError {
  const task = file.frontmatter;
  const holder = otherHolder(ctx, file)!;
  return new OrbitMapAPIError(
    `The next task in area '${area.name}' is ${task.task_number} '${task.title}', currently assigned to ${holder.name}. ` +
      "Auto-pick does not take another person's work. Ask the user whether to reassign it " +
      'to you and continue; if they confirm, reassign the task and start it explicitly.',
    REASSIGN_CONFIRMATION_REQUIRED,
    409,
    {
      task_id: task.id,
      task_number: task.task_number,
      task_title: task.title,
      current_owner: { user_id: holder.id ?? null, name: holder.name, slug: holder.slug ?? null },
      suggestion:
        `Ask the user: "${task.task_number} is assigned to ${holder.name} — should I take it over?" ` +
        `On yes, POST /api/agent/tasks/${task.task_number}/start with confirm_reassign=true, ` +
        'which reassigns it to you and starts it in one call; on no, stop here.',
    },
  );
}

/**
 * `POST /tasks/start` (auto-pick, rule 8) or `POST /tasks/{id}/start`.
 * Returns the full task context plus the area's `agent_instructions_template`
 * as `area_instructions`, or `{ data: null }` when nothing is startable.
 */
export async function startTask(
  ctx: LocalContext,
  taskId?: string,
  options: { confirmReassign?: boolean } = {},
): Promise<unknown> {
  let file: TaskFile;
  let takeOver = false;

  let holder: { name: string; id?: number; slug?: string } | null = null;

  if (taskId) {
    file = await requireTaskFile(ctx, taskId);
    // Team claim rule (a multi-person store only — the files identity has no `otherHolder`):
    // a task held by someone else is refused with 403 `TASK_NOT_OWNED` (the cloud's answer to
    // start-by-id of a foreign task) unless the user confirmed the takeover.
    holder = otherHolder(ctx, file);
    if (holder) {
      if (!options.confirmReassign) throw taskNotOwned(holder);
      takeOver = true;
    }
  } else {
    const area = await requireAreaFile(ctx);
    const files = await ctx.store.listEntities('task', { area: area.slug, light: true, statuses: ['todo'] });
    const picked = selectNextTask(
      files.map((entry) => entry.frontmatter),
      { agent: ctx.identity.actor.assignee.agent, user: ctx.identity.actor.assignee.user },
    );
    if (!picked) {
      // Nothing takeable. Is the queue empty, or is it somebody else's? (as the cloud's auto-pick asks)
      const foreign = files
        .filter((entry) => entry.frontmatter.status === 'todo' && otherHolder(ctx, entry))
        .sort((a, b) => compareStartOrder(a.frontmatter, b.frontmatter))[0];
      if (foreign) throw reassignConfirmationRequired(ctx, area, foreign);
      return {
        data: null,
        meta: { message: `No todo tasks available in area \`${area.slug}\`.` },
      };
    }
    // The scan above may have skipped the bodies: the record that is changed and written back
    // is read in full.
    file = (await ctx.store.requireEntity(picked.task_number)) as TaskFile;
  }

  const area = await areaOfTask(ctx, file);

  let anchor: AuthoredEntry | null = null;
  if (file.frontmatter.status !== 'in_progress') {
    // The authored entry is the anchor the close check measures the work from.
    anchor = statusChangeEntry(file.frontmatter.status, 'in_progress', ctx.identity.actor.name);
    file.frontmatter.status = 'in_progress';
    file.frontmatter.updated_at = nowIso();
  }
  if (takeOver || (!file.frontmatter.assigned_agent && !file.frontmatter.assigned_user)) {
    const { agent, user } = ctx.identity.actor.assignee;
    if (takeOver) {
      file.frontmatter.assigned_agent = agent;
      file.frontmatter.assigned_user = user;
    }
    if (agent !== null) file.frontmatter.assigned_agent = agent;
    if (user !== null) file.frontmatter.assigned_user = user;
  }
  await ctx.store.transaction('write', async () => {
    await ctx.store.writeEntity(file);
    const entries: Array<AuthoredEntry | CallerLogEntry> = [];
    if (anchor) entries.push(anchor);
    if (takeOver && holder) {
      entries.push(takeoverEntry(holder, 'Reassigned to this person on explicit user confirmation, then started.'));
    }
    if (entries.length > 0) await appendEntriesToLog(ctx, taskTarget(file.frontmatter.task_number), entries);
  });

  const detail = await detailFor(ctx, file);
  return {
    data: {
      ...detail,
      area_instructions: area.agent_instructions_template ?? null,
    },
  };
}

/**
 * `PATCH /tasks/{id}/status` — status and/or delivery status.
 * `force` bypasses the parent-completion rule (rule 2, `--force`).
 */
export async function updateTaskStatus(
  ctx: LocalContext,
  taskId: string,
  status?: string,
  deliveryStatus?: string | null,
  force = false,
): Promise<unknown> {
  return ctx.store.transaction('write', async () => {
    const file = await requireTaskFile(ctx, taskId);
    assertOwned(ctx, file);
    const task = file.frontmatter;
    const previous = task.status;
    const reader = createFilesRulesReader(ctx);
    const deliveryProvided = deliveryStatus !== undefined;
    const delivery = deliveryStatus ?? null;

    // The cloud's task-status refusals (no rules-layer function; mirrored here).
    if (status === undefined && !deliveryProvided) {
      throw validationError('Task status', 'At least one of status or delivery_status must be provided.');
    }
    const next = status !== undefined ? (assertTaskStatus(status) as TaskRecord['status']) : null;
    if (deliveryProvided) assertDeliveryStatus(delivery);
    if (delivery !== null && !['done', 'in_review'].includes(next ?? previous)) {
      throw new OrbitMapAPIError(
        'Delivery status can only be set when task status is done or in_review.',
        'INVALID_DELIVERY_STATUS',
        422,
      );
    }

    if (next !== null) {
      const siblings = await ctx.store.listEntities('task', { area: file.area, light: true });
      assertParentCompletable(
        task.task_number,
        next,
        siblings
          .map((entry) => entry.frontmatter)
          .filter((entry) => entry.parent_task === task.task_number),
        force,
      );
    }

    // The close check reads the work log as it stood BEFORE the closing status_change entry.
    let guidance: Instructions | null = null;
    if (deliveryProvided) task.delivery_status = delivery as TaskRecord['delivery_status'];
    // A cancelled task never shipped: cancelling clears the delivery marker (it wins over an
    // explicit --delivery passed in the same call).
    if (next === 'cancelled') task.delivery_status = null;

    const deliveryLine = deliveryProvided
      ? delivery
        ? `Delivery status set to '${delivery}'.`
        : 'Delivery status cleared.'
      : null;

    const entries: AuthoredEntry[] = [];
    if (next !== null) {
      task.status = next;
      if (next !== previous) {
        guidance = await taskCloseCheckFor(
          reader,
          { task_number: task.task_number, delivery_status: task.delivery_status ?? null },
          previous,
          next,
        );
        const line = statusChangeEntry(previous, next, ctx.identity.actor.name, deliveryLine);
        if (line) entries.push(line);
      }
    } else if (deliveryLine) {
      entries.push(deliveryOnlyEntry(deliveryLine, delivery, ctx.identity.actor.name));
    }

    task.updated_at = nowIso();
    await ctx.store.writeEntity(file);
    await appendEntriesToLog(ctx, taskTarget(task.task_number), entries);

    return withInstructions(taskStatusEnvelope(task), guidance);
  });
}

/** A delivery-only change: its own `status_change` line, metadata `{delivery_to}` only. */
function deliveryOnlyEntry(line: string, delivery: string | null, actor: string): AuthoredEntry {
  return {
    type: 'status_change',
    content: `${line.replace(/\.$/, '')} by ${actor}.`,
    metadata: { delivery_to: delivery },
  };
}

// ── Dependencies ────────────────────────────────────────────────────────────

/** `POST /tasks/{id}/dependencies`. */
export async function addTaskDependency(
  ctx: LocalContext,
  taskId: string,
  data: { target_task_id: string; type?: string; note?: string },
): Promise<unknown> {
  const type = assertEnum(
    'dependency type',
    data.type ?? 'depends_on',
    DEPENDENCY_TYPES,
  ) as (typeof DEPENDENCY_TYPES)[number];
  const file = await requireTaskFile(ctx, taskId);
  const targetFile = await requireTaskFile(ctx, data.target_task_id);
  const task = file.frontmatter;
  const target = targetFile.frontmatter;

  if (type === 'depends_on') {
    const tasks = (await ctx.store.listEntities('task', { light: true })).map(
      (entry) => entry.frontmatter,
    );
    assertNoDependencyCycle(
      task.task_number,
      target.task_number,
      buildDependencyGraph(tasks),
    );
    task.depends_on = addUnique(task.depends_on, target.task_number);
  } else {
    task.related = addUnique(task.related, target.task_number);
  }

  task.updated_at = nowIso();
  await ctx.store.writeEntity(file);

  return dependencyAddEnvelope(task, target, type, data.note ?? null);
}

/** `DELETE /tasks/{id}/dependencies/{target}`. */
export async function removeTaskDependency(
  ctx: LocalContext,
  taskId: string,
  targetTaskId: string,
  type?: string,
): Promise<unknown> {
  const resolvedType =
    type === undefined
      ? undefined
      : assertEnum('dependency type', type, DEPENDENCY_TYPES);

  const file = await requireTaskFile(ctx, taskId);
  const targetFile = await requireTaskFile(ctx, targetTaskId);
  const task = file.frontmatter;
  const target = targetFile.frontmatter;

  if (resolvedType === undefined || resolvedType === 'depends_on') {
    task.depends_on = removeValue(task.depends_on, target.task_number);
  }
  if (resolvedType === undefined || resolvedType === 'related') {
    task.related = removeValue(task.related, target.task_number);
  }

  task.updated_at = nowIso();
  await ctx.store.writeEntity(file);

  return dependencyRemoveEnvelope(task, target, resolvedType ?? 'depends_on');
}

// ── Work log ────────────────────────────────────────────────────────────────

/**
 * `POST /tasks/{id}/logs` — appends exactly one
 * `### <iso> · <type> · <author>` entry to the `## Work Log` section.
 * Existing entries are copied verbatim (append-only).
 */
export async function logWork(
  ctx: LocalContext,
  taskId: string,
  type: string,
  content: string,
  metadata?: Record<string, unknown>,
): Promise<unknown> {
  const logType = assertEnum('log type', type, TASK_LOG_TYPES) as string;
  const text = (content ?? '').trim();
  if (text.length === 0) {
    throw validationError('Work log', 'log content must not be empty.');
  }

  // Lock + re-read: two concurrent `orbitmap log` calls must both land, and the content
  // guard must compare against the entries as they are on disk right now.
  return ctx.store.transaction('write', async () => {
    const file = await requireTaskFile(ctx, taskId);
    const target = taskTarget(file.frontmatter.task_number);
    const createdAt = nowIso();

    // Guard and the record write first: the step that can fail (a refused move) runs before any
    // log bytes are written, so a failed command leaves no entry behind.
    const current = await ctx.store.readWorkLog(target);
    assertGuardedContent(text, current, 'task');
    file.frontmatter.updated_at = createdAt;
    await ctx.store.writeEntity(file);
    const index = await ctx.store.appendWorkLog(target, [
      {
        created_at: createdAt,
        type: logType,
        author: ctx.identity.actor.stamp,
        content: text,
        ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
      },
    ]);

    return logWorkEnvelope(`${file.frontmatter.task_number}-log-${index}`, file.frontmatter, logType);
  });
}

// ── Internals ───────────────────────────────────────────────────────────────

function taskTarget(taskNumber: string): LogTarget {
  return { kind: 'task', ref: taskNumber };
}

function splitFilter(value?: string): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function byListOrder(a: TaskRecord, b: TaskRecord): number {
  const orderA = a.sort_order ?? 0;
  const orderB = b.sort_order ?? 0;
  if (orderA !== orderB) return orderA - orderB;
  return (a.created_at ?? '') < (b.created_at ?? '') ? -1 : 1;
}

function normaliseRef(value?: string | null): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  // Only a prefixed number is rewritten; a bare code or uuid is passed through unmangled.
  if (!/^[A-Za-z]{2}-/.test(trimmed)) return trimmed;
  return `${trimmed.slice(0, 2).toUpperCase()}${trimmed.slice(2).toLowerCase()}`;
}

/**
 * Resolve a mission reference to its `MS-…` number; `null` when none was given.
 * Mirrors `resolveIntentNumber` in work-items.ts: the server accepts a
 * uuid, `MS-abc123` or the bare code for `mission_id` on `POST /tasks`,
 * so the local adapter must resolve the same three forms — {@link normaliseRef}'s
 * prefix-only rewrite would mangle uuids and bare codes.
 */
async function resolveMissionNumber(
  ctx: LocalContext,
  ref?: string | null,
): Promise<string | null> {
  if (ref === undefined || ref === null || ref.trim().length === 0) return null;
  const trimmed = ref.trim();

  const numbers: string[] = [];
  if (/^[A-Za-z]{2}-/.test(trimmed)) {
    numbers.push(`${trimmed.slice(0, 2).toUpperCase()}${trimmed.slice(2).toLowerCase()}`);
  } else if (/^[0-9a-zA-Z]+$/.test(trimmed)) {
    numbers.push(`MS-${trimmed.toLowerCase()}`);
  }

  for (const number of numbers) {
    const mission = await ctx.store.tryReadEntity('mission', number);
    if (mission) return mission.frontmatter.mission_number;
  }

  const found = await ctx.store.findEntity(trimmed);
  if (!found || found.kind !== 'mission') {
    throw validationError(
      'Reference containment',
      `mission \`${ref}\` does not exist in this workspace.`,
    );
  }
  return String(found.frontmatter.mission_number);
}

/** Rules 3 + 4: references must resolve and mission is intent-exclusive. */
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

async function requireSourceIssue(
  ctx: LocalContext,
  ref?: string,
): Promise<FoundEntity<'issue'> | undefined> {
  if (!ref) return undefined;
  const found = await ctx.store.findEntity(ref);
  if (!found || found.kind !== 'issue') {
    throw validationError(
      'Reference containment',
      `source issue \`${ref}\` does not exist in this workspace.`,
    );
  }
  return found as FoundEntity<'issue'>;
}

async function nextSortOrder(ctx: LocalContext, area: string): Promise<number> {
  const tasks = await ctx.store.listEntities('task', { area, light: true });
  return tasks.reduce(
    (max, entry) => Math.max(max, Number(entry.frontmatter.sort_order ?? 0)),
    0,
  ) + 1;
}

function addUnique(list: string[] | null | undefined, value: string): string[] {
  const next = [...(list ?? [])];
  if (!next.includes(value)) next.push(value);
  return next;
}

function removeValue(list: string[] | null | undefined, value: string): string[] {
  return [...(list ?? [])].filter((entry) => entry !== value);
}
