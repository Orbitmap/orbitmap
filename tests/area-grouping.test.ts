import { describe, expect, it } from 'vitest';

import { groupByArea, printAreaGroups } from '../src/area-grouping.js';

/**
 * Since contract 10.16.0 Agent API lists answer newest first, by id alone, so rows from one
 * area do not arrive together. The fold buckets through a Map rather than watching for the
 * area to change between adjacent rows, so it does not depend on arrival order.
 *
 * These tests pin that: a fold that silently emitted one group per row would look like a
 * server change.
 */
describe('groupByArea with interleaved rows', () => {
  const row = (slug: string | null, id: string) =>
    slug === null ? { id, area: null } : { id, area: { id: `area-${slug}`, slug, name: slug.toUpperCase() } };

  it('folds rows of the same area together even when they are scattered', () => {
    // Arrival order alternates on purpose: this is what a recency-ordered page looks like.
    const { grouped, groups } = groupByArea([
      row('alpha', '1'),
      row('bravo', '2'),
      row('alpha', '3'),
      row('charlie', '4'),
      row('bravo', '5'),
    ]);

    expect(grouped).toBe(true);
    expect(groups).toHaveLength(3);
    expect(groups.map((g) => g.slug)).toEqual(['alpha', 'bravo', 'charlie']);
    expect(groups.map((g) => g.rows.map((r) => r.id))).toEqual([['1', '3'], ['2', '5'], ['4']]);
  });

  it('orders groups by their most recent row, not alphabetically', () => {
    // The visible consequence of the API's own reordering: the area touched most recently
    // leads the listing. Asserted so a future change back to alphabetical is a decision
    // somebody makes, not a regression nobody notices.
    const { groups } = groupByArea([row('zulu', '1'), row('alpha', '2')]);

    expect(groups.map((g) => g.slug)).toEqual(['zulu', 'alpha']);
  });

  it('keeps arrival order inside a group', () => {
    const { groups } = groupByArea([row('alpha', '3'), row('bravo', 'x'), row('alpha', '1')]);

    expect(groups[0]!.rows.map((r) => r.id)).toEqual(['3', '1']);
  });

  it('collects area-less rows under one heading instead of one each', () => {
    const { grouped, groups } = groupByArea([row('alpha', '1'), row(null, '2'), row(null, '3')]);

    expect(grouped).toBe(true);
    expect(groups.map((g) => g.label)).toEqual(['ALPHA (alpha)', '(no area)']);
    expect(groups[1]!.rows.map((r) => r.id)).toEqual(['2', '3']);
  });

  it('falls back to a flat table when no row names an area', () => {
    const { grouped, groups } = groupByArea([row(null, '1'), row(null, '2')]);

    expect(grouped).toBe(false);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.rows).toHaveLength(2);
  });

  it('prints one heading per area, not one per row', () => {
    const lines: string[] = [];

    printAreaGroups(
      [row('alpha', '1'), row('bravo', '2'), row('alpha', '3')],
      (rows) => rows.map((r) => r.id).join(','),
      (line) => lines.push(line),
    );

    const headings = lines.filter((l) => l.startsWith('── '));
    expect(headings).toEqual(['── ALPHA (alpha) (2) ──', '── BRAVO (bravo) (1) ──']);
  });
});
