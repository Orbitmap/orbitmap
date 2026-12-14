/**
 * Local-mode missions and intents.
 *
 * Conventions every function follows:
 * - first parameter is the shared {@link LocalContext} (store, workspace, area slug);
 * - the remaining parameters are exactly the `WorkspaceAdapter` method parameters;
 * - the return value is the raw Agent API envelope (`{ data: … }`, plus `meta` where the
 *   fixtures have one), built with the local builders at the bottom of this file;
 * - the intent-exclusive-mission rule (`assertIntentExclusiveMission` / `applyIntentLink` /
 *   `applyMissionLink`) comes from `../rules.js` — never re-implemented here;
 * - status changes (intent, mission) go through the storage-neutral rules layer
 *   (`src/rules/status-gates.ts`): the gates refuse with the cloud's codes, the plan says which
 *   entries and side effects to write, `src/rules/guidance.ts` composes the `instructions`.
 *
 * `setIntentOrbit` is intentionally absent: orbits are out of scope for local mode and the
 * adapter answers that method with `NOT_SUPPORTED_IN_LOCAL_MODE`.
 */

import { OrbitMapAPIError } from '../../../errors.js';
import {
  newId,
  resolveAreaRef,
  type LocalContext,
} from '../context.js';
import {
  INTENT_TERMINAL_STATUSES,
  isOpenIssue,
  phaseValidationFor,
  planIntentUpdate,
  planMissionStatusChange,
  type IntentUpdatePlan,
} from '../../../rules/index.js';
import {
  applyIntentLink,
  applyMissionLink,
  assertEnum,
  assertIntentStatus,
  assertRoadmapPriority,
  FINISHED_TASK_STATUSES,
  validationError,
} from '../rules.js';
import { createFilesRulesReader } from '../rules-reader.js';
import { OutcomesList } from '../../../rules/outcomes-list.js';
import {
  appendEntriesToLogFile,
  checkCallerLogs,
  refusalWithGuidance,
  withInstructions,
} from './status-changes.js';
import {
  appliedFilters,
  DEFAULT_STATUSES,
  keepRef,
  keepStatus,
  resolvePaging,
  resolveRefScope,
  resolveStatusScope,
} from '../lists.js';
import { itemWorkLogs, lastLogId, logItemWork } from './logs.js';
import { extractTldr, listEnvelope, oldestFirst, stripEntityPrefix } from '../shapes.js';
import { nowIso } from '../store.js';
import {
  ENTITY_PREFIXES,
  type FoundEntity,
  type IdeaRecord,
  type IntentRecord,
  type IssueRecord,
  type LocalRecord,
  type MissionRecord,
  type TaskRecord,
} from '../types.js';

type MissionFile = FoundEntity<'mission'>;
type IntentFile = FoundEntity<'intent'>;

/** Item types `mission link|unlink` accepts. */
const MISSION_ITEM_TYPES = ['intent', 'task', 'issue', 'idea'] as const;

/** Item types `intent link|unlink` accepts (work items only). */
const INTENT_ITEM_TYPES = ['task', 'issue'] as const;

// ── Intents ─────────────────────────────────────────────────────────────────

/**
 * `GET /intents` — workspace-scoped, every assignee (API 9.0.0).
 *
 * Intents have no area dimension at all, so `applied_filters.areas` is `null` and `per_area`
 * is `[]` — exactly what the provider answers, and not to be confused with "no area filter".
 */
export async function listIntents(
  ctx: LocalContext,
  options?: {
    status?: string;
    missionId?: string;
    limit?: string | number;
    cursor?: string;
  },
): Promise<unknown> {
  const paging = resolvePaging(options);
  const statusScope = resolveStatusScope(options?.status, DEFAULT_STATUSES.intent);
  const mission = await resolveRefScope(ctx, 'mission', options?.missionId);

  const scoped = (await ctx.store.listEntities('intent')).filter((file) =>
    keepRef(mission, file.frontmatter.mission),
  );

  let hiddenByStatus = 0;
  const rows = scoped
    .filter((file) => {
      if (keepStatus(statusScope, file.frontmatter.status)) return true;
      hiddenByStatus += 1;
      return false;
    })
    .sort(byNumber((file) => file.frontmatter.intent_number))
    .map((file) => intentShape(ctx, file));

  return listEnvelope({
    rows,
    workspace: ctx.workspace,
    offset: paging.offset,
    limit: paging.limit,
    filters: appliedFilters({
      status: statusScope.label,
      hiddenByStatus,
      mission: mission.label,
      limit: paging.limit,
    }),
  });
}

/**
 * `GET /intents/{id}` — accepts a uuid, `IN-000001` or the bare code.
 *
 * `logs: false` mirrors the provider's `?logs=0` (API 10.0.0): the `work_logs` key is
 * omitted entirely, not answered as `[]` — so a caller can tell "no tail requested"
 * from "tail requested and empty".
 *
 * API 10.1.0: the context bundle rides along by default (`bundle: false`
 * mirrors `?bundle=0` and omits the key whole), and `slim: true` mirrors `?slim=1` —
 * the freshness probe, which wins over `logs`/`bundle` exactly as the provider's
 * query resolution does.
 */
export async function getIntent(
  ctx: LocalContext,
  idOrNumber: string,
  options?: { logs?: boolean; bundle?: boolean; slim?: boolean },
): Promise<unknown> {
  const file = await requireIntentFile(ctx, idOrNumber);
  if (options?.slim) return { data: await intentSlimShape(ctx, file) };
  const number = file.frontmatter.intent_number;
  const shape = { ...intentShape(ctx, file), last_log_id: await lastLogId(ctx, number) };
  const logs = options?.logs === false ? {} : { work_logs: await itemWorkLogs(ctx, number) };
  const bundle =
    options?.bundle === false ? {} : { bundle: await intentBundle(ctx, file) };
  return { data: { ...shape, ...logs, ...bundle } };
}

