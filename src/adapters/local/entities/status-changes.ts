/**
 * Shared plumbing for status changes in files mode: the rules layer decides (gates, authored
 * entries, guidance), this module only carries its answers to the files.
 *
 * - caller `logs[]` are validated like the cloud's request validation (a caller type, a
 *   non-empty content) before any gate runs;
 * - entries — the caller's, then the authored `status_change` / `outcomes_change` ones — are
 *   appended to the target's work log through the store (`LocalStore.appendWorkLog`);
 * - guidance travels in the top-level `instructions` sibling of `data` (success) or of `error`
 *   (refusal), exactly the cloud's envelope.
 */

import { OrbitMapAPIError } from '../../../errors.js';
import {
  intentCloseBlocked,
  intentOutcomesRequired,
  intentOutcomesUnverified,
  INTENT_CLOSE_OPEN_ITEMS,
  INTENT_OUTCOMES_REQUIRED,
  INTENT_OUTCOMES_UNVERIFIED,
  type AuthoredEntry,
  type CallerLogEntry,
  type Instructions,
  type LogTarget,
} from '../../../rules/index.js';
import { WORK_LOG_TYPES } from '../../../work-log.js';
import type { LocalContext } from '../context.js';
import { assertEnum, validationError } from '../rules.js';
import type { WorkLogEntry } from '../shapes.js';
import { kindOfEntityNumber, nowIso } from '../store.js';

/** A caller `logs[]` batch, checked: caller types only, content trimmed and non-empty. */
export function checkCallerLogs(
  logs: ReadonlyArray<{ type: string; content: string }> | undefined,
): CallerLogEntry[] {
  return (logs ?? []).map((entry) => {
    const type = assertEnum('log type', entry.type, WORK_LOG_TYPES) as string;
    const content = (entry.content ?? '').trim();
    if (content.length === 0) {
      throw validationError('Work log', 'log content must not be empty.');
    }
    return { type, content };
  });
}

/** The entry as it is written to a log file / task body. */
export function stamped(
  entry: CallerLogEntry | AuthoredEntry,
  author: string,
): WorkLogEntry {
  return {
    created_at: nowIso(),
    type: entry.type,
    author,
    content: entry.content,
    ...(entry.metadata && Object.keys(entry.metadata).length > 0 ? { metadata: entry.metadata } : {}),
  };
}

/** Append `entries`, in order, to the target's work log (created on the first entry). */
export async function appendEntriesToLog(
  ctx: LocalContext,
  target: LogTarget,
  entries: ReadonlyArray<CallerLogEntry | AuthoredEntry>,
): Promise<void> {
  if (entries.length === 0) return;
  await ctx.store.appendWorkLog(target, entries.map((entry) => stamped(entry, ctx.identity.actor.stamp)));
}

/** Append `entries`, in order, to the log of an intent, mission or issue. */
export async function appendEntriesToLogFile(
  ctx: LocalContext,
  displayNumber: string,
  entries: ReadonlyArray<CallerLogEntry | AuthoredEntry>,
): Promise<void> {
  const kind = kindOfEntityNumber(displayNumber);
  if (kind !== 'intent' && kind !== 'mission' && kind !== 'issue') {
    throw new Error(`\`${displayNumber}\` is not an intent, mission or issue.`);
  }
  await appendEntriesToLog(ctx, { kind, ref: displayNumber }, entries);
}

/** `data` plus the `instructions` sibling — omitted entirely when there is nothing to say. */
export function withInstructions<T extends object>(
  envelope: T,
  instructions: Instructions | null,
): T & { instructions?: Instructions } {
  return instructions ? { ...envelope, instructions } : envelope;
}

/**
 * Attach the refusal guidance the cloud pairs with an intent refusal (close blocked, outcomes
 * required, outcomes unverified) to a gate refusal; any other refusal passes through untouched.
 */
export function refusalWithGuidance(
  error: OrbitMapAPIError,
  intent: { intent_number: string },
  to: string,
): OrbitMapAPIError {
  let instructions: Instructions | undefined;
  const details = error.details ?? {};
  if (error.code === INTENT_CLOSE_OPEN_ITEMS) {
    const items = (details['open_items'] as Array<{ number: string; status: string }>) ?? [];
    instructions = intentCloseBlocked(intent, to, items);
  } else if (error.code === INTENT_OUTCOMES_REQUIRED) {
    instructions = intentOutcomesRequired(
      intent,
      to,
      (details['problems'] as Array<{ code: string; line?: number }>) ?? [],
    );
  } else if (error.code === INTENT_OUTCOMES_UNVERIFIED) {
    instructions = intentOutcomesUnverified(intent, to, (details['lines'] as number[]) ?? []);
  }
  if (!instructions) return error;
  return new OrbitMapAPIError(error.message, error.code, error.status, error.details, instructions);
}
