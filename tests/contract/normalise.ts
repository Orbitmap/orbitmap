/**
 * Value normaliser for the two-adapter contract runs.
 *
 * The golden fixtures in `tests/contract/fixtures/` are **provider** responses whose
 * volatile values were already replaced by the placeholder tokens `<id>`, `<slug>`,
 * `<number>`, `<timestamp>`, `<code>`, `<url>`, `<path>`. A LocalAdapter running on a
 * tmpdir workspace produces real values there (uuids, ISO timestamps, counter-based
 * entity numbers) and its own identity strings (`Local Agent`, not `GoldenAgent`).
 *
 * Comparing those two byte for byte is meaningless; comparing only "did it not throw"
 * is worthless. So both sides are pushed through the SAME normaliser, which collapses
 * every value the two backends may legitimately disagree on to a token, and then
 * compared with `toEqual`. What survives normalisation — and is therefore actually
 * asserted — is the part of the contract that must hold in both modes:
 *
 * - the exact key set at every level (extra or missing keys fail),
 * - the nesting/structure and array lengths,
 * - enums (`status`, `priority`, `severity`, `type`, `role`, `delivery_status`, …),
 * - nullability (a `null` never normalises to a token, so null-vs-value fails),
 * - meaningful numbers (`meta.count`, `version`, `sections_count`, `task_stats`),
 * - booleans (`_shared`, `_current`, `created`, `linked`, …),
 * - the `XX-` prefix of every `display_number`.
 *
 * Normalisation is keyed on the FIELD NAME, never on the value, so a value that merely
 * looks like a uuid is not silently accepted where the contract wants something else.
 *
 * Fixtures are never modified — this module is the whole adaptation layer.
 */

/** Tokens beyond the provider's own placeholder vocabulary. */
export const TEXT_TOKEN = '<text>';
export const INT_TOKEN = '<int>';

/** uuids / numeric ids: `id`, `area_id`, `workspace_id`, `task_id`, `agent_id`, … */
const ID_KEY = /^(id|.*_id)$/;
/** `slug`, `orbit_slug`, … */
const SLUG_KEY = /^(slug|.*_slug)$/;
/** Bare entity codes — the API splits `TS-ggg888` into `task_number` + `display_number`. */
const NUMBER_KEY =
  /^(task_number|issue_number|idea_number|vibe_number|intent_number|mission_number|log_id)$/;
/** ISO-8601 stamps and date-only fields. */
const TIME_KEY = /^(.*_at|start_date|end_date)$/;
/** Absolute URLs (cloud) — `download_url`, `presigned_url`, … */
const URL_KEY = /^(.*url)$/i;
/** Filesystem paths (local) — `file_path`, `source_path`, `storage_path`. */
const PATH_KEY = /^(path|.*_path)$/;

/**
 * Free text: identity and prose the two backends cannot share. The seeded local
 * workspace uses the fixture's own titles wherever it can, but agent/user identity is
 * fixed in local mode (`Local Agent`, `me`) and can never equal `GoldenAgent`.
 * Text values are still asserted to be *present and non-null* — only their content is
 * dropped. Table-mode assertions cover the seeded prose end to end.
 */
const TEXT_KEYS = new Set([
  'name',
  'title',
  'description',
  'content',
  'outcome',
  'design',
  'context',
  'introduction',
  'message',
  'agent_instructions',
  'agent_instructions_template',
  'resolution',
  'email',
  'heading',
  'note',
  'branch_name',
  'estimated_effort',
  'linked_via',
  // API 10.1.0 handle-tier summaries (intent slim probe + bundle handles).
  'outcome_tldr',
  'design_tldr',
  'plan_tldr',
]);

/** Server-assigned ordinals — arbitrary in both modes. */
const ORDINAL_KEYS = new Set(['sort_order', 'mission_position', 'level']);

/** `TS-ggg888` / `TS-000001` → `TS-<code>` (the fixtures' own display_number form). */
function normaliseDisplayNumber(value: string): string {
  const match = /^([A-Za-z]{2})-(.+)$/.exec(value);
  return match ? `${match[1]}-<code>` : value;
}