/**
 * `POST /intents` — `area_ids` DECLARES the intent's areas at creation, exactly as on
 * {@link updateIntent}: each entry a slug or an area uuid, kept as slugs in the `areas`
 * frontmatter. When absent, `area_id` (workspace-context derivation) gives the intent a
 * single area.
 */
export async function createIntent(
  ctx: LocalContext,
  data: {
    name: string;
    outcome?: string;
    design?: string;
    plan?: string;
    status?: string;
    area_id?: string;
    area_ids?: string[];
  },
): Promise<unknown> {
  const name = (data.name ?? '').trim();
  if (name.length === 0) {
    throw validationError('Intent creation', 'name is required.');
  }

  const status = assertIntentStatus(data.status ?? 'new');
  let areas: string[];
  if (data.area_ids !== undefined) {
    // Resolve every ref (slug or uuid) before writing any — a bad entry must fail the
    // whole create, like the provider's 422, not create an intent with a partial set.
    const slugs: string[] = [];
    for (const ref of data.area_ids) {
      slugs.push((await resolveAreaRef(ctx, ref)).slug);
    }
    areas = [...new Set(slugs)];
  } else {
    areas = await resolveAreaSlugs(ctx, data.area_id);
  }
  const now = nowIso();

  const created = await ctx.store.createEntity('intent', (intentNumber) => ({
    frontmatter: {
      id: newId(),
      intent_number: intentNumber,
      name,
      status,
      design: data.design?.trim() || null,
      plan: data.plan?.trim() || null,
      mission: null,
      mission_position: null,
      orbit: null,
      roadmap_priority: 'parking lot',
      areas,
      assigned_agent: null,
      assigned_user: null,
      created_by: ctx.identity.actor.stamp,
      created_at: now,
      updated_at: now,
    } satisfies IntentRecord,
    content: { outcome: data.outcome?.trim() || null },
  }));

  // The create echo carries the same context bundle as show (API 10.1.0).
  return {
    data: { ...intentShape(ctx, created), bundle: await intentBundle(ctx, created) },
  };
}

/**
 * `PATCH /intents/{id}` — name, outcome (the body), design, plan, the status ladder,
 * and (API 10.0.0) `area_ids`: the DECLARED areas, each entry a slug or an area uuid,
 * replacing the declared set — the local `intent_area` pivot is the `areas` frontmatter
 * list, kept as slugs (local relations are slugs, never uuids).
 *
 * A status change is gated by the rules layer exactly as the cloud gates it (log required,
 * content floor, open items, outcomes required/unverified); the caller's `logs[]` and the
 * authored `status_change` / `outcomes_change` entries land in `IN-….log.md`, and a
 * successful transition answers with the `phase_validation` guidance beside `data`.
 */
export async function updateIntent(
  ctx: LocalContext,
  idOrNumber: string,
  data: {
    name?: string;
    outcome?: string;
    design?: string;
    plan?: string;
    status?: string;
    roadmap_priority?: string;
    area_ids?: string[];
    logs?: ReadonlyArray<{ type: string; content: string }>;
    close_with_open_items?: string;
  },
): Promise<unknown> {
  return ctx.store.transaction('write', async () => {
    const file = await requireIntentFile(ctx, idOrNumber);
    const intentNumber = file.frontmatter.intent_number;
    const logs = checkCallerLogs(data.logs);

    const reader = createFilesRulesReader(ctx);
    const view = await reader.readIntent(intentNumber);
    if (!view) throw new Error(`Intent ${intentNumber} vanished while it was being updated.`);
    const gate = await planIntentUpdate(reader, view, {
      status: data.status ?? null,
      ...(data.outcome !== undefined ? { outcome: data.outcome.trim() } : {}),
      close_with_open_items: data.close_with_open_items ?? null,
      logs,
      actor: ctx.identity.actor.name,
    });
    if (gate.refused) {
      throw refusalWithGuidance(gate.refused, view, data.status ?? view.status);
    }
    const plan = gate.plan;

    let touched = logs.length > 0;

    if (data.name !== undefined) {
      const name = data.name.trim();
      if (name.length === 0) {
        throw validationError('Intent update', 'name must not be empty.');
      }
      file.frontmatter.name = name;
      touched = true;
    }
    if (data.status !== undefined) {
      file.frontmatter.status = data.status as IntentRecord['status'];
      touched = true;
    }
    if (data.roadmap_priority !== undefined) {
      // The lane the roadmap orders by (API 10.14.0). Local mode has no roadmap board, but
      // the column is part of every intent payload, so the value has to be writable and
      // validated here too — otherwise the two modes disagree on what an intent even holds.
      file.frontmatter.roadmap_priority = assertRoadmapPriority(data.roadmap_priority);
      touched = true;
    }
    if (data.outcome !== undefined) {
      file.content.outcome = data.outcome.trim() || null;
      touched = true;
    }
    if (data.design !== undefined) {
      file.frontmatter.design = data.design.trim() || null;
      touched = true;
    }
    if (data.plan !== undefined) {
      file.frontmatter.plan = data.plan.trim() || null;
      touched = true;
    }
    if (data.area_ids !== undefined) {
      // Resolve every ref (slug or uuid) before writing any — a bad entry must fail the
      // whole declaration, like the provider's 422, not leave a half-replaced set.
      const slugs: string[] = [];
      for (const ref of data.area_ids) {
        slugs.push((await resolveAreaRef(ctx, ref)).slug);
      }
      file.frontmatter.areas = [...new Set(slugs)];
      touched = true;
    }

    if (!touched) {
      throw validationError(
        'Intent update',
        'at least one of name, outcome, design, plan, status, roadmap_priority, area_ids ' +
          'or logs must be provided.',
      );
    }

    // The close choice's side effects land BEFORE the status flips (the cloud's order).
    await applyCloseChoice(ctx, plan);

    file.frontmatter.updated_at = nowIso();
    await ctx.store.writeEntity(file);
    await appendEntriesToLogFile(ctx, intentNumber, plan.entries);

    const guidance =
      plan.statusChanging && data.status !== undefined
        ? await phaseValidationFor(reader, intentNumber, plan.previousStatus, data.status)
        : null;

    return withInstructions(
      {
        data: {
          ...intentShape(ctx, file),
          last_log_id: await lastLogId(ctx, intentNumber),
        },
      },
      guidance,
    );
  });
}

