/**
 * Work log — the vocabulary, the reference → target dispatch and the `--log` batch parser.
 *
 * A work log entry targets exactly ONE of a task, an intent, a mission or an issue. This
 * module is the single place that decides which of the four a reference means, so the
 * decision cannot drift between `orbitmap log` and the `--log` batches carried by
 * `intent update`, `mission update` and `mission status`.
 *
 * Two rules the API owns and the CLI must NOT reimplement:
 *
 * - **`status_change` is server-authored.** The server knows `from` and `to` and composes
 *   that line itself; the Agent API rejects the type from a client. It is therefore absent
 *   from {@link WORK_LOG_TYPES} and rejected here with an explanation rather than forwarded
 *   for a 422.
 * - **A status transition must carry at least one entry.** That is enforced server-side
 *   (422) — the CLI does not pre-check it, because it cannot know whether the status is
 *   actually changing without an extra round trip. {@link describeWorkLogRequirement} turns
 *   the server's rejection into something the caller can act on.
 *
 * References travel verbatim: `/intents/{id_or_number}/logs`, `/missions/{id_or_number}/logs`
 * and `/issues/{id_or_number}/logs` resolve display numbers server-side (see
 * `tests/reference-passthrough.test.ts`), so nothing here rewrites an identifier — it only
 * reads the prefix to pick the endpoint.
 */

import { OrbitMapAPIError } from './errors.js';
import { OBJECT_PREFIXES, objectPrefix } from './id-resolve.js';

/**
 * The log types a CLIENT may author (the server's caller-type list).
 *
 * Deliberately narrower than the column vocabulary: `status_change` is missing on purpose
 * (see the module comment). Also deliberately narrower than the vibe types — the two groups
 * do not overlap.
 */
export const WORK_LOG_TYPES = ['note', 'code_change', 'decision', 'blocker'] as const;

export type WorkLogType = (typeof WORK_LOG_TYPES)[number];

/** Log types only the server may write. Rejected here with an explanation, never forwarded. */
export const SERVER_AUTHORED_LOG_TYPES = ['status_change'] as const;

/** Vibe-only types: valid for `orbitmap vibe log`, rejected by the work-log endpoints. */
export const VIBE_ONLY_TYPES = ['discovery', 'exploration', 'fix'] as const;

/** The four objects a work log entry can attach to. */
export const WORK_LOG_TARGETS = ['task', 'intent', 'mission', 'issue'] as const;

export type WorkLogTarget = (typeof WORK_LOG_TARGETS)[number];

/** Display-number prefix → the object a work log entry would attach to. */
const PREFIX_TARGETS: Readonly<Record<string, WorkLogTarget>> = Object.freeze({
  TS: 'task',
  IN: 'intent',
  MS: 'mission',
  IS: 'issue',
});

/** One entry of a `--log` batch, shaped as the API's `logs[]` elements. */
export interface WorkLogEntry {
  type: string;
  content: string;
}

/**
 * One entry as the API RETURNS it, which is a wider shape than the `logs[]`
 * elements we send: `show` embeds the stored row, not the request body.
 */
export interface WorkLogRecord {
  id: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown> | null;
  created_at: string | null;
  /** Who wrote it and with which agent tool — only a shared Postgres workspace reports them. */
  author_name?: string | null;
  client?: string | null;
}

/** ` · Alice (codex)` after an entry's time, or nothing when the writer is not reported. */
export function workLogWriter(log: { author_name?: string | null; client?: string | null }): string {
  if (!log.author_name) return '';
  return ` · ${log.author_name}${log.client ? ` (${log.client})` : ''}`;
}

/**
 * Render the `work_logs` a detail payload embeds.
 *
 * The API returns them oldest-first so they read as a narrative; this preserves
 * that order rather than imposing a newest-first view. Returns an empty string
 * when there is nothing to show, so callers can print unconditionally.
 */
export function formatWorkLogs(logs: readonly WorkLogRecord[] | undefined): string {
  if (!logs || logs.length === 0) return '';

  const lines = logs.map((log) => {
    const stamp = log.created_at ? log.created_at.slice(0, 16).replace('T', ' ') : '';
    // Content is free text and frequently multi-line; indent continuation lines
    // so an entry stays visually one block under its header.
    const body = log.content.split('\n').join('\n    ');
    return `  [${log.type}] ${stamp}${workLogWriter(log)}\n    ${body}`;
  });

  return `\nWork log (${logs.length}):\n${lines.join('\n')}`;
}

/** The human-readable list of types, used verbatim in every message and in `--help`. */
export const WORK_LOG_TYPE_LIST = WORK_LOG_TYPES.join(', ');

/**
 * Which object a `orbitmap log` reference names.
 *
 * A prefixed display number answers it outright (`TS-` → task, `IN-` → intent, `MS-` →
 * mission, `IS-` → issue). A bare uuid or bare object code carries no type at all, so it
 * stays a **task** — the behaviour every existing caller has — unless `--target` says
 * otherwise. That flag is the only way to log against an intent, a mission or an issue by
 * uuid, and it is rejected when it contradicts a prefix rather than silently overriding it.
 */
export function resolveWorkLogTarget(ref: string, explicit?: string): WorkLogTarget {
  const prefix = objectPrefix(ref);
  const fromPrefix = prefix ? PREFIX_TARGETS[prefix] : undefined;

  if (prefix && !fromPrefix) {
    throw unsupportedPrefix(prefix, ref);
  }

  if (explicit === undefined) {
    return fromPrefix ?? 'task';
  }

  const target = explicit.trim();
  if (!(WORK_LOG_TARGETS as readonly string[]).includes(target)) {
    throw OrbitMapAPIError.validation(
      `Invalid --target "${explicit}". Valid: ${WORK_LOG_TARGETS.join(', ')}`,
    );
  }

  if (fromPrefix && fromPrefix !== target) {
    throw OrbitMapAPIError.validation(
      `--target ${target} contradicts "${ref.trim()}", which is a ${fromPrefix} reference. ` +
        `Drop --target, or pass the ${target}'s own id.`,
    );
  }

  return target as WorkLogTarget;
}

