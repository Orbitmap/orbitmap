/**
 * Status-change gates — what the server refuses on a status change, in the server's order
 * (intent update, mission status change, the issue/idea status maps).
 *
 * Every function here is pure over (reader, current entity, requested change, caller logs):
 * it returns either a REFUSAL (an `OrbitMapAPIError` carrying the server's code, message and
 * 422 status, nothing written) or a PLAN — the entries the server authors plus the side
 * effects the storage must apply. Nothing here writes.
 *
 * Refusal payload: the server puts `open_items` / `problems` / `lines` BESIDE `error.code` on the
 * error object; `OrbitMapAPIError` has only `details`, so they travel in `details`. The
 * server-composed `instructions` sibling is NOT ported — files mode has no
 * composer; it is left unset.
 */

import { ISSUE_STATUS_TRANSITIONS } from '../enums.js';
import { OrbitMapAPIError, VALIDATION_ERROR, VALIDATION_STATUS } from '../errors.js';
import { outcomesChangeForUpdate, statusChangeEntry, type AuthoredEntry } from './authored-entries.js';
import { RECENT_WINDOW, rejectWorkLogContent } from './content-guard.js';
import { OutcomesList } from './outcomes-list.js';
import { FINISHED_TASK_STATUSES } from './parent-completable.js';
import type { IntentView, LogTarget, MissionView, RulesReader } from './reader.js';

export const INTENT_STATUS_LOG_REQUIRED = 'INTENT_STATUS_LOG_REQUIRED';
export const INTENT_CLOSE_OPEN_ITEMS = 'INTENT_CLOSE_OPEN_ITEMS';
export const INTENT_OUTCOMES_REQUIRED = 'INTENT_OUTCOMES_REQUIRED';
export const INTENT_OUTCOMES_UNVERIFIED = 'INTENT_OUTCOMES_UNVERIFIED';
export const INTENT_CLOSED = 'INTENT_CLOSED';
export const MISSION_STATUS_LOG_REQUIRED = 'MISSION_STATUS_LOG_REQUIRED';
export const MISSION_ARCHIVE_REQUIRES_COMPLETED = 'MISSION_ARCHIVE_REQUIRES_COMPLETED';
export const MISSION_ALREADY_ACTIVE = 'MISSION_ALREADY_ACTIVE';
export const INVALID_TRANSITION = 'INVALID_TRANSITION';
export const INVALID_STATUS_TRANSITION = 'INVALID_STATUS_TRANSITION';

/** The caller-authorable log types — the types that count as "something was logged". */
const CALLER_LOG_TYPES: readonly string[] = ['note', 'code_change', 'decision', 'blocker'];

/** The intent statuses that close it. */
export const INTENT_TERMINAL_STATUSES: readonly string[] = ['done', 'cancelled'];

/**
 * A closed intent takes no new work: creating a task or an issue in a `done` or `cancelled` intent
 * would quietly reopen finished scope. Linking existing work to it stays allowed, as in the cloud.
 */
export function assertIntentOpen(intent: { number: string; status: string }): void {
  if (!INTENT_TERMINAL_STATUSES.includes(intent.status)) return;
  throw new OrbitMapAPIError(
    `Intent '${intent.number}' is ${intent.status}; reopen it or frame a new intent.`,
    INTENT_CLOSED,
    422,
  );
}

export const CLOSE_WITH_OPEN_ITEMS_CHOICES = ['relocate', 'cancel', 'force'] as const;
export type CloseWithOpenItems = (typeof CLOSE_WITH_OPEN_ITEMS_CHOICES)[number];

export const INTENT_STATUSES = ['new', 'design', 'plan', 'build', 'in_review', 'done', 'cancelled'];
export const MISSION_TARGET_STATUSES = ['active', 'completed', 'cancelled', 'archived'];
export const IDEA_STATUSES = ['pending', 'accepted', 'used', 'rejected'];
export const DELIVERY_STATUSES = ['on_branch', 'merged', 'released'];

/** The server's idea-status transition graph. */
export const IDEA_STATUS_TRANSITIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  pending: ['accepted', 'used', 'rejected'],
  accepted: ['used', 'rejected'],
  used: ['pending'],
  rejected: ['pending'],
});