/**
 * `close_with_open_items=relocate|cancel`: relocate moves every open item to the workspace
 * backlog (no intent); cancel closes the open ISSUES as `wont_fix` with their own authored
 * `status_change` entry. `force` (and no choice) leave the items alone.
 */
async function applyCloseChoice(
  ctx: LocalContext,
  plan: IntentUpdatePlan,
): Promise<void> {
  for (const item of plan.relocate) {
    const file = await ctx.store.requireEntity(item.number);
    const record = linkable(file);
    Object.assign(record, applyIntentLink(record, null));
    record.updated_at = nowIso();
    await ctx.store.writeEntity(file);
  }
  for (const cancelled of plan.cancelIssues) {
    const file = (await ctx.store.requireEntity(cancelled.number)) as FoundEntity<'issue'>;
    file.frontmatter.status = 'wont_fix';
    file.frontmatter.resolved_by = ctx.identity.actor.stamp;
    file.frontmatter.delivery_status = null;
    file.frontmatter.updated_at = nowIso();
    await ctx.store.writeEntity(file);
    await appendEntriesToLogFile(ctx, cancelled.number, [cancelled.entry]);
  }
}

/**
 * `POST /intents/{id}/items` — attach a task or issue to the intent.
 * Rule 4: linking to an intent clears the item's direct mission.
 */
export async function linkIntentItem(
  ctx: LocalContext,
  idOrNumber: string,
  data: { item_type: string; item_id: string },
): Promise<unknown> {
  const file = await requireIntentFile(ctx, idOrNumber);
  const itemType = assertEnum('item type', data.item_type, INTENT_ITEM_TYPES) as
    | 'task'
    | 'issue';
  const item = await requireItem(ctx, itemType, data.item_id);

  const record = linkable(item);
  Object.assign(record, applyIntentLink(record, file.frontmatter.intent_number));
  record.updated_at = nowIso();
  await ctx.store.writeEntity(item);

  return linkEnvelope('intent', file.frontmatter, itemType, item, true);
}

/** `DELETE /intents/{id}/items` — detach a task or issue from the intent. */
export async function unlinkIntentItem(
  ctx: LocalContext,
  idOrNumber: string,
  data: { item_type: string; item_id: string },
): Promise<unknown> {
  const file = await requireIntentFile(ctx, idOrNumber);
  const itemType = assertEnum('item type', data.item_type, INTENT_ITEM_TYPES) as
    | 'task'
    | 'issue';
  const item = await requireItem(ctx, itemType, data.item_id);
  const intentNumber = file.frontmatter.intent_number;

  const record = linkable(item);
  if ((record.intent ?? null) !== intentNumber) {
    throw validationError(
      'Intent link',
      `${itemNumberOf(item)} is not linked to intent ${intentNumber}.`,
      { intent: intentNumber, item: itemNumberOf(item) },
    );
  }

  Object.assign(record, applyIntentLink(record, null));
  record.updated_at = nowIso();
  await ctx.store.writeEntity(item);

  return linkEnvelope('intent', file.frontmatter, itemType, item, false);
}

// ── Missions ────────────────────────────────────────────────────────────────

/** `GET /missions` — workspace-scoped, every assignee; no area dimension (API 9.0.0). */
export async function listMissions(
  ctx: LocalContext,
  options?: { status?: string; limit?: string | number; cursor?: string },
): Promise<unknown> {
  const paging = resolvePaging(options);
  const statusScope = resolveStatusScope(options?.status, DEFAULT_STATUSES.mission);

  let hiddenByStatus = 0;
  const rows = (await ctx.store.listEntities('mission'))
    .filter((file) => {
      if (keepStatus(statusScope, file.frontmatter.status)) return true;
      hiddenByStatus += 1;
      return false;
    })
    .sort(byNumber((file) => file.frontmatter.mission_number))
    .map((file) => missionShape(ctx, file));

  return listEnvelope({
    rows,
    workspace: ctx.workspace,
    offset: paging.offset,
    limit: paging.limit,
    filters: appliedFilters({
      status: statusScope.label,
      hiddenByStatus,
      limit: paging.limit,
    }),
  });
}

/**
 * `GET /missions/{id}` — the mission plus its aggregated membership: every intent,
 * task, issue and idea that points at it directly, plus the tasks/issues that belong
 * to it transitively through one of its intents.
 */
export async function getMission(
  ctx: LocalContext,
  idOrNumber: string,
): Promise<unknown> {
  const file = await requireMissionFile(ctx, idOrNumber);
  const items = await collectMissionItems(ctx, file.frontmatter.mission_number);

  return {
    data: {
      ...missionShape(ctx, file),
      // Freshness pair, second half (API 10.1.0) — mission SHOW only, exactly where
      // the provider adds it (list and create rows stay without it).
      last_log_id: await lastLogId(ctx, file.frontmatter.mission_number),
      work_logs: await itemWorkLogs(ctx, file.frontmatter.mission_number),
      items,
      items_count:
        items.intents.length +
        items.tasks.length +
        items.issues.length +
        items.ideas.length,
    },
  };
}

