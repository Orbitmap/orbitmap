/**
 * Grouping list rows by area, for the workspace-scoped listings.
 *
 * In workspace scope a flat table of rows from several areas is unreadable and, worse,
 * unactionable — nothing tells you which `--area` a row needs. Tasks, issues, ideas, vibes
 * and documents are therefore grouped under an `── Name (slug) ──` heading, all through this
 * one implementation of the fold.
 *
 * **Degrades on purpose.** A server that does not send the `area` block on issue/idea rows
 * leaves those rows with no area at all. Rather than print an empty column or a UUID heading
 * nobody can use, {@link groupByArea} reports `grouped: false` when NO row names an area,
 * and callers render a flat table. The moment the field appears the grouping lights up with
 * no CLI change.
 *
 * A row with an `area` and a row without it can coexist (an area-less issue is legal), so
 * "some rows have it" still groups, with the area-less rows collected under one `(no area)`
 * heading.
 */

/** The `area` block a workspace-scoped row carries: the same three fields everywhere. */
export interface RowArea {
  id?: string | null;
  slug?: string | null;
  name?: string | null;
}

/** The only thing {@link groupByArea} needs of a row. */
export interface AreaScopedRow {
  area?: RowArea | null;
}

export interface AreaGroup<T> {
  /** Heading text: `Name (slug)`, or `(no area)` for the area-less bucket. */
  label: string;
  slug: string | null;
  rows: T[];
}

export interface AreaGrouping<T> {
  /**
   * `false` when not one row named an area — the server does not send the block, or the listing
   * is area-scoped and every row trivially belongs to the requested area. Callers must fall
   * back to a flat table; `groups` then holds a single unlabelled group with every row.
   */
  grouped: boolean;
  groups: Array<AreaGroup<T>>;
}

/** True when the block carries something a human can read, not just an id. */
function isNamed(area: RowArea | null | undefined): area is RowArea {
  return Boolean(area && (area.slug || area.name));
}

/**
 * Fold rows into one group per area, preserving arrival order INSIDE each group rather than
 * imposing an order of our own.
 *
 * Every Agent API list (contract 10.16.0 and later) answers newest first, by id alone, so
 * rows from one area are scattered through the page instead of arriving together. The fold
 * therefore buckets through a Map keyed by area rather than watching for the area to change
 * between adjacent rows.
 *
 * A group appears where its first (i.e. most recent) row falls, so the most recently touched
 * area leads. That is a better answer than alphabetical for a caller asking what is
 * happening now.
 */
export function groupByArea<T extends AreaScopedRow>(rows: T[]): AreaGrouping<T> {
  // An id-only `area` block is not enough: a heading reading `── 019fba02-… ──` is noise,
  // and it is exactly what an unfinished provider-side rollout would produce.
  if (!rows.some((row) => isNamed(row.area))) {
    return { grouped: false, groups: [{ label: '', slug: null, rows: [...rows] }] };
  }

  const groups: Array<AreaGroup<T>> = [];
  const byKey = new Map<string, AreaGroup<T>>();

  for (const row of rows) {
    const area = isNamed(row.area) ? row.area : null;
    const key = area?.slug ?? area?.id ?? '';
    let group = byKey.get(key);
    if (!group) {
      group = {
        label: area ? (area.slug ? `${area.name ?? area.slug} (${area.slug})` : `${area.name}`) : '(no area)',
        slug: area?.slug ?? null,
        rows: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.rows.push(row);
  }

  return { grouped: true, groups };
}

/**
 * Render a grouped listing: one table per area under a heading, or the plain table when the
 * rows carry no area. `renderTable` stays the caller's business — every list has its own
 * columns — so this owns only the headings and the spacing between them.
 */
export function printAreaGroups<T extends AreaScopedRow>(
  rows: T[],
  renderTable: (rows: T[]) => string,
  log: (line: string) => void = console.log,
): boolean {
  const { grouped, groups } = groupByArea(rows);

  if (!grouped) {
    log(renderTable(rows));
    return false;
  }

  groups.forEach((group, index) => {
    if (index > 0) log('');
    log(`── ${group.label} (${group.rows.length}) ──`);
    log(renderTable(group.rows));
  });

  return true;
}
