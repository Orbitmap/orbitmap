/**
 * Work logs in files mode.
 *
 * How a log is stored is the store's business (`LocalStore.readWorkLog` / `appendWorkLog`): a
 * task keeps it in its own `## Work Log` section, an intent, mission or issue in
 * `<DISPLAY-NUMBER>.log.md` beside its record, created on the first entry and append-only,
 * written under the workspace lock. An item's log write does not bump `updated_at` — the
 * freshness pair moves through `last_log_id`.
 *
 * Every caller-written entry — task entries included — passes the shared content guard
 * (`src/rules/content-guard.ts`) against the target's recent entries, as the cloud does.
 */

import { OrbitMapAPIError, VALIDATION_STATUS } from '../../../errors.js';
import { WORK_LOG_TYPES } from '../../../work-log.js';
import {
  RECENT_WINDOW,
  rejectWorkLogContent,
  type LogTarget,
  type LogTargetKind,
} from '../../../rules/index.js';
import type { LocalContext } from '../context.js';
import { assertEnum, validationError } from '../rules.js';
import {
  itemWorkLogShape,
  type WorkLogEntry,
} from '../shapes.js';
import { kindOfEntityNumber, nowIso } from '../store.js';
import type { EntityKind } from '../types.js';

export type ItemLogKind = Exclude<LogTargetKind, 'task'>;

const KIND_OF: Record<ItemLogKind, EntityKind> = {
  intent: 'intent',
  mission: 'mission',
  issue: 'issue',
};
const PREFIX_OF: Record<ItemLogKind, string> = { intent: 'IN', mission: 'MS', issue: 'IS' };
const LABEL_OF: Record<ItemLogKind, string> = {
  intent: 'Intent',
  mission: 'Mission',
  issue: 'Issue',
};

/** Resolve a uuid, display number or bare code to the display number (`IN-000001`). */
async function resolveDisplayNumber(
  ctx: LocalContext,
  kind: ItemLogKind,
  ref: string,
): Promise<string> {
  const trimmed = (ref ?? '').trim();
  const numbers: string[] = [];
  if (/^[A-Za-z]{2}-/.test(trimmed)) {
    numbers.push(`${trimmed.slice(0, 2).toUpperCase()}${trimmed.slice(2).toLowerCase()}`);
  } else if (/^[0-9a-zA-Z]+$/.test(trimmed)) {
    numbers.push(`${PREFIX_OF[kind]}-${trimmed.toLowerCase()}`);
  }
  for (const number of numbers) {
    const found = await ctx.store.tryReadEntity(KIND_OF[kind], number);
    if (found) return number;
  }
  const byId = (await ctx.store.listEntities(KIND_OF[kind])).find(
    (file) => file.frontmatter.id === trimmed,
  );
  if (byId) {
    const frontmatter = byId.frontmatter as unknown as Record<string, string>;
    return frontmatter[`${KIND_OF[kind]}_number`]!;
  }
  throw new OrbitMapAPIError(
    `${LABEL_OF[kind]} \`${ref}\` was not found in this workspace.`,
    'NOT_FOUND',
    404,
  );
}

/** The entries of an intent's, mission's or issue's log, oldest first (`[]` before the first entry). */
export async function readItemWorkLog(
  ctx: LocalContext,
  displayNumber: string,
): Promise<WorkLogEntry[]> {
  const kind = kindOfEntityNumber(displayNumber);
  if (kind !== 'intent' && kind !== 'mission' && kind !== 'issue') return [];
  return ctx.store.readWorkLog({ kind, ref: displayNumber });
}

/** The complete log of any target, oldest first; `[]` when the target has none or is unknown. */
export async function readWorkLogEntries(
  ctx: LocalContext,
  target: LogTarget,
): Promise<WorkLogEntry[]> {
  return ctx.store.readWorkLog(target);
}

/** `work_logs` of an intent/mission/issue detail, oldest first, in the API shape. */
export async function itemWorkLogs(
  ctx: LocalContext,
  displayNumber: string,
): Promise<Array<Record<string, unknown>>> {
  return (await readItemWorkLog(ctx, displayNumber)).map((entry, index) =>
    itemWorkLogShape(entry, displayNumber, index),
  );
}

/** The freshness marker: id of the newest entry, `null` when there is none. */
export async function lastLogId(
  ctx: LocalContext,
  displayNumber: string,
): Promise<string | null> {
  const count = (await readItemWorkLog(ctx, displayNumber)).length;
  return count > 0 ? `${displayNumber}-log-${count}` : null;
}

/** Throw the content guard's 422 when `content` is not an acceptable caller-written entry. */
export function assertGuardedContent(
  content: string,
  recent: readonly WorkLogEntry[],
  kind: LogTargetKind,
): void {
  const rejection = rejectWorkLogContent(
    [{ content }],
    recent.slice(-RECENT_WINDOW).map((entry) => entry.content),
    kind,
  );
  if (rejection) {
    throw new OrbitMapAPIError(rejection.message, rejection.code, VALIDATION_STATUS);
  }
}

/**
 * `POST /{intents|missions|issues}/{id}/logs` — append one entry to `<DISPLAY>.log.md`.
 * Envelope: `{ data: { log_id, <kind>_id, type, logged } }`.
 */
export async function logItemWork(
  ctx: LocalContext,
  kind: ItemLogKind,
  ref: string,
  type: string,
  content: string,
  metadata?: Record<string, unknown>,
): Promise<unknown> {
  const logType = assertEnum('log type', type, WORK_LOG_TYPES) as string;
  const text = (content ?? '').trim();
  if (text.length === 0) {
    throw validationError('Work log', 'log content must not be empty.');
  }
  const displayNumber = await resolveDisplayNumber(ctx, kind, ref);
  const entity = await ctx.store.requireEntity(displayNumber);
  const id = (entity.frontmatter as { id: string }).id;

  const logId = await ctx.store.appendWorkLog({ kind, ref: displayNumber }, (current) => {
    assertGuardedContent(text, current, kind);
    return {
      entries: [
        {
          created_at: nowIso(),
          type: logType,
          author: ctx.identity.actor.stamp,
          content: text,
          ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
        },
      ],
      result: `${displayNumber}-log-${current.length + 1}`,
    };
  });

  return {
    data: { log_id: logId, [`${kind}_id`]: id, type: logType, logged: true },
  };
}
