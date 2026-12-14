/**
 * The list surface: filters, cursor paging and honest output.
 *
 * Agent API 9.0.0 made every list span every reachable area and every assignee,
 * and moved narrowing off the `X-Orbitmap-Area` header onto an explicit `area_id`. Three
 * things therefore have to be true of the client, and each is pinned here:
 *
 * 1. `--area` must reach the wire as the `area_id` PARAMETER. The header does not narrow a
 *    list, so a `--area` that only set the header would silently stop filtering.
 * 2. `--all` must follow `next_cursor` to the end. It is the only way to see a workspace
 *    bigger than the 100-row page cap in full.
 * 3. The output must state what was filtered. A short list that cannot be told apart from an
 *    empty one is exactly how a filtering bug goes unnoticed.
 *
 * Offline throughout: `fetch` is spied on and the config module is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/config.js', () => ({
  loadConfig: vi.fn().mockResolvedValue({}),
  resolveAuth: vi.fn().mockResolvedValue({
    apiKey: 'test-key',
    apiUrl: 'https://test.orbitmap.ai/api/agent',
  }),
  DEFAULT_API_HOST: 'https://app.orbitmap.ai',
  DEFAULT_API_URL: 'https://app.orbitmap.ai/api/agent',
  resolveApiUrl: vi.fn(() => 'https://app.orbitmap.ai/api/agent'),
}));

import { CloudAdapter } from '../src/adapters/cloud.js';
import { resolveArea, splitAreaRefs } from '../src/workspace-resolve.js';
import {
  fetchAllPages,
  formatEmptyLine,
  formatHintLine,
  formatScopeLine,
  formatTruncationLine,
  MAX_PAGES,
  printListMeta,
  type ListEnvelope,
  type ListMeta,
} from '../src/list-meta.js';
import { MULTI_AREA_COMMANDS, multiAreaRejection } from '../src/list-options.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';

let fetchSpy: ReturnType<typeof vi.spyOn>;

function ok(body: unknown = { data: [], meta: { count: 0 } }): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Query parameters of the n-th `fetch` call. */
function sentParams(call = 0): URLSearchParams {
  return new URL(fetchSpy.mock.calls[call]![0] as string).searchParams;
}

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
});

afterEach(() => {
  fetchSpy.mockRestore();
  delete process.env['ORBITMAP_AREA'];
});

// ---------------------------------------------------------------------------
// 1. The new filters reach the wire
// ---------------------------------------------------------------------------

describe('CloudAdapter.getTasks — the 9.0.0 filter surface', () => {
  it('sends every new filter under the name the API documents', async () => {
    await new CloudAdapter('key', undefined, API_URL).getTasks({
      status: 'all',
      priority: 'high',
      orbit: 'growth-q3',
      intentId: 'IN-abc234',
      missionId: 'MS-abc123',
      agentId: 'me',
      unassigned: true,
      limit: 50,
      cursor: 'opaque-cursor',
    });

    const params = sentParams();
    expect(params.get('status')).toBe('all');
    expect(params.get('priority')).toBe('high');
    expect(params.get('orbit_id')).toBe('growth-q3');
    expect(params.get('intent_id')).toBe('IN-abc234');
    expect(params.get('mission_id')).toBe('MS-abc123');
    expect(params.get('agent_id')).toBe('me');
    expect(params.get('unassigned')).toBe('1');
    expect(params.get('limit')).toBe('50');
    expect(params.get('cursor')).toBe('opaque-cursor');
  });

  it('sends no filter at all when none was asked for — the list spans the reach', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).getTasks();

    const params = sentParams();
    expect(params.get('area_id')).toBeNull();
    expect(params.get('agent_id')).toBeNull();
    expect(params.get('unassigned')).toBeNull();
    expect(params.get('limit')).toBeNull();
    expect(params.get('cursor')).toBeNull();
  });

  it('narrows with the area_id PARAMETER, not with the header', async () => {
    // The adapter still sends the header (it is the write and single-read context) but
    // the header does not narrow a list, so an explicit
    // --area has to arrive as `area_id` or it silently stops filtering.
    await new CloudAdapter('key', 'orbitmap-cli', API_URL, undefined, [
      'orbitmap-cli',
    ]).getTasks();

    expect(sentParams().get('area_id')).toBe('orbitmap-cli');
    expect((fetchSpy.mock.calls[0]![1] as RequestInit).headers).toMatchObject({
      'X-Orbitmap-Area': 'orbitmap-cli',
    });
  });

  it('comma-joins several areas into one area_id', async () => {
    await new CloudAdapter('key', undefined, API_URL, undefined, ['web', 'api']).getTasks();

    expect(sentParams().get('area_id')).toBe('web,api');
  });

  it('lets an explicit per-call areaId override the resolved one', async () => {
    await new CloudAdapter('key', undefined, API_URL, undefined, ['web']).getTasks({
      areaId: ['api', 'docs'],
    });

    expect(sentParams().get('area_id')).toBe('api,docs');
  });

  it('never sends an empty area_id', async () => {
    await new CloudAdapter('key', undefined, API_URL, undefined, ['', '  ']).getTasks();

    expect(sentParams().has('area_id')).toBe(false);
  });
});

