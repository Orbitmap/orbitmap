import { OrbitMapAPIError } from './errors.js';

/**
 * Prefixed display IDs (`TS-abc123`, `IS-def456`, …) are what the CLI prints and therefore
 * what users paste back in. This module is the single place that understands them.
 *
 * The Agent API is asymmetric about them: `/issues/{id}`, `/ideas/{id}`, `/intents/{id}` and
 * `/missions/{id}` resolve a prefixed ID inline, server-side, but **tasks do not** — a task
 * reference that is not a uuid has to go through `/tasks/by-number/{number}` first, with the
 * `TS-` prefix stripped. Handling that in one module keeps the same identifier working in
 * every task command instead of in some and 404ing in others.
 *
 * Resolution lives in the adapter layer (see `resolveTaskRef` below and its callers in
 * `adapters/cloud.ts`), not in the commands: per CLAUDE.md commands never talk to the network
 * and never reimplement rules, and putting it there means a new task command gets prefixed-ID
 * support for free instead of having to remember. `LocalAdapter` already resolves every task
 * reference through `requireTaskFile`, so cloud mode keeps the same contract.
 */

/** Two-letter prefix → object type, as the Agent API assigns them. */
export const OBJECT_PREFIXES = {
  TS: 'task',
  IS: 'issue',
  ID: 'idea',
  VB: 'vibe',
  IN: 'intent',
  MS: 'mission',
} as const;

export type ObjectPrefix = keyof typeof OBJECT_PREFIXES;

/**
 * A prefixed display ID or a bare object code — i.e. anything that is NOT a uuid and has to
 * be resolved by number. Six base-36 characters, optionally behind a two-letter prefix.
 *
 * This is the one shared predicate for the number-vs-uuid decision; a uuid is 36 characters
 * with dashes and can never match, and a value that matches can never be a uuid, so the two
 * paths are mutually exclusive by construction.
 */
export function isObjectNumber(id: string): boolean {
  return /^([A-Z]{2}-)?[a-z0-9]{6}$/.test(id.trim());
}

/** Canonical uuid check, for callers that need the positive form rather than {@link isObjectNumber}. */
export function isUuid(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id.trim());
}

/**
 * Drop the two-letter prefix from a display ID, leaving the bare object code. A value with no
 * prefix (a bare code, or a uuid) is returned unchanged, so this is safe to call on anything.
 */
export function stripPrefix(id: string): string {
  return id.trim().replace(/^[A-Z]{2}-/, '');
}

/** The prefix of a display ID, or `undefined` when there is none. Never mangles the input. */
export function objectPrefix(id: string): ObjectPrefix | undefined {
  const match = id.trim().match(/^([A-Z]{2})-/);
  const prefix = match?.[1];
  return prefix && prefix in OBJECT_PREFIXES ? (prefix as ObjectPrefix) : undefined;
}

/** The subset of the adapter surface {@link resolveTaskRef} needs. */
export interface TaskNumberLookup {
  getTaskByNumber(taskNumber: string): Promise<unknown>;
}

/** Dig the task uuid out of a `/tasks/by-number/{n}` (or `/tasks/{id}`) response envelope. */
function taskIdFromEnvelope(response: unknown): string | undefined {
  const data = (response as { data?: unknown })?.data;
  const task = (data as { task?: unknown })?.task ?? data;
  const id = (task as { id?: unknown })?.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * Turn any task reference — uuid, `TS-abc123` or the bare code `abc123` — into the uuid the
 * task endpoints expect.
 *
 * A uuid costs **no extra request**: it is returned as-is, synchronously in effect, so the
 * commands that already passed uuids keep their single round trip. Only a by-number reference
 * pays for the `/tasks/by-number/{n}` lookup, which is the price of the API asymmetry this
 * works around (see the module comment) and disappears if `/tasks/{id}` ever resolves
 * prefixed IDs inline the way `/intents/{id}` already does.
 */
export async function resolveTaskRef(
  ref: string,
  lookup: TaskNumberLookup,
): Promise<string> {
  const trimmed = ref.trim();
  if (!isObjectNumber(trimmed)) return trimmed;

  const response = await lookup.getTaskByNumber(stripPrefix(trimmed));
  const id = taskIdFromEnvelope(response);
  if (!id) {
    // The lookup answered but without an id — a contract drift we must not paper over by
    // sending the unresolved reference on and letting it 404 somewhere less obvious.
    throw new OrbitMapAPIError(
      `Could not resolve task \`${trimmed}\` to an id — the API returned no task id for it.`,
      'NOT_FOUND',
      404,
    );
  }
  return id;
}