/** `POST /missions`. */
export async function createMission(
  ctx: LocalContext,
  data: {
    name: string;
    description?: string;
    outcome?: string;
    end_date?: string;
    area_id?: string;
  },
): Promise<unknown> {
  const name = (data.name ?? '').trim();
  if (name.length === 0) {
    throw validationError('Mission creation', 'name is required.');
  }

  const existing = await ctx.store.listEntities('mission');
  const sortOrder = existing.reduce(
    (max, file) => Math.max(max, Number(file.frontmatter.sort_order ?? 0)),
    0,
  ) + 1;
  const now = nowIso();

  const created = await ctx.store.createEntity('mission', (missionNumber) => ({
    frontmatter: {
      id: newId(),
      mission_number: missionNumber,
      name,
      status: 'new',
      outcome: data.outcome?.trim() || null,
      start_date: null,
      end_date: data.end_date ?? null,
      sort_order: sortOrder,
      created_by: ctx.identity.actor.stamp,
      created_at: now,
      updated_at: now,
    } satisfies MissionRecord,
    content: { description: data.description?.trim() || null },
  }));

  return { data: missionShape(ctx, created, { metadata: null }) };
}

/**
 * `PATCH /missions/{id}` — name, description (the body), outcome and end date, plus the
 * caller's `logs[]` (content-guarded like `orbitmap log`).
 */
export async function updateMission(
  ctx: LocalContext,
  idOrNumber: string,
  data: {
    name?: string;
    description?: string;
    outcome?: string;
    end_date?: string;
    logs?: ReadonlyArray<{ type: string; content: string }>;
  },
): Promise<unknown> {
  return ctx.store.transaction('write', async () => {
    const file = await requireMissionFile(ctx, idOrNumber);
    const logs = checkCallerLogs(data.logs);
    let touched = logs.length > 0;

    if (data.name !== undefined) {
      const name = data.name.trim();
      if (name.length === 0) {
        throw validationError('Mission update', 'name must not be empty.');
      }
      file.frontmatter.name = name;
      touched = true;
    }
    if (data.outcome !== undefined) {
      file.frontmatter.outcome = data.outcome.trim() || null;
      touched = true;
    }
    if (data.end_date !== undefined) {
      file.frontmatter.end_date = data.end_date || null;
      touched = true;
    }
    if (data.description !== undefined) {
      file.content.description = data.description.trim() || null;
      touched = true;
    }

    if (!touched) {
      throw validationError(
        'Mission update',
        'at least one of name, description, outcome, end_date or logs must be provided.',
      );
    }

    // Guard the whole batch before writing any of it: a rejected entry leaves nothing behind.
    for (const entry of logs) {
      await logItemWork(ctx, 'mission', file.frontmatter.mission_number, entry.type, entry.content);
    }

    file.frontmatter.updated_at = nowIso();
    await ctx.store.writeEntity(file);

    return { data: missionShape(ctx, file) };
  });
}

/**
 * `PATCH /missions/{id}/status` — gated by the rules layer (log required, archive only from
 * completed, content floor, one active mission); the caller's `logs[]` and the authored
 * `status_change` entry land in `MS-….log.md`.
 *
 * Completing or cancelling takes the unfinished work out of the mission: to
 * `move_target_mission_id`, or to the backlog without one. Finished items stay.
 */
export async function setMissionStatus(
  ctx: LocalContext,
  idOrNumber: string,
  data: {
    status: string;
    move_target_mission_id?: string;
    logs?: ReadonlyArray<{ type: string; content: string }>;
  },
): Promise<unknown> {
  return ctx.store.transaction('write', async () => {
    const file = await requireMissionFile(ctx, idOrNumber);
    const missionNumber = file.frontmatter.mission_number;
    const logs = checkCallerLogs(data.logs);

    const reader = createFilesRulesReader(ctx);
    const view = await reader.readMission(missionNumber);
    if (!view) throw new Error(`Mission ${missionNumber} vanished while its status was being set.`);
    const gate = await planMissionStatusChange(reader, view, {
      status: data.status,
      logs,
      actor: ctx.identity.actor.name,
    });
    if (gate.refused) throw gate.refused;
    const status = data.status as MissionRecord['status'];

    let target: MissionFile | undefined;
    if (data.move_target_mission_id) {
      target = await requireMissionFile(ctx, data.move_target_mission_id);
      if (target.frontmatter.mission_number === missionNumber) {
        throw validationError(
          'Mission item move',
          `cannot move the items of ${missionNumber} to itself.`,
        );
      }
    }

    const closing = status === 'completed' || status === 'cancelled';
    if (closing && target && !['new', 'active'].includes(target.frontmatter.status)) {
      throw new OrbitMapAPIError(
        'The target mission must be an open mission in the same workspace.',
        'MISSION_INVALID_MOVE_TARGET',
        422,
      );
    }
    // Before the status line, so the log reads: what was moved, then the close.
    if (closing) await relocateUnfinishedWork(ctx, file, target);

    file.frontmatter.status = status;
    if (status === 'active' && !file.frontmatter.start_date) {
      file.frontmatter.start_date = nowIso().slice(0, 10);
    }
    file.frontmatter.updated_at = nowIso();
    await ctx.store.writeEntity(file);
    await appendEntriesToLogFile(ctx, missionNumber, gate.plan.entries);

    return { data: missionShape(ctx, file) };
  });
}

/**
 * `POST /missions/{id}/items` — attach an intent, task, issue or idea to the mission.
 * Rule 4: a task/issue that already has an intent cannot take a direct mission — the
 * mission must be set on its intent instead.
 */