/** A caller-authored log entry carried by the transition request. */
export interface CallerLogEntry {
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export type GateResult<P> = { refused: OrbitMapAPIError } | { refused: null; plan: P };

const refuse = (
  code: string,
  message: string,
  details?: Record<string, unknown>,
): { refused: OrbitMapAPIError } => ({
  refused: new OrbitMapAPIError(message, code, VALIDATION_STATUS, details),
});

const ok = <P>(plan: P): { refused: null; plan: P } => ({ refused: null, plan });

/** Caller-authored entries on the target since its last transition (the softened log gate). */
async function hasCallerEntrySinceLastTransition(
  reader: RulesReader,
  target: LogTarget,
): Promise<boolean> {
  const since = await reader.readLogSinceLastStatusChange(target);
  return since.some((e) => CALLER_LOG_TYPES.includes(e.type));
}

/** The content floor over the caller's batch, against the target's recent entries. */
async function contentRefusal(
  reader: RulesReader,
  target: LogTarget,
  logs: readonly CallerLogEntry[],
): Promise<{ refused: OrbitMapAPIError } | null> {
  if (logs.length === 0) return null;
  const recent = (await reader.readWorkLog(target)).slice(-RECENT_WINDOW).map((e) => e.content);
  const rejection = rejectWorkLogContent(logs, recent, target.kind);
  return rejection ? refuse(rejection.code, rejection.message) : null;
}

// ────────────────────────────────────────────────────────────────────────────
// Intent
// ────────────────────────────────────────────────────────────────────────────

/** An open child item, reduced to identifiers and enums (never titles). */
export interface OpenItem {
  kind: 'task' | 'issue';
  number: string;
  status: string;
  /** Issues only. */
  delivery_status?: string | null;
}

export interface IntentUpdateRequest {
  /** The requested status; `null`/`undefined`/equal-to-current is not a transition. */
  status?: string | null;
  /** Present when the request writes the outcome field (even to `null`). */
  outcome?: string | null;
  close_with_open_items?: string | null;
  /** The caller's `logs[]` batch. */
  logs?: readonly CallerLogEntry[];
  /** Display name stamped into the authored lines; the server falls back to `system`. */
  actor?: string | null;
}

export interface IntentUpdatePlan {
  statusChanging: boolean;
  previousStatus: string;
  /** Caller logs first, then `status_change`, then `outcomes_change` — the server's write order. */
  entries: Array<CallerLogEntry | AuthoredEntry>;
  /** Only the authored entries, for storages that write the two kinds separately. */
  authored: AuthoredEntry[];
  /** The choice that actually applies (`null` when there were no open items to apply it to). */
  appliedChoice: CloseWithOpenItems | null;
  /**
   * `relocate`: every open item moves to the Backlog (`intent_id` null) BEFORE the status flips;
   * the storage also writes the membership_change rows (not authored here).
   */
  relocate: OpenItem[];
  /**
   * `cancel`: open ISSUES become `wont_fix` in place (delivery cleared); tasks are untouched.
   * Each carries the `status_change` entry authored for the issue.
   */
  cancelIssues: Array<{ number: string; from: string; entry: AuthoredEntry }>;
}

/** An issue counts as open when it is not closed, or is resolved but only on a branch. */
export function isOpenIssue(issue: { status: string; delivery_status?: string | null }): boolean {
  return (
    !['resolved', 'wont_fix', 'duplicate'].includes(issue.status) ||
    (issue.status === 'resolved' && issue.delivery_status === 'on_branch')
  );
}

/** Open child items — exactly the set the server relocates when it closes an intent. */
export function openChildItems(intent: IntentView): OpenItem[] {
  const byNumber = (a: OpenItem, b: OpenItem): number => (a.number < b.number ? -1 : a.number > b.number ? 1 : 0);
  const tasks: OpenItem[] = intent.tasks
    .filter((t) => !FINISHED_TASK_STATUSES.includes(t.status))
    .map((t) => ({ kind: 'task' as const, number: t.task_number, status: t.status }))
    .sort(byNumber);
  const issues: OpenItem[] = intent.issues
    .filter(isOpenIssue)
    .map((i) => ({
      kind: 'issue' as const,
      number: i.issue_number,
      status: i.status,
      delivery_status: i.delivery_status ?? null,
    }))
    .sort(byNumber);
  return [...tasks, ...issues];
}

/**
 * Gate an intent update in the server's order: (1) log required, (2) content floor,
 * (3) open items, (4) outcomes required (leaving `new`), (5) outcomes unverified (`done`).
 * A request that is not a status transition is never gated here.
 */
export async function planIntentUpdate(
  reader: RulesReader,
  intent: IntentView,
  request: IntentUpdateRequest,
): Promise<GateResult<IntentUpdatePlan>> {
  const logs = request.logs ?? [];
  const actor = request.actor ?? null;
  const previousStatus = intent.status;
  const requested = request.status ?? null;
  const target: LogTarget = { kind: 'intent', ref: intent.intent_number };

  if (requested !== null && !INTENT_STATUSES.includes(requested)) {
    return refuse(VALIDATION_ERROR, 'The selected status is invalid.');
  }
  const choice = request.close_with_open_items ?? null;
  if (choice !== null && !(CLOSE_WITH_OPEN_ITEMS_CHOICES as readonly string[]).includes(choice)) {
    return refuse(
      VALIDATION_ERROR,
      `close_with_open_items must be one of: ${CLOSE_WITH_OPEN_ITEMS_CHOICES.join(', ')}.`,
    );
  }

  const statusChanging = requested !== null && requested !== previousStatus;

  // (1) the log gate — softened: entries already written during the phase satisfy it.
  if (statusChanging && logs.length === 0 && !(await hasCallerEntrySinceLastTransition(reader, target))) {
    return refuse(
      INTENT_STATUS_LOG_REQUIRED,
      'At least one work log entry is required when changing intent status: ' +
        'none were provided and none were written since the last status change. ' +
        "Log the phase's decisions and discoveries (or pass logs[]), then retry.",
    );
  }

  // (2) the content floor.
  const content = await contentRefusal(reader, target, logs);
  if (content) return content;

  // (3) open items — only a close (done/cancelled) with no explicit choice is refused.
  let openItems: OpenItem[] = [];
  if (statusChanging && INTENT_TERMINAL_STATUSES.includes(requested)) {
    openItems = openChildItems(intent);
    if (openItems.length > 0 && choice === null) {
      const listed = openItems.map((item) => ({
        number: item.number,
        status: item.status,
        ...(item.kind === 'issue' ? { delivery_status: item.delivery_status ?? null } : {}),
      }));
      return refuse(
        INTENT_CLOSE_OPEN_ITEMS,
        `Intent still has ${listed.length} open work item(s) — refusing to set status '${requested}'. ` +
          'Present the open items to the user, ask whether to relocate them, cancel them, or close ' +
          'anyway, then retry with close_with_open_items=relocate|cancel|force.',
        { open_items: listed },
      );
    }
  }

  // (4) outcomes required — leaving `new` needs an accepted list. Reads the INCOMING field when
  // the same request writes one, else the stored one. `cancelled` is exempt.
  const outcomeTouched = 'outcome' in request;
  if (statusChanging && previousStatus === 'new' && requested !== 'cancelled') {
    const outcome = outcomeTouched ? request.outcome : intent.outcome;
    const list = OutcomesList.parse(outcome);
    const problems: Array<{ code: string; line?: number }> = list ? list.problems() : [{ code: 'no_list' }];
    if (OutcomesList.acceptance(outcome) === null) problems.push({ code: 'no_acceptance' });
    if (problems.length > 0) {
      return refuse(
        INTENT_OUTCOMES_REQUIRED,
        `Intent has no accepted outcomes list — refusing to set status '${requested}'. ` +
          'Propose the outcome lines in the terminal, get the user to accept the whole list, then write ' +
          'the accepted lines at the top of the outcome field with the acceptance recorded under ' +
          '"## Source", and retry.',
        { problems },
      );
    }
  }

  // (5) outcomes unverified — closing to `done` reads the STORED field only; a list arriving in
  // the same request cannot vouch for itself. A field that never parsed is not held to it.
  if (statusChanging && requested === 'done') {
    const unverified = OutcomesList.parse(intent.outcome)?.unverified() ?? [];
    if (unverified.length > 0) {
      return refuse(
        INTENT_OUTCOMES_UNVERIFIED,
        `Intent has ${unverified.length} outcome line(s) neither verified (✅) nor struck ` +
          `through with a reason — refusing to set status '${requested}'. Verify each ` +
          'against what shipped and mark it, or strike it with a reason, then retry.',
        { lines: unverified },
      );
    }
  }

  // The choice only means anything when there are open items.
  const appliedChoice = openItems.length === 0 ? null : (choice as CloseWithOpenItems | null);

  const authored: AuthoredEntry[] = [];
  if (statusChanging) {
    const line = statusChangeEntry(previousStatus, requested, actor);
    if (line) authored.push(line);
  }
  if (outcomeTouched) {
    const line = outcomesChangeForUpdate(
      intent.outcome,
      request.outcome,
      statusChanging ? requested : previousStatus,
      actor,
    );
    if (line) authored.push(line);
  }

  const cancelIssues =
    appliedChoice === 'cancel'
      ? openItems
          .filter((item) => item.kind === 'issue')
          .map((item) => ({
            number: item.number,
            from: item.status,
            entry: statusChangeEntry(
              item.status,
              'wont_fix',
              actor,
              `Closed by close_with_open_items=cancel on ${intent.intent_number}.`,
            ) as AuthoredEntry,
          }))
      : [];

  // Write order (the server's): caller logs, transition line, outcomes line.
  const [statusLine, outcomesLine] = [
    authored.find((e) => e.type === 'status_change'),
    authored.find((e) => e.type === 'outcomes_change'),
  ];
  return ok({
    statusChanging,
    previousStatus,
    entries: [...logs, ...(statusLine ? [statusLine] : []), ...(outcomesLine ? [outcomesLine] : [])],
    authored,
    appliedChoice,
    relocate: appliedChoice === 'relocate' ? openItems : [],
    cancelIssues,
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Mission
// ────────────────────────────────────────────────────────────────────────────

export interface MissionStatusRequest {
  status: string;
  logs?: readonly CallerLogEntry[];
  actor?: string | null;
}

export interface MissionStatusPlan {
  statusChanging: boolean;
  previousStatus: string;
  /** Caller logs, then the `status_change` line. */
  entries: Array<CallerLogEntry | AuthoredEntry>;
  authored: AuthoredEntry[];
}

/**
 * Gate a mission status change in the server's order: (1) log required, (2) archive only from
 * `completed`, (3) content floor, (4) one active mission (activation). Relocating unfinished
 * work on completed/cancelled and `move_target_mission_id` are the adapter's part (`setMissionStatus`).
 */
export async function planMissionStatusChange(
  reader: RulesReader,
  mission: MissionView,
  request: MissionStatusRequest,
): Promise<GateResult<MissionStatusPlan>> {
  const logs = request.logs ?? [];
  const previousStatus = mission.status;
  const next = request.status;
  const target: LogTarget = { kind: 'mission', ref: mission.mission_number };

  if (!MISSION_TARGET_STATUSES.includes(next)) {
    return refuse(VALIDATION_ERROR, 'The selected status is invalid.');
  }
  const statusChanging = next !== previousStatus;

  if (statusChanging && logs.length === 0 && !(await hasCallerEntrySinceLastTransition(reader, target))) {
    return refuse(
      MISSION_STATUS_LOG_REQUIRED,
      'At least one work log entry is required when changing mission status: ' +
        'none were provided and none were written since the last status change. ' +
        "Log the phase's decisions and discoveries (or pass logs[]), then retry.",
    );
  }

  if (statusChanging && next === 'archived' && previousStatus !== 'completed') {
    return refuse(
      MISSION_ARCHIVE_REQUIRES_COMPLETED,
      `A mission can only be archived once it is completed (current status: ${previousStatus}).`,
    );
  }

  const content = await contentRefusal(reader, target, logs);
  if (content) return content;

  // The one-active rule (the server checks it inside the transaction, after the gates above).
  if (statusChanging && next === 'active') {
    if (!reader.readActiveMission) {
      throw new Error('RulesReader.readActiveMission is required to gate mission activation.');
    }
    const active = await reader.readActiveMission();
    if (active && active.mission_number !== mission.mission_number) {
      return refuse(MISSION_ALREADY_ACTIVE, `Mission "${active.name}" is already active in this workspace.`);
    }
  }

  const authored: AuthoredEntry[] = [];
  if (statusChanging) {
    const line = statusChangeEntry(previousStatus, next, request.actor ?? null);
    if (line) authored.push(line);
  }
  return ok({ statusChanging, previousStatus, entries: [...logs, ...authored], authored });
}

// ────────────────────────────────────────────────────────────────────────────
// Issue / idea status maps
// ────────────────────────────────────────────────────────────────────────────

export interface IssueStatusRequest {
  from: string;
  to: string;
  resolution?: string | null;
  /** `undefined` = not provided; `null` = provided and clearing. */
  delivery_status?: string | null;
  /** The issue's stored delivery status, for the delivery-only entry. */
  current_delivery_status?: string | null;
  actor?: string | null;
}

export interface IssueStatusPlan {
  /** `status_change` for a real transition, or the delivery-only line; `null` otherwise. */
  entry: AuthoredEntry | null;
  /** The delivery value to store: `undefined` leaves it, `null` clears it. */
  delivery_status: string | null | undefined;
  /** Whether `resolution` is stored (target is resolved/wont_fix/duplicate). */
  storesResolution: boolean;
}

/** Issue status-change refusals, in the server's order: resolution, delivery enum/target, transition map. */
export function planIssueStatusChange(request: IssueStatusRequest): GateResult<IssueStatusPlan> {
  const { from, to } = request;
  if (!(from in ISSUE_STATUS_TRANSITIONS) || !(to in ISSUE_STATUS_TRANSITIONS)) {
    return refuse(VALIDATION_ERROR, 'The selected status is invalid.');
  }
  if (['resolved', 'wont_fix'].includes(to) && from !== to && (request.resolution ?? null) === null) {
    return refuse(VALIDATION_ERROR, 'The resolution field is required when status is resolved or wont_fix.');
  }
  const deliveryProvided = request.delivery_status !== undefined;
  const delivery = request.delivery_status ?? null;
  if (delivery !== null && !DELIVERY_STATUSES.includes(delivery)) {
    return refuse(VALIDATION_ERROR, 'The selected delivery status is invalid.');
  }
  if (deliveryProvided && delivery !== null && to !== 'resolved') {
    return refuse(VALIDATION_ERROR, 'delivery_status requires status resolved');
  }
  // resolved -> resolved is how a delivery value is attached to an already-resolved issue.
  const deliveryOnly = from === 'resolved' && to === 'resolved';
  if (!deliveryOnly) {
    const allowed = ISSUE_STATUS_TRANSITIONS[from] ?? [];
    if (!allowed.includes(to)) {
      return refuse(
        INVALID_TRANSITION,
        `Cannot transition issue from '${from}' to '${to}'. Allowed: ${allowed.join(', ')}`,
      );
    }
  }

  let entry: AuthoredEntry | null = null;
  if (from !== to) {
    entry = statusChangeEntry(from, to, request.actor ?? null);
  } else if (deliveryOnly && deliveryProvided) {
    entry = {
      type: 'status_change',
      content:
        `${delivery ? `Delivery status set to '${delivery}'` : 'Delivery status cleared'} by ` +
        `${request.actor ?? 'system'}.`,
      metadata: { delivery_from: request.current_delivery_status ?? null, delivery_to: delivery },
    };
  }

  // Leaving resolved always clears delivery; otherwise only an explicit value is written.
  const nextDelivery = from === 'resolved' && to !== 'resolved' ? null : deliveryProvided ? delivery : undefined;
  return ok({
    entry,
    delivery_status: nextDelivery,
    storesResolution: ['resolved', 'wont_fix', 'duplicate'].includes(to),
  });
}

/** Idea status change: the status must be a known value and an allowed move. */
export function checkIdeaStatusChange(from: string, to: string): { refused: OrbitMapAPIError } | { refused: null } {
  if (!IDEA_STATUSES.includes(to)) return refuse(VALIDATION_ERROR, 'The selected status is invalid.');
  const allowed = IDEA_STATUS_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    return refuse(
      INVALID_STATUS_TRANSITION,
      `Cannot transition from '${from}' to '${to}'. Valid transitions: ${allowed.join(', ')}.`,
    );
  }
  return { refused: null };
}
