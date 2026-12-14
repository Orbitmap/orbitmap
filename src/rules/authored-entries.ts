/**
 * Entries the server authors on a transition (the status-change and outcomes-change lines),
 * reproduced so files mode writes the same history.
 *
 * Pure data: the storage layer writes them. A caller can never send these types, so they can
 * be neither forged nor skipped.
 */

import { OutcomesList, type OutcomesDiff } from './outcomes-list.js';

/** A server-authored work log entry, ready for the storage to write verbatim. */
export interface AuthoredEntry {
  type: 'status_change' | 'outcomes_change' | 'membership_change';
  content: string;
  metadata: Record<string, unknown>;
}

/** Actor name the server falls back to when none is known. */
export const SYSTEM_ACTOR = 'system';

/**
 * The transition line: `Status changed from X to Y by <actor>.` plus an optional suffix
 * sentence. `null` when nothing changed, so callers may call it unconditionally.
 */
export function statusChangeEntry(
  from: string,
  to: string,
  actor: string | null = null,
  suffix: string | null = null,
): AuthoredEntry | null {
  if (from === to) return null;
  let content = `Status changed from ${from} to ${to} by ${actor ?? SYSTEM_ACTOR}.`;
  if (suffix) content += ` ${suffix}`;
  return { type: 'status_change', content, metadata: { from, to } };
}

/** "line 3 edited, lines 2, 5 added" — one clause per non-empty group, added/edited/struck/removed. */
function summarize(diff: OutcomesDiff): string {
  const clauses: string[] = [];
  for (const group of ['added', 'edited', 'struck', 'removed'] as const) {
    const lines = diff[group];
    if (lines.length === 0) continue;
    clauses.push(`${lines.length === 1 ? 'line' : 'lines'} ${lines.join(', ')} ${group}`);
  }
  return clauses.join(', ');
}

/** `null` when the diff carries nothing. */
export function outcomesChangeEntry(
  diff: OutcomesDiff,
  before: readonly string[],
  after: readonly string[],
  actor: string | null = null,
): AuthoredEntry | null {
  if (!diff.added.length && !diff.edited.length && !diff.struck.length && !diff.removed.length) {
    return null;
  }
  return {
    type: 'outcomes_change',
    content: `Outcomes changed by ${actor ?? SYSTEM_ACTOR}: ${summarize(diff)}.`,
    metadata: { ...diff, before: [...before], after: [...after] },
  };
}

/**
 * The `outcomes_change` entry an intent update authors, or `null`. Fires only when the request
 * touched `outcome`, the intent's POST-update status has left `new`, and both the previous and
 * the new text parse as lists with a genuine line-level diff (a rewrite keeping the same lines,
 * a legacy field that never parsed, or an edit while still `new` write nothing).
 */
export function outcomesChangeForUpdate(
  previousOutcome: string | null | undefined,
  newOutcome: string | null | undefined,
  statusAfter: string,
  actor: string | null = null,
): AuthoredEntry | null {
  if (statusAfter === 'new') return null;
  const before = OutcomesList.parse(previousOutcome);
  const after = OutcomesList.parse(newOutcome);
  if (before === null || after === null) return null;
  return outcomesChangeEntry(
    after.diff(before),
    before.tldr().split('\n'),
    after.tldr().split('\n'),
    actor,
  );
}