export async function linkMissionItem(
  ctx: LocalContext,
  idOrNumber: string,
  data: { item_type: string; item_id: string },
): Promise<unknown> {
  const file = await requireMissionFile(ctx, idOrNumber);
  const itemType = assertEnum('item type', data.item_type, MISSION_ITEM_TYPES) as
    | 'intent'
    | 'task'
    | 'issue'
    | 'idea';
  const item = await requireItem(ctx, itemType, data.item_id);
  const missionNumber = file.frontmatter.mission_number;

  const record = linkable(item);
  const now = nowIso();
  if (itemType === 'intent') {
    // A repeated link changes nothing, so it keeps the stamp: a fresh one would let it undo an
    // unlink made meanwhile on another branch.
    if (record.mission !== missionNumber) record.mission_changed_at = new Date().toISOString();
    record.mission = missionNumber;
  } else {
    Object.assign(record, applyMissionLink(record, missionNumber));
  }
  record.updated_at = now;
  await ctx.store.writeEntity(item);

  return linkEnvelope('mission', file.frontmatter, itemType, item, true);
}

/** `DELETE /missions/{id}/items` — detach an item from the mission. */
export async function unlinkMissionItem(
  ctx: LocalContext,
  idOrNumber: string,
  data: { item_type: string; item_id: string },
): Promise<unknown> {
  const file = await requireMissionFile(ctx, idOrNumber);
  const itemType = assertEnum('item type', data.item_type, MISSION_ITEM_TYPES) as
    | 'intent'
    | 'task'
    | 'issue'
    | 'idea';
  const item = await requireItem(ctx, itemType, data.item_id);
  const missionNumber = file.frontmatter.mission_number;

  const record = linkable(item);
  if ((record.mission ?? null) !== missionNumber) {
    throw validationError(
      'Mission link',
      `${itemNumberOf(item)} is not linked directly to mission ${missionNumber}.`,
      { mission: missionNumber, item: itemNumberOf(item) },
    );
  }

  const now = nowIso();
  record.mission = null;
  record.mission_position = null;
  // Milliseconds: a link and an unlink in the same second must still order.
  if (itemType === 'intent') record.mission_changed_at = new Date().toISOString();
  record.updated_at = now;
  await ctx.store.writeEntity(item);

  return linkEnvelope('mission', file.frontmatter, itemType, item, false);
}

// ── Lookups ─────────────────────────────────────────────────────────────────

/** Resolve `MS-000001`, the bare code `000001`, or the mission uuid. */
export async function requireMissionFile(
  ctx: LocalContext,
  ref: string,
): Promise<MissionFile> {
  return requirePlanningFile(ctx, 'mission', ref, 'MS', 'Mission');
}

/** Resolve `IN-000001`, the bare code `000001`, or the intent uuid. */
export async function requireIntentFile(
  ctx: LocalContext,
  ref: string,
): Promise<IntentFile> {
  return requirePlanningFile(ctx, 'intent', ref, 'IN', 'Intent');
}

async function requirePlanningFile<K extends 'mission' | 'intent'>(
  ctx: LocalContext,
  kind: K,
  ref: string,
  prefix: string,
  label: string,
): Promise<FoundEntity<K>> {
  const trimmed = (ref ?? '').trim();

  const numbers: string[] = [];
  if (/^[A-Za-z]{2}-/.test(trimmed)) {
    numbers.push(`${trimmed.slice(0, 2).toUpperCase()}${trimmed.slice(2).toLowerCase()}`);
  } else if (/^[0-9a-zA-Z]+$/.test(trimmed)) {
    numbers.push(`${prefix}-${trimmed.toLowerCase()}`);
  }

  for (const number of numbers) {
    const found = await ctx.store.tryReadEntity(kind, number);
    if (found) return found;
  }

  const all = await ctx.store.listEntities(kind);
  const byId = all.find((file) => file.frontmatter.id === trimmed);
  if (byId) return byId;

  throw new OrbitMapAPIError(
    `${label} \`${ref}\` was not found in this workspace.`,
    'NOT_FOUND',
    404,
  );
}

/**
 * Resolve a linkable item and assert it really is of the requested kind.
 *
 * The server accepts `item_id` as a uuid, a display number (`TS-abc123`) or the bare
 * code — so the local adapter accepts the same three forms. A bare code carries no type prefix, but `item_type` names the kind, so it
 * is tried against that kind's own prefix before the uuid scan.
 */
async function requireItem(
  ctx: LocalContext,
  itemType: 'intent' | 'task' | 'issue' | 'idea',
  itemId: string,
): Promise<FoundEntity> {
  const trimmed = (itemId ?? '').trim();
  if (trimmed.length === 0) {
    throw validationError('Item link', 'item_id is required.');
  }

  // Only a bare code is all-alphanumeric: uuids and display numbers both carry a dash.
  if (/^[0-9a-zA-Z]+$/.test(trimmed)) {
    const byCode = await ctx.store.tryReadEntity(
      itemType,
      `${ENTITY_PREFIXES[itemType]}-${trimmed}`,
    );
    if (byCode) return byCode;
  }

  const found = await ctx.store.findEntity(trimmed);
  if (!found) {
    throw new OrbitMapAPIError(
      `\`${itemId}\` was not found in this workspace.`,
      'NOT_FOUND',
      404,
    );
  }
  if (found.kind !== itemType) {
    throw validationError(
      'Item link',
      `${itemNumberOf(found)} is a ${found.kind}, not a ${itemType}.`,
    );
  }
  return found;
}

// ── Mission membership (direct links + intent-derived) ──────────────────────

interface MissionItemEntry {
  type: string;
  id: string;
  display_number: string;
  /** Nullable because ideas may be content-only (see `IdeaRecord.title`). */
  title: string | null;
  status: string;
  linked_via: string;
}