/** `ID-`/`VB-` and friends: a real object, but not one a work log entry can attach to. */
function unsupportedPrefix(prefix: string, ref: string): OrbitMapAPIError {
  const kind = OBJECT_PREFIXES[prefix as keyof typeof OBJECT_PREFIXES];
  const base =
    `Work log entries attach to tasks, intents, missions and issues. "${ref.trim()}" is ` +
    `${kind ? `a ${kind}` : 'not one of them'}`;

  return OrbitMapAPIError.validation(
    kind === 'vibe'
      ? `${base} — use \`orbitmap vibe log --content "…"\` instead.`
      : `${base} — pass a TS-, IN-, MS- or IS- reference instead.`,
  );
}

/**
 * Validate a single work-log type, with the two wrong-vocabulary cases named rather than
 * lumped into "invalid". `undefined` is valid: the API defaults an absent type to `note`.
 */
export function assertWorkLogType(type: string, label = 'log type'): void {
  if ((WORK_LOG_TYPES as readonly string[]).includes(type)) {
    return;
  }

  if ((SERVER_AUTHORED_LOG_TYPES as readonly string[]).includes(type)) {
    throw OrbitMapAPIError.validation(
      `The ${label} "${type}" is written by the server on a status change — a client cannot ` +
        `author it. Valid: ${WORK_LOG_TYPE_LIST}.`,
    );
  }

  if ((VIBE_ONLY_TYPES as readonly string[]).includes(type)) {
    throw OrbitMapAPIError.validation(
      `Log type "${type}" belongs to vibes, not work logs. Use ` +
        `\`orbitmap vibe log --content "…" --type ${type}\`, or pick one of: ` +
        `${WORK_LOG_TYPE_LIST}.`,
    );
  }

  throw OrbitMapAPIError.validation(`Invalid ${label} "${type}". Valid: ${WORK_LOG_TYPE_LIST}`);
}

/**
 * Parse a repeated `--log <type>:<content>` flag into the API's `logs[]` array, preserving
 * the order the flags were given in — the entries read as a narrative, so their order is
 * part of the payload.
 *
 * Split on the FIRST colon only: log content is prose and routinely contains colons
 * (`--log decision:"chose 3 FKs: one per target"` must keep `chose 3 FKs: one per target`).
 */
export function parseLogFlags(values: readonly string[] | undefined, flag = '--log'): WorkLogEntry[] {
  if (!values || values.length === 0) {
    return [];
  }

  return values.map((raw) => {
    const separator = raw.indexOf(':');
    if (separator === -1) {
      throw OrbitMapAPIError.validation(
        `Invalid ${flag} value "${raw}" — expected <type>:<content>, e.g. ` +
          `${flag} decision:"chose 3 FKs over a pivot". Types: ${WORK_LOG_TYPE_LIST}.`,
      );
    }

    const type = raw.slice(0, separator).trim();
    const content = raw.slice(separator + 1).trim();

    assertWorkLogType(type, `${flag} type`);

    if (content.length === 0) {
      throw OrbitMapAPIError.validation(
        `Empty content in ${flag} "${raw}" — write what happened after the colon, e.g. ` +
          `${flag} ${type}:"…".`,
      );
    }

    return { type, content };
  });
}

/**
 * Turn the API's "a status change needs a reason" 422 into an actionable instruction.
 *
 * The server rejects a status transition that carries no `logs[]`, and nothing is written at
 * all when it does — so the caller has to re-run the command, and the message has to say
 * with what. Every other error is returned untouched, so an unrelated 422 (a bad status
 * value, a missing field) still prints exactly what the server said.
 */
export function describeWorkLogRequirement(
  error: unknown,
  context: { entity: 'intent' | 'mission'; statusChanged: boolean; logCount: number },
): unknown {
  if (!(error instanceof OrbitMapAPIError) || error.status !== 422) {
    return error;
  }

  // A refusal that carries its own server-composed instructions (e.g.
  // INTENT_CLOSE_OPEN_ITEMS, contract 10.8.0) is already explaining itself —
  // rewrapping here would drop that guidance and misdiagnose the rejection as
  // a missing-logs problem (the statusChanged && logCount === 0 signal fires
  // for it too). Let it through untouched.
  if (error.instructions) {
    return error;
  }

  // Three independent signals, because only the first is guaranteed: the server names the
  // rejection with its own code (`INTENT_STATUS_LOG_REQUIRED` / `MISSION_STATUS_LOG_REQUIRED`,
  // observed on the provider), the message says so, or the shape of the call makes it the
  // only possible reading — a transition was requested and no entry accompanied it.
  const looksLikeMissingLogs =
    error.code.endsWith('_STATUS_LOG_REQUIRED') ||
    /work log/i.test(error.message) ||
    Object.keys(error.details ?? {}).some((field) => field === 'logs' || field.startsWith('logs.')) ||
    (context.statusChanged && context.logCount === 0);

  if (!looksLikeMissingLogs) {
    return error;
  }

  return new OrbitMapAPIError(
    `${error.message.trim()}\n` +
      `Changing this ${context.entity}'s status requires at least one work log entry, and ` +
      `nothing was written. Re-run with --log <type>:<content>, e.g. ` +
      `--log decision:"why this transition". Types: ${WORK_LOG_TYPE_LIST}.`,
    error.code,
    error.status,
    error.details,
  );
}
