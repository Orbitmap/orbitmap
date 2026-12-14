/**
 * The honest half of a list: what the API actually answered, and what it left out.
 *
 * From Agent API 9.0.0 on, every list spans every reachable area and every assignee, is
 * paged with an opaque keyset `cursor`, and puts the whole story in `meta`: the grand
 * `total`, the per-area shown-of-total split, and an `applied_filters` block that is ALWAYS
 * present — not only when the result is empty or truncated. That last part is the point.
 * Without it a short list is ambiguous between "nothing exists" and "you did not ask for
 * it": `orbitmap tasks` showing one area's worth of one agent's work looks complete when
 * nothing on screen says what was filtered out.
 *
 * So every list command prints the same three lines under its rows:
 *
 * - the **scope** line — the filters that produced this result, spelled out;
 * - the **truncation** line — `30 of 143 shown across 7 areas`, and how to get the rest;
 * - the **hint** line — `meta.hint`, when the server noticed the page is mostly one intent.
 *
 * Everything here degrades to silence: local mode answers `{count}` and nothing else, and an
 * older API answers without the new keys. A missing key prints no line rather than a lie.
 */

/** One area's contribution to a page: what it showed, and what it holds. */
export interface PerAreaCount {
  slug: string | null;
  shown: number;
  total: number;
}

/** `meta.applied_filters` — the caller's question, echoed back by the server. */
export interface AppliedFilters {
  /** `all reachable (7)` or `demo,web (2 of 7)`; null for a list with no area dimension. */
  areas?: string | null;
  /** The statuses kept, comma-joined, or `all`. */
  status?: string | null;
  /** How many rows the status filter removed. */
  hidden_by_status?: number;
  /** `any`, `me`, `unassigned`, or an agent slug. */
  assignee?: string | null;
  intent?: string | null;
  mission?: string | null;
  limit?: number;
}

/** `meta.hint` — the intent nudge. It never reorders or filters rows; it only says a thing. */
export interface ListHint {
  type?: string;
  intent_number?: string;
  intent_name?: string;
  count?: number;
  flag?: string;
  message?: string;
}

/** The list envelope's `meta`, as of API 9.0.0. Every field past `count` is optional. */
export interface ListMeta {
  count?: number;
  total?: number;
  next_cursor?: string | null;
  per_area?: PerAreaCount[];
  applied_filters?: AppliedFilters;
  scope?: string;
  workspace?: { id?: string; slug?: string; name?: string };
  hint?: ListHint;
}

/** The list envelope itself. */
export interface ListEnvelope<T> {
  data: T[];
  meta?: ListMeta;
}

/**
 * The scope line: `applied_filters`, rendered for a human.
 *
 * `undefined` when the server said nothing about its filters (local mode, or an API older
 * than 9.0.0) — silence beats inventing a scope nobody asserted.
 */
export function formatScopeLine(meta: ListMeta | undefined): string | undefined {
  const filters = meta?.applied_filters;
  if (!filters) return undefined;

  const parts: string[] = [];

  if (typeof filters.areas === 'string' && filters.areas !== '') {
    // `all reachable (7)` reads as a machine field; `all 7 reachable areas` reads as an
    // answer. An explicit narrowing (`demo,web (2 of 7)`) is already legible, so it is
    // passed through verbatim — including the count that says how much it hid.
    const everything = /^all reachable \((\d+)\)$/.exec(filters.areas);
    parts.push(everything ? `all ${everything[1]} reachable areas` : `areas ${filters.areas}`);
  }

  if (typeof filters.status === 'string' && filters.status !== '') {
    const hidden = filters.hidden_by_status ?? 0;
    parts.push(
      hidden > 0
        ? `status ${filters.status} (${hidden} hidden, add --status all)`
        : `status ${filters.status}`,
    );
  }

  if (typeof filters.assignee === 'string' && filters.assignee !== '') {
    parts.push(`assignee ${filters.assignee}`);
  }

  if (filters.intent) parts.push(`intent ${filters.intent}`);
  if (filters.mission) parts.push(`mission ${filters.mission}`);

  if (parts.length === 0) return undefined;

  return `Scope: ${parts.join(', ')}.`;
}

/**
 * The truncation line, or `undefined` when the whole result is on screen.
 *
 * Driven by `total` vs the rows actually printed, so it is right for a single page AND for
 * an assembled `--all` run (where `next_cursor` has been followed to null and nothing is
 * missing any more).
 */