interface MissionItems {
  intents: MissionItemEntry[];
  tasks: MissionItemEntry[];
  issues: MissionItemEntry[];
  ideas: MissionItemEntry[];
}

/**
 * Walk the workspace files and collect everything that belongs to `missionNumber`:
 * items whose frontmatter `mission` points at it (`linked_via: 'direct'`), plus the
 * tasks/issues whose `intent` points at one of the mission's intents (`linked_via` =
 * that intent's number).
 */
async function collectMissionItems(
  ctx: LocalContext,
  missionNumber: string,
): Promise<MissionItems> {
  const intentFiles = await ctx.store.listEntities('intent');
  const memberIntents = intentFiles
    .map((file) => file.frontmatter)
    .filter((intent) => intent.mission === missionNumber)
    .sort((a, b) => oldestFirst(a, b, a.intent_number, b.intent_number));
  const memberIntentNumbers = new Set(
    memberIntents.map((intent) => intent.intent_number),
  );

  const via = (item: { intent?: string | null; mission?: string | null }): string | null => {
    if (item.intent && memberIntentNumbers.has(item.intent)) return item.intent;
    if (!item.intent && item.mission === missionNumber) return 'direct';
    return null;
  };

  const tasks: MissionItemEntry[] = [];
  // Tasks created in the same second keep their creation order through `sort_order`.
  const taskFiles = (await ctx.store.listEntities('task')).sort(
    (a, b) =>
      (a.frontmatter.created_at ?? '').localeCompare(b.frontmatter.created_at ?? '') ||
      Number(a.frontmatter.sort_order ?? 0) - Number(b.frontmatter.sort_order ?? 0) ||
      a.frontmatter.task_number.localeCompare(b.frontmatter.task_number),
  );
  for (const file of taskFiles) {
    const task: TaskRecord = file.frontmatter;
    const link = via(task);
    if (!link) continue;
    tasks.push({
      type: 'task',
      id: task.id,
      display_number: task.task_number,
      title: task.title,
      status: task.status,
      linked_via: link,
    });
  }

  const issues: MissionItemEntry[] = [];
  const issueFiles = (await ctx.store.listEntities('issue')).sort(
    byNumber((file) => file.frontmatter.issue_number),
  );
  for (const file of issueFiles) {
    const issue: IssueRecord = file.frontmatter;
    const link = via(issue);
    if (!link) continue;
    issues.push({
      type: 'issue',
      id: issue.id,
      display_number: issue.issue_number,
      title: issue.title,
      status: issue.status,
      linked_via: link,
    });
  }

  const ideas: MissionItemEntry[] = [];
  const ideaFiles = (await ctx.store.listEntities('idea')).sort(
    byNumber((file) => file.frontmatter.idea_number),
  );
  for (const file of ideaFiles) {
    const idea: IdeaRecord = file.frontmatter;
    if (idea.mission !== missionNumber) continue;
    ideas.push({
      type: 'idea',
      id: idea.id,
      display_number: idea.idea_number,
      title: idea.title,
      status: idea.status,
      linked_via: 'direct',
    });
  }

  return {
    intents: memberIntents.map((intent) => ({
      type: 'intent',
      id: intent.id,
      display_number: intent.intent_number,
      title: intent.name,
      status: intent.status,
      linked_via: 'direct',
    })),
    tasks,
    issues,
    ideas,
  };
}

/**
 * Take the unfinished work out of a mission that is being completed or cancelled: to `to`, or to the
 * backlog (no mission) without one. Finished items stay as the record of what the mission delivered.
 * The summary line goes to the log of both missions, as in the cloud.
 */
async function relocateUnfinishedWork(ctx: LocalContext, from: MissionFile, to: MissionFile | undefined): Promise<void> {
  const ref = ({ frontmatter }: MissionFile) => ({
    type: 'mission',
    id: frontmatter.id,
    number: frontmatter.mission_number,
  });
  const [source, target] = [ref(from), to ? ref(to) : null];
  const unfinished: Record<'intent' | 'task' | 'issue' | 'idea', (record: LinkableRecord) => boolean> = {
    intent: ({ status }) => !INTENT_TERMINAL_STATUSES.includes(String(status)),
    task: ({ status }) => !FINISHED_TASK_STATUSES.includes(String(status)),
    issue: ({ status, delivery_status }) =>
      isOpenIssue({ status: String(status), delivery_status: delivery_status as string | null | undefined }),
    idea: ({ status }) => !['used', 'rejected'].includes(String(status)),
  };
  const timestamp = nowIso();
  const moved: Array<{ type: string; id: string; number: string }> = [];

  const record = async (): Promise<void> => {
    if (moved.length === 0) return;
    const entry = {
      type: 'membership_change' as const,
      content:
        `Relocated ${moved.length} items from mission ${source.number}` +
        `${target ? ` to mission ${target.number}` : ''} by ${ctx.identity.actor.name}.`,
      metadata: { items: moved, from: source, to: target },
    };
    await appendEntriesToLogFile(ctx, source.number, [entry]);
    if (target) await appendEntriesToLogFile(ctx, target.number, [entry]);
  };

  try {
    for (const kind of ['intent', 'task', 'issue', 'idea'] as const) {
      for (const file of await ctx.store.listEntities(kind)) {
        const item = linkable(file);
        if (item.mission !== source.number || !unfinished[kind](item)) continue;
        item.mission = target?.number ?? null;
        if (kind === 'intent') item.mission_changed_at = new Date().toISOString();
        else item.mission_position = null;
        item.updated_at = timestamp;
        await ctx.store.writeEntity(file);
        moved.push({ type: kind, id: String(item.id), number: itemNumberOf(file) });
      }
    }
  } catch (error) {
    // Files have no rollback: what did move stays moved, so it goes on record. (In Postgres the
    // transaction is gone with everything in it, this entry included.)
    await record().catch(() => undefined);
    throw error;
  }
  await record();
}