describe('the other lists gained the same paging and filters', () => {
  const adapter = () => new CloudAdapter('key', undefined, API_URL, undefined, ['web']);

  it('issues take intent_id, area_id, limit and cursor', async () => {
    await adapter().listIssues({ status: 'all', intentId: 'IN-x', limit: 10, cursor: 'c1' });

    const params = sentParams();
    expect(params.get('intent_id')).toBe('IN-x');
    expect(params.get('area_id')).toBe('web');
    expect(params.get('limit')).toBe('10');
    expect(params.get('cursor')).toBe('c1');
    expect(params.get('status')).toBe('all');
  });

  it('intents take mission_id, limit and cursor (and never an area — they have none)', async () => {
    await adapter().listIntents({ missionId: 'MS-x', limit: 10, cursor: 'c1' });

    const params = sentParams();
    expect(params.get('mission_id')).toBe('MS-x');
    expect(params.get('limit')).toBe('10');
    expect(params.get('cursor')).toBe('c1');
    expect(params.has('area_id')).toBe(false);
  });

  it.each([
    ['ideas', (a: CloudAdapter) => a.listIdeas({ limit: 5, cursor: 'c' })],
    ['vibes', (a: CloudAdapter) => a.listVibes({ limit: 5, cursor: 'c' })],
    ['documents', (a: CloudAdapter) => a.getDocuments({ limit: 5, cursor: 'c' })],
    ['missions', (a: CloudAdapter) => a.listMissions({ limit: 5, cursor: 'c' })],
  ])('%s page with limit + cursor', async (_name, call) => {
    await call(adapter());

    expect(sentParams().get('limit')).toBe('5');
    expect(sentParams().get('cursor')).toBe('c');
  });
});

// ---------------------------------------------------------------------------
// 2. `--area a,b` — one parser, shared with the API's own
// ---------------------------------------------------------------------------

describe('--area is comma-separated', () => {
  it('splits, trims and de-duplicates, ignoring empties', () => {
    expect(splitAreaRefs('web, api ,,web')).toEqual(['web', 'api']);
    expect(splitAreaRefs(undefined)).toEqual([]);
    expect(splitAreaRefs('')).toEqual([]);
  });

  it('one ref is both the context area and the filter', () => {
    const resolved = resolveArea({ area: 'web', config: {} });

    expect(resolved.area).toBe('web');
    expect(resolved.areas).toEqual(['web']);
  });

  it('several refs are a filter and NO context area — nothing may be picked silently', () => {
    const resolved = resolveArea({ area: 'web,api', config: {} });

    expect(resolved.areas).toEqual(['web', 'api']);
    expect(resolved.area).toBeUndefined();
  });

  it('`--area all` clears the narrowing without naming an area', () => {
    process.env['ORBITMAP_AREA'] = 'web';

    const resolved = resolveArea({ area: 'all', config: {} });

    expect(resolved.areas).toEqual([]);
    expect(resolved.allAreas).toBe(true);
    // `all` is never itself an area: the context area keeps coming from the rungs below
    // (the directory), which is what leaves writes and single-entity reads working.
    expect(resolved.area).not.toBe('all');
  });

  it('ORBITMAP_AREA narrows the same way, and the flag outranks it', () => {
    process.env['ORBITMAP_AREA'] = 'web,api';
    expect(resolveArea({ config: {} }).areas).toEqual(['web', 'api']);

    expect(resolveArea({ area: 'docs', config: {} }).areas).toEqual(['docs']);
  });

  it('a directory-derived area is NOT a list filter', () => {
    // The CLI sends the header from every area-mapped
    // directory, so treating that as narrowing would leave `orbitmap tasks` answering with
    // one area's work. Only an explicit ref fills `areas`.
    const resolved = resolveArea({ config: { area: 'global-area' } });

    expect(resolved.areas).toEqual([]);
  });
});

