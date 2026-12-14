/**
 * Shared closed vocabularies — ONE definition per enum for the whole CLI.
 *
 * A per-command copy lets one command validate a value that another silently accepts: one
 * enum, two behaviours. Commands import from here; the local adapter's rule layer
 * (`adapters/local/rules.ts`) re-exports these same arrays so local mode and the commands
 * can never drift apart. The API remains the authority — this is a client-side courtesy
 * check that fails fast with the same envelope the server would return.
 */

/** `documents.type`. */
export const DOCUMENT_TYPES = [
  'spec',
  'architecture',
  'api',
  'guide',
  'decision',
  'changelog',
  'other',
] as const;

/**
 * `tasks.priority`, the same four values as `ideas.priority`.
 *
 * Used by `task update --priority` on the command side and re-exported by `rules.ts` like
 * the two enums above.
 */
export const PRIORITIES = ['critical', 'high', 'medium', 'low'] as const;

/**
 * `intents.roadmap_priority` — the five roadmap lanes, in board order.
 *
 * The values carry a space (`parking lot`), which is what the column stores and what
 * the server validates against, so a caller quotes the lane:
 * `--roadmap-priority "parking lot"`.
 */
export const INTENT_ROADMAP_PRIORITIES = [
  'parking lot',
  'candidate',
  'roadmap',
  'mission',
  'done',
] as const;

/** `issues.status`. */
export const ISSUE_STATUSES = [
  'open',
  'backlog',
  'investigating',
  'resolved',
  'wont_fix',
  'duplicate',
] as const;

/**
 * The server's issue-status transition graph.
 *
 * The CLI does **not** enforce it — it cannot know the issue's current status without an
 * extra round trip, and re-implementing server rules in cloud mode is forbidden. It is here
 * so a rejected `issue status` can show the caller the real graph instead of a flat list of
 * status names that implies every one of them is reachable. The server stays the authority
 * and answers `INVALID_TRANSITION` for a move that is not allowed.
 */
export const ISSUE_STATUS_TRANSITIONS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    open: ['investigating', 'backlog', 'resolved', 'wont_fix', 'duplicate'],
    investigating: ['resolved', 'wont_fix', 'duplicate', 'open', 'backlog'],
    backlog: ['open', 'investigating', 'wont_fix', 'duplicate'],
    resolved: ['open'],
    wont_fix: ['open'],
    duplicate: ['open'],
  });

/** The transition graph rendered for a human, one line per source status. */
export function formatIssueTransitions(): string {
  return Object.entries(ISSUE_STATUS_TRANSITIONS)
    .map(([from, to]) => `  ${from} → ${to.join(', ')}`)
    .join('\n');
}