// ── Envelope builders (mission/intent specific) ─────────────────────────────

/** `created_by` block: the stored creator; a record without a known one shows the current person. */
function createdByShape(
  ctx: LocalContext,
  stamp: string | null | undefined,
): { type: string; id: string | number; name: string } {
  const { type, id, name } = ctx.identity.authorOf(stamp) ?? ctx.identity.actor;
  return { type, id, name };
}

/**
 * Mission in the API's envelope shape (fixtures `mission-create`, `mission-show`,
 * `missions-list`). `description` is the file body; `metadata` is a server-only
 * concept and carries the fixtures' placeholder.
 */
function missionShape(
  ctx: LocalContext,
  file: MissionFile,
  options: { metadata?: unknown } = {},
): Record<string, unknown> {
  const mission = file.frontmatter;
  return {
    id: mission.id,
    mission_number: stripEntityPrefix(mission.mission_number),
    display_number: mission.mission_number,
    name: mission.name,
    description: file.content.description,
    outcome: mission.outcome ?? null,
    status: mission.status,
    workspace_id: ctx.workspace.workspace_id,
    start_date: mission.start_date ?? null,
    end_date: mission.end_date ?? null,
    created_by: createdByShape(ctx, mission.created_by),
    metadata: options.metadata === undefined ? [] : options.metadata,
    created_at: mission.created_at,
    updated_at: mission.updated_at,
  };
}

/**
 * Intent in the API's envelope shape (fixtures `intent-create`, `intent-show`,
 * `intents-list`). `outcome` is the file body; `design` and `plan` are frontmatter
 * fields (the body slot is already taken by `outcome`); relations are entity numbers.
 *
 * `area_ids` appears ONLY when declared areas exist — exactly the provider's rule (the
 * key rides along when `intent_area` pivot rows exist). Locally the entries are area
 * SLUGS, not uuids — the one declared divergence of this key.
 */
function intentShape(
  ctx: LocalContext,
  file: IntentFile,
): Record<string, unknown> {
  const intent = file.frontmatter;
  const declaredAreas =
    (intent.areas ?? []).length > 0 ? { area_ids: [...intent.areas] } : {};
  return {
    ...declaredAreas,
    id: intent.id,
    intent_number: stripEntityPrefix(intent.intent_number),
    display_number: intent.intent_number,
    name: intent.name,
    outcome: file.content.outcome,
    outcomes_summary: OutcomesList.parse(file.content.outcome) ? OutcomesList.summary(file.content.outcome) : null,
    design: intent.design ?? null,
    plan: intent.plan ?? null,
    status: intent.status,
    // API 10.14.0: every intent payload names its roadmap lane. Intents written before the
    // field existed default to the same lane the provider does at creation.
    roadmap_priority: intent.roadmap_priority ?? 'parking lot',
    workspace_id: ctx.workspace.workspace_id,
    orbit_id: null,
    mission_id: intent.mission ?? null,
    assigned_user_id: ctx.identity.userIdOf(intent.assigned_user),
    assigned_agent_id: ctx.identity.agentIdOf(intent.assigned_agent),
    created_by: createdByShape(ctx, intent.created_by),
    metadata: [],
    created_at: intent.created_at,
    updated_at: intent.updated_at,
    // Freshness pair, second half (API 10.1.0). Show/update/slim fill it from the log file;
    // list and create rows honestly carry `null` (a new intent has no log).
    last_log_id: null,
  };
}

// ── Context bundle + freshness probe (API 10.1.0) ───────────────────────────

/** Provider parity: the bundle's sibling-intent list is capped at 10. */
const SIBLING_CAP = 10;

/**
 * The context bundle riding on intent show and create — TL;DRs and handles only,
 * never bodies, mirroring the cloud's intent bundle.
 *
 * Local divergences (all forced by the local data model, not choices):
 * - `available_docs` is always `[]`: local documents are workspace-scoped,
 *   so there are no area documents to list — they all land in `workspace_knowledge`.
 * - `workspace_knowledge` ignores publish status: every document qualifies where the
 *   provider filters `published`.
 * - `orbit_docs` is always `[]` and siblings only ever share a MISSION: orbits are out
 *   of scope for local mode (`orbit_id` is always `null`).
 */
async function intentBundle(
  ctx: LocalContext,
  file: IntentFile,
): Promise<Record<string, unknown>> {
  const intent = file.frontmatter;

  const docs = [...(await ctx.store.listDocuments())].sort((a, b) =>
    a.frontmatter.title.toLowerCase().localeCompare(b.frontmatter.title.toLowerCase()),
  );
  const workspaceKnowledge = docs.map((doc) => ({
    slug: doc.frontmatter.slug,
    title: doc.frontmatter.title,
    when_to_use: doc.frontmatter.context ?? null,
    scope: 'workspace',
  }));

  const siblings = !intent.mission
    ? []
    : (await ctx.store.listEntities('intent'))
        .filter(
          (entry) =>
            entry.frontmatter.mission === intent.mission &&
            entry.frontmatter.intent_number !== intent.intent_number,
        )
        .sort(byNumber((entry) => entry.frontmatter.intent_number))
        .slice(0, SIBLING_CAP)
        .map((entry) => ({
          number: entry.frontmatter.intent_number,
          name: entry.frontmatter.name,
          status: entry.frontmatter.status,
          outcome_tldr: extractTldr(entry.content.outcome ?? '').tldr,
        }));

  const tasks = (await ctx.store.listEntities('task', { intent: intent.intent_number }))
    .filter(
      (entry) =>
        entry.frontmatter.intent === intent.intent_number &&
        entry.frontmatter.parent_task === null,
    )
    .sort(byNumber((entry) => entry.frontmatter.task_number));
  const issues = (await ctx.store.listEntities('issue', { intent: intent.intent_number }))
    .filter((entry) => entry.frontmatter.intent === intent.intent_number)
    .sort(byNumber((entry) => entry.frontmatter.issue_number));
  const items = [
    ...tasks.map((entry) => ({
      number: entry.frontmatter.task_number,
      title: entry.frontmatter.title,
      status: entry.frontmatter.status,
      area: entry.area,
    })),
    ...issues.map((entry) => ({
      number: entry.frontmatter.issue_number,
      title: entry.frontmatter.title ?? '',
      status: entry.frontmatter.status,
      area: entry.area,
    })),
  ];

  return {
    available_docs: [],
    workspace_knowledge: workspaceKnowledge,
    orbit_docs: [],
    mission: await bundleMission(ctx, intent.mission),
    siblings,
    items,
  };
}