describe('multi-area is rejected where an area is a destination, not a filter', () => {
  it('allows it on every list command', () => {
    for (const path of MULTI_AREA_COMMANDS) {
      expect(multiAreaRejection(path, 'web,api')).toBeUndefined();
    }
  });

  it('rejects it on a write, naming both areas and where it would have worked', () => {
    const message = multiAreaRejection('create', 'web,api');

    expect(message).toContain('web, api');
    expect(message).toContain('needs exactly');
    expect(message).toContain('tasks');
  });

  it('says nothing about a single area, or about `all`', () => {
    expect(multiAreaRejection('create', 'web')).toBeUndefined();
    expect(multiAreaRejection('create', undefined)).toBeUndefined();
    expect(multiAreaRejection('create', 'all')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. `--all` follows the cursor
// ---------------------------------------------------------------------------

describe('--all follows next_cursor to the end', () => {
  interface Row {
    id: string;
    area?: { slug: string } | null;
  }

  function twoPages(): (cursor?: string) => Promise<ListEnvelope<Row>> {
    const pages: Record<string, ListEnvelope<Row>> = {
      '': {
        data: [
          { id: 'a', area: { slug: 'web' } },
          { id: 'b', area: { slug: 'api' } },
        ],
        meta: {
          count: 2,
          total: 3,
          next_cursor: 'page-2',
          per_area: [
            { slug: 'api', shown: 1, total: 1 },
            { slug: 'web', shown: 1, total: 2 },
          ],
          applied_filters: { areas: 'all reachable (2)', status: 'todo', limit: 2 },
        },
      },
      'page-2': {
        data: [{ id: 'c', area: { slug: 'web' } }],
        meta: { count: 1, total: 3, next_cursor: null, per_area: [] },
      },
    };

    return async (cursor?: string) => pages[cursor ?? '']!;
  }

  it('assembles every row of every page', async () => {
    const assembled = await fetchAllPages<Row>(twoPages(), (row) => row.area?.slug ?? null);

    expect(assembled.data.map((row) => row.id)).toEqual(['a', 'b', 'c']);
  });

  it('reports a complete result: count = rows, no next cursor, per-area shown recomputed', async () => {
    const assembled = await fetchAllPages<Row>(twoPages(), (row) => row.area?.slug ?? null);

    expect(assembled.meta?.count).toBe(3);
    expect(assembled.meta?.next_cursor).toBeNull();
    expect(assembled.meta?.total).toBe(3);
    expect(assembled.meta?.per_area).toEqual([
      { slug: 'api', shown: 1, total: 1 },
      { slug: 'web', shown: 2, total: 2 },
    ]);
    // The filters describe the query, not the page, so they survive the assembly.
    expect(assembled.meta?.applied_filters?.status).toBe('todo');
  });

  it('stops when the server repeats a cursor instead of looping forever', async () => {
    let calls = 0;
    const stuck = async (): Promise<ListEnvelope<Row>> => {
      calls += 1;
      return { data: [{ id: `row-${calls}` }], meta: { next_cursor: 'same' } };
    };

    const assembled = await fetchAllPages<Row>(stuck);

    expect(calls).toBe(2);
    expect(assembled.data).toHaveLength(2);
  });

  it('never asks for more than MAX_PAGES pages', async () => {
    let calls = 0;
    const endless = async (): Promise<ListEnvelope<Row>> => {
      calls += 1;
      return { data: [{ id: `row-${calls}` }], meta: { next_cursor: `cursor-${calls}` } };
    };

    await fetchAllPages<Row>(endless);

    expect(calls).toBeLessThanOrEqual(MAX_PAGES + 1);
  });
});

// ---------------------------------------------------------------------------
// 4. The applied_filters block, always
// ---------------------------------------------------------------------------

describe('the applied_filters block is rendered under every result', () => {
  const fullMeta: ListMeta = {
    count: 30,
    total: 143,
    next_cursor: 'more',
    per_area: Array.from({ length: 7 }, (_, i) => ({
      slug: `area-${i}`,
      shown: 4,
      total: 20,
    })),
    applied_filters: {
      areas: 'all reachable (7)',
      status: 'todo,in_progress',
      hidden_by_status: 46,
      assignee: 'any',
      intent: null,
      mission: null,
      limit: 30,
    },
  };

  it('states the scope in words, including what the status filter hid', () => {
    const line = formatScopeLine(fullMeta);
    for (const value of ['7 reachable areas', 'todo,in_progress', '46 hidden', '--status all', 'any']) {
      expect(line).toContain(value);
    }
  });

  it('names an explicit narrowing verbatim, so a short list is never a mystery', () => {
    const line = formatScopeLine({
      applied_filters: {
        areas: 'demo,web (2 of 7)',
        status: 'all',
        hidden_by_status: 0,
        assignee: 'unassigned',
        intent: 'IN-abc234',
        mission: 'MS-abc123',
      },
    });

    for (const value of ['demo,web (2 of 7)', 'all', 'unassigned', 'IN-abc234', 'MS-abc123']) {
      expect(line).toContain(value);
    }
  });

  it('says nothing when the server said nothing (local mode, or an older API)', () => {
    expect(formatScopeLine({ count: 2 })).toBeUndefined();
    expect(formatScopeLine(undefined)).toBeUndefined();
  });

  it('attaches the scope to an EMPTY result — the case a filtering bug hides behind', () => {
    const line = formatEmptyLine('tasks', fullMeta);
    expect(line).toContain('No tasks');
    expect(line).toContain(formatScopeLine(fullMeta));
    expect(formatEmptyLine('tasks', undefined)).toContain('No tasks');
  });

  it('reports a truncated result and how to get the rest', () => {
    const line = formatTruncationLine(fullMeta, 30);
    for (const value of ['30 of 143', '7 areas', '--all']) {
      expect(line).toContain(value);
    }
  });

  it('says nothing about truncation once every row is on screen', () => {
    expect(formatTruncationLine(fullMeta, 143)).toBeUndefined();
    expect(formatTruncationLine({ count: 2 }, 2)).toBeUndefined();
  });

  it('prints the intent hint verbatim, as a line of its own', () => {
    const hint = {
      hint: {
        type: 'intent_in_progress',
        intent_number: 'IN-abc234',
        count: 3,
        flag: '--intent IN-abc234',
        message: '3 of these belong to IN-abc234 — focus with --intent IN-abc234.',
      },
    };

    expect(formatHintLine(hint)).toBe(
      '3 of these belong to IN-abc234 — focus with --intent IN-abc234.',
    );
    expect(formatHintLine({ count: 1 })).toBeUndefined();
  });

  it('prints truncation, then the hint, then the scope — and never reorders rows', () => {
    const lines: string[] = [];
    printListMeta({ ...fullMeta, hint: { message: 'hint line' } }, 30, (line) =>
      lines.push(line),
    );

    const at = (fragment: string) => lines.findIndex((line) => line.includes(fragment));
    expect(at('30 of 143')).toBeGreaterThan(-1);
    expect(at('hint line')).toBeGreaterThan(at('30 of 143'));
    expect(at('Scope:')).toBeGreaterThan(at('hint line'));
  });

  it('prints nothing at all when there is nothing honest to say', () => {
    const lines: string[] = [];
    printListMeta({ count: 2 }, 2, (line) => lines.push(line));

    expect(lines).toEqual([]);
  });
});