export function formatTruncationLine(
  meta: ListMeta | undefined,
  shown: number,
): string | undefined {
  const total = meta?.total;
  if (typeof total !== 'number' || shown >= total) return undefined;

  const areas = meta?.per_area?.length ?? 0;
  const where = areas > 1 ? ` across ${areas} areas` : '';

  return `${shown} of ${total} shown${where} — run with --all for every row.`;
}

/** `meta.hint`'s message, when the server sent one. */
export function formatHintLine(meta: ListMeta | undefined): string | undefined {
  const hint = meta?.hint;
  if (!hint) return undefined;
  if (typeof hint.message === 'string' && hint.message !== '') return hint.message;
  if (typeof hint.flag === 'string' && hint.flag !== '') return `Focus with ${hint.flag}.`;
  return undefined;
}

/**
 * Print the three honest lines under a result, in a fixed order: what was hidden by paging,
 * what the server noticed, then the scope that produced all of it.
 *
 * The hint is printed BETWEEN them rather than woven into the rows on purpose — it must
 * never reorder or filter what was listed (the provider is explicit about this).
 */
export function printListMeta(
  meta: ListMeta | undefined,
  shown: number,
  log: (line: string) => void = console.log,
): void {
  const lines = [
    formatTruncationLine(meta, shown),
    formatHintLine(meta),
    formatScopeLine(meta),
  ].filter((line): line is string => line !== undefined);

  if (lines.length === 0) return;

  log('');
  for (const line of lines) log(line);
}

/**
 * The empty answer, with the reason attached: `No tasks. Scope: all 7 reachable areas,
 * status todo,in_progress (46 hidden, add --status all), assignee any.`
 *
 * One line, deliberately: "No tasks." alone hides that the filters, not the data, emptied it.
 */
export function formatEmptyLine(noun: string, meta: ListMeta | undefined): string {
  const scope = formatScopeLine(meta);
  return scope ? `No ${noun}. ${scope}` : `No ${noun} found.`;
}

/** How many pages `fetchAllPages` will ever ask for, however the server behaves. */
export const MAX_PAGES = 200;

/**
 * Follow `meta.next_cursor` until it is null and return the assembled list.
 *
 * This is the ONLY way to see a workspace with more rows than the page cap (100) in full —
 * raising the limit is a bigger number, not an exit. The assembled `meta` keeps the first
 * page's `total` and `applied_filters` (they describe the whole query, not the page),
 * reports `count` as everything fetched, recomputes each area's `shown` from the assembled
 * rows, and clears `next_cursor`, because after this there is genuinely no next page.
 *
 * A server that keeps handing back the same cursor, or one that pages forever, is stopped by
 * {@link MAX_PAGES} rather than hanging the terminal.
 */
export async function fetchAllPages<T>(
  fetchPage: (cursor?: string) => Promise<ListEnvelope<T>>,
  areaSlugOf: (row: T) => string | null | undefined = () => undefined,
): Promise<ListEnvelope<T>> {
  const rows: T[] = [];
  const seenCursors = new Set<string>();

  let first: ListEnvelope<T> | undefined;
  let cursor: string | undefined;
  let pages = 0;

  do {
    const page: ListEnvelope<T> = await fetchPage(cursor);
    first ??= page;
    rows.push(...(page.data ?? []));

    const next = page.meta?.next_cursor;
    cursor = typeof next === 'string' && next !== '' ? next : undefined;

    // A repeated cursor means the server is not advancing; taking it again would loop.
    if (cursor !== undefined && seenCursors.has(cursor)) cursor = undefined;
    if (cursor !== undefined) seenCursors.add(cursor);
  } while (cursor !== undefined && ++pages < MAX_PAGES);

  const meta: ListMeta = { ...(first?.meta ?? {}) };
  meta.count = rows.length;
  meta.next_cursor = null;

  if (meta.per_area) {
    const shown = new Map<string | null, number>();
    for (const row of rows) {
      const slug = areaSlugOf(row) ?? null;
      shown.set(slug, (shown.get(slug) ?? 0) + 1);
    }
    meta.per_area = meta.per_area.map((entry) => ({
      ...entry,
      shown: shown.get(entry.slug) ?? 0,
    }));
  }

  return { data: rows, meta };
}