/** The linked mission as a handle — `null` when the intent has none (or it dangles). */
async function bundleMission(
  ctx: LocalContext,
  missionNumber: string | null,
): Promise<Record<string, unknown> | null> {
  if (!missionNumber) return null;
  const mission = (await ctx.store.listEntities('mission')).find(
    (entry) => entry.frontmatter.mission_number === missionNumber,
  );
  if (!mission) return null;
  return {
    number: mission.frontmatter.mission_number,
    name: mission.frontmatter.name,
    status: mission.frontmatter.status,
    outcome_tldr: extractTldr(mission.frontmatter.outcome).tldr,
  };
}

/**
 * The `slim=1` freshness probe — parity with the cloud's slim intent:
 * handle + TL;DRs + areas + mission handle + task counts + the freshness pair.
 *
 * `task_counts` is a status→count map that serializes as a JSON OBJECT even when
 * empty (`{}`, never `[]`), keys sorted — the provider sorts them for a stable shape.
 */
async function intentSlimShape(
  ctx: LocalContext,
  file: IntentFile,
): Promise<Record<string, unknown>> {
  const intent = file.frontmatter;

  const counts: Record<string, number> = {};
  for (const entry of await ctx.store.listEntities('task', { intent: intent.intent_number })) {
    const task = entry.frontmatter;
    if (task.intent !== intent.intent_number || task.parent_task !== null) continue;
    counts[task.status] = (counts[task.status] ?? 0) + 1;
  }
  const taskCounts: Record<string, number> = {};
  for (const status of Object.keys(counts).sort()) taskCounts[status] = counts[status];

  return {
    number: intent.intent_number,
    name: intent.name,
    status: intent.status,
    outcome_tldr: extractTldr(file.content.outcome ?? '').tldr,
    design_tldr: extractTldr(intent.design).tldr,
    plan_tldr: extractTldr(intent.plan).tldr,
    areas: [...(intent.areas ?? [])].sort(),
    mission: intent.mission ?? null,
    task_counts: taskCounts,
    updated_at: intent.updated_at,
    last_log_id: await lastLogId(ctx, intent.intent_number),
  };
}

/** `POST|DELETE /{missions|intents}/{id}/items` envelope. */
function linkEnvelope(
  parentType: 'mission' | 'intent',
  parent: MissionRecord | IntentRecord,
  itemType: string,
  item: FoundEntity,
  linked: boolean,
): { data: Record<string, unknown> } {
  const parentNumber =
    parentType === 'mission'
      ? (parent as MissionRecord).mission_number
      : (parent as IntentRecord).intent_number;

  return {
    data: {
      [`${parentType}_id`]: parent.id,
      [`${parentType}_number`]: stripEntityPrefix(parentNumber),
      display_number: parentNumber,
      item_type: itemType,
      item_id: String((item.frontmatter as LocalRecord).id ?? ''),
      item_number: itemNumberOf(item),
      linked,
      unlinked: !linked,
    },
  };
}

// ── Internals ───────────────────────────────────────────────────────────────

/** Any record that can carry `intent` / `mission` references (task, issue, idea, intent). */
type LinkableRecord = LocalRecord & {
  intent?: string | null;
  mission?: string | null;
  mission_position?: number | null;
  mission_changed_at?: string | null;
};

/** The located entity's frontmatter, viewed as a linkable record (same object). */
function linkable(item: FoundEntity): LinkableRecord {
  return item.frontmatter as unknown as LinkableRecord;
}

/** The entity number of any located entity (`TS-…`, `IS-…`, `ID-…`, `IN-…`, `MS-…`). */
function itemNumberOf(item: FoundEntity): string {
  const record = item.frontmatter as LocalRecord;
  const value =
    record.task_number ??
    record.issue_number ??
    record.idea_number ??
    record.intent_number ??
    record.mission_number ??
    record.vibe_number;
  return typeof value === 'string' ? value : String(record.id ?? '');
}

/**
 * Area slugs for the `areas` frontmatter list — the local `intent_area` pivot.
 *
 * DECLARED areas only (API 10.0.0): an area lands here when the caller explicitly named
 * one, never as a context-directory default. The provider carries `area_ids` on an
 * intent only when pivot rows exist, and the `/context` matching material falls back to
 * task-DERIVED areas for undeclared intents — silently declaring the context area on
 * create would break both behaviours.
 */
async function resolveAreaSlugs(
  ctx: LocalContext,
  areaId?: string,
): Promise<string[]> {
  if (areaId) return [(await resolveAreaRef(ctx, areaId)).slug];
  return [];
}



/** Oldest first by `created_at` — entity codes are random, so the number is no order. */
function byNumber<T extends { frontmatter: { created_at?: string } }>(
  pick: (item: T) => string,
): (a: T, b: T) => number {
  return (a, b) => oldestFirst(a.frontmatter, b.frontmatter, pick(a), pick(b));
}