function normaliseString(key: string, value: string): string {
  // `number` is the 10.1.0 handle-tier alias of `display_number` (slim probe,
  // bundle mission/sibling/item handles) — same `XX-<code>` prefix contract.
  if (key === 'display_number' || key === 'number') return normaliseDisplayNumber(value);
  if (NUMBER_KEY.test(key)) return '<number>';
  if (TIME_KEY.test(key)) return '<timestamp>';
  if (ID_KEY.test(key)) return '<id>';
  if (SLUG_KEY.test(key)) return '<slug>';
  if (URL_KEY.test(key)) return '<url>';
  if (PATH_KEY.test(key)) return '<path>';
  if (TEXT_KEYS.has(key)) return TEXT_TOKEN;
  return value;
}

/**
 * Recursively normalise a response envelope. `key` is the field name the value was
 * found under; array elements inherit their parent's key.
 */
export function normalise(value: unknown, key = ''): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map((item) => normalise(item, key));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(
      value as Record<string, unknown>,
    )) {
      out[childKey] = normalise(childValue, childKey);
    }
    return out;
  }
  if (typeof value === 'string') return normaliseString(key, value);
  if (typeof value === 'number') return ORDINAL_KEYS.has(key) ? INT_TOKEN : value;
  return value;
}

// ---------------------------------------------------------------------------
// Documented divergences
// ---------------------------------------------------------------------------

/**
 * A field where local mode legitimately differs from the provider. Both sides are
 * deleted before comparison, so the divergence is *declared* rather than hidden: the
 * rest of the envelope is still compared strictly, and the reason is checked in review.
 *
 * `path` uses dots for object keys and `[]` to descend into every array element,
 * e.g. `data.documents[]._workspace`.
 */
export interface Divergence {
  path: string;
  reason: string;
}

function deletePath(target: unknown, segments: string[]): void {
  if (target === null || typeof target !== 'object') return;
  const [head, ...rest] = segments;
  if (head === undefined) return;

  if (head === '[]') {
    if (!Array.isArray(target)) return;
    for (const item of target) deletePath(item, rest);
    return;
  }

  const container = target as Record<string, unknown>;
  if (rest.length === 0) {
    delete container[head];
    return;
  }
  deletePath(container[head], rest);
}

function splitPath(path: string): string[] {
  return path
    .replace(/\[\]/g, '.[].')
    .split('.')
    .filter((segment) => segment.length > 0);
}

/** Drop every declared divergence from a (already cloned) envelope. */
export function applyDivergences(
  envelope: unknown,
  divergences: readonly Divergence[] = [],
): unknown {
  for (const divergence of divergences) {
    deletePath(envelope, splitPath(divergence.path));
  }
  return envelope;
}

/**
 * Sort the array at `path` by its normalised JSON so list order — which the two
 * backends derive from different clocks — cannot make a test flaky. Used only where
 * the provider itself documents no stable order for equal timestamps.
 */
export function sortArrayAt(envelope: unknown, path: string): void {
  const segments = splitPath(path);
  let cursor: unknown = envelope;
  for (const segment of segments) {
    if (cursor === null || typeof cursor !== 'object') return;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (Array.isArray(cursor)) {
    cursor.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
}

export interface ShapeOptions {
  /** Fields where local mode is allowed to differ; removed from BOTH sides. */
  divergences?: readonly Divergence[];
  /** Array paths compared order-insensitively (e.g. `data` of a list envelope). */
  unordered?: readonly string[];
}

/**
 * Normalise an envelope for comparison: deep clone → normalise → drop divergences →
 * sort unordered arrays. Run over the fixture and the live response alike.
 */
export function contractShape(envelope: unknown, options: ShapeOptions = {}): unknown {
  const shape = normalise(JSON.parse(JSON.stringify(envelope)));
  applyDivergences(shape, options.divergences);
  for (const path of options.unordered ?? []) sortArrayAt(shape, path);
  return shape;
}
