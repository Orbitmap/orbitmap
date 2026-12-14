/**
 * What `orbitmap tasks` and `orbitmap context` show across areas and assignees, end to end on
 * the client: a CLIENT-side regression must not pass while the API is green.
 *
 * The promises are about what the user READS. `orbitmap tasks` could keep sending the right
 * request and still hide a colleague's row, drop the scope line, print "No tasks." with no
 * reason attached, or stop turning `--area` into the `area_id` parameter — and every
 * provider test would stay green. So the behaviours with a visible client surface are pinned
 * here:
 *
 *   - three areas, three assignees — the rendered list shows all of them;
 *   - `orbitmap context` surfaces the workspace's real work, not just the caller's —
 *     since API 10.0.0 that means workitems and unfiltered intents, not a task list;
 *   - `--intent IN-x` is ONE call, spans areas, and says so;
 *   - `--area` narrows — as the `area_id` parameter, never as the header alone;
 *   - with 143 tasks the output shows 30 and states the total and the per-area split.
 *
 * An area appearing, a deny row being honoured and a 409 being raised are decided by the
 * provider, so they are not duplicated here.
 *
 * MOCKED PROVIDER, REAL EVERYTHING ELSE. `fetch` is spied on and answers like the 9.0.0 API
 * — including `meta.applied_filters`, `per_area` and `total` — while the command, the
 * adapter, the query-string building and the rendering are all the real code. Offline
 * throughout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

vi.mock('../src/adapters/factory.js', () => ({
  createAdapter: vi.fn(),
}));

import { CloudAdapter } from '../src/adapters/cloud.js';
import { createAdapter } from '../src/adapters/factory.js';
import { contextCommand } from '../src/commands/context.js';
import { tasksCommand, type TaskItem } from '../src/commands/tasks.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';

const ALPHA = { id: 'area-alpha', slug: 'alpha', name: 'Alpha Area' };
const BRAVO = { id: 'area-bravo', slug: 'bravo', name: 'Bravo Area' };
const CHARLIE = { id: 'area-charlie', slug: 'charlie', name: 'Charlie Area' };

const ME = 'agent-me';
const COLLEAGUE = 'agent-colleague';
const INTENT = 'IN-abc234';

/** The workspace the mocked provider serves: three areas, three assignees. */
const WORKSPACE_TASKS: TaskItem[] = [
  taskRow({ id: 't-alpha', number: 'TS-aaa111', title: 'Alpha work', area: ALPHA, agentId: ME }),
  taskRow({
    id: 't-bravo',
    number: 'TS-bbb222',
    title: 'Bravo work',
    area: BRAVO,
    agentId: COLLEAGUE,
    intentId: INTENT,
  }),
  taskRow({ id: 't-charlie', number: 'TS-ccc333', title: 'Charlie work', area: CHARLIE, agentId: null }),
  taskRow({
    id: 't-alpha-2',
    number: 'TS-ddd444',
    title: 'Alpha intent work',
    area: ALPHA,
    agentId: null,
    intentId: INTENT,
  }),
];

function taskRow(input: {
  id: string;
  number: string;
  title: string;
  area: { id: string; slug: string; name: string };
  agentId: string | null;
  intentId?: string | null;
}): TaskItem {
  return {
    id: input.id,
    title: input.title,
    description: null,
    status: 'todo',
    priority: 'medium',
    delivery_status: null,
    branch_name: null,
    sort_order: 0,
    estimated_effort: null,
    created_at: '2026-08-18T10:00:00Z',
    task_number: input.number.replace('TS-', ''),
    display_number: input.number,
    agent_id: input.agentId,
    assigned_user_id: null,
    intent_id: input.intentId ?? null,
    mission_id: null,
    area: input.area,
  };
}

/** `meta.applied_filters`, shaped exactly as API 9.0.0 sends it. */
function appliedFilters(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    areas: 'all reachable (3)',
    status: 'todo,in_progress',
    hidden_by_status: 0,
    assignee: 'any',
    intent: null,
    mission: null,
    limit: 30,
    ...overrides,
  };
}

function perArea(rows: TaskItem[]): Array<{ slug: string | null; shown: number; total: number }> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const slug = row.area?.slug ?? '';
    counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  return [...counts].map(([slug, shown]) => ({ slug, shown, total: shown }));
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
let logs: string[];
let sandbox: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;

/**
 * `orbitmap context` re-runs the local resolution ladder to report WHY it resolved the way
 * it did, and that ladder walks up from `cwd` and reads the machine-wide config. Run from
 * this repository it would find whatever `.orbitmap` directory the developer happens to
 * have above it, so every context assertion runs from an empty temp directory with the
 * environment scrubbed — the same hermetic setup `context-command.test.ts` uses.
 */
const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_WORKSPACE_ID',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
] as const;

/**
 * The mocked provider: it answers `/tasks` by applying the SAME filters the real API
 * applies (`area_id`, `intent_id`) to the fixture workspace, and `/context` with the
 * workspace-shaped context. A client that forgets to send a filter therefore gets the
 * unfiltered answer back — which is what makes these assertions bite.
 */
function mockProvider(taskOverride?: (params: URLSearchParams) => unknown): void {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const params = url.searchParams;

    if (url.pathname.endsWith('/tasks')) {
      if (taskOverride) return json(taskOverride(params));

      const areaFilter = params.get('area_id')?.split(',').filter(Boolean) ?? [];
      const intentFilter = params.get('intent_id');

      const rows = WORKSPACE_TASKS.filter(
        (row) =>
          (areaFilter.length === 0 || areaFilter.includes(row.area?.slug ?? '')) &&
          (intentFilter === null || row.intent_id === intentFilter),
      );

      return json({
        data: rows,
        meta: {
          count: rows.length,
          total: rows.length,
          next_cursor: null,
          per_area: perArea(rows),
          applied_filters: appliedFilters({
            areas: areaFilter.length > 0 ? `${areaFilter.join(',')} (${areaFilter.length} of 3)` : 'all reachable (3)',
            intent: intentFilter,
          }),
          scope: 'workspace',
          workspace: { id: 'ws-1', slug: 'orbitmap', name: 'Orbitmap' },
        },
      });
    }

    if (url.pathname.endsWith('/context')) {
      // The 10.0.0 workspace-branch context: matching material, not a work queue.
      // Work the caller does not own still surfaces — as a colleague's workitem and
      // as intents with no status filter (the closed one included).
      return json({
        data: {
          agent: { id: ME, name: 'Fresh Agent', slug: 'fresh-agent' },
          workspace: { id: 'ws-1', name: 'Orbitmap', slug: 'orbitmap' },
          missions: [
            {
              number: 'MS-000001',
              name: 'Launch',
              status: 'active',
              outcome_tldr: 'Launch is live.',
            },
          ],
          intents: [
            {
              number: INTENT,
              name: 'One list',
              status: 'build',
              mission: 'MS-000001',
              areas: ['alpha', 'bravo'],
              outcome_tldr: 'One list spans the workspace.',
              design_tldr: null,
              plan_tldr: null,
            },
            {
              number: 'IN-fin1sh',
              name: 'Finished last week',
              status: 'done',
              mission: null,
              areas: ['charlie'],
              outcome_tldr: 'Shipped and closed.',
              design_tldr: null,
              plan_tldr: null,
            },
          ],
          workitems: [
            {
              number: 'TS-bbb222',
              title: 'Bravo work',
              status: 'todo',
              area: 'bravo',
              mission: 'MS-000001',
            },
          ],
          areas: [ALPHA, BRAVO, CHARLIE].map((a) => ({
            slug: a.slug,
            name: a.name,
            description: null,
            default_branch: 'main',
            git_url: null,
          })),
          documents: [],
          meta: {
            more: {
              intent: 'intent show IN-x · tasks --intent IN-x',
              mission: 'mission show MS-x · tasks --mission MS-x',
              task: 'task show TS-x',
              document: 'doc <slug>',
            },
          },
        },
      });
    }

    return json({ data: null });
  }) as ReturnType<typeof vi.spyOn>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Query parameters of the n-th request the CLI actually made. */
function sentParams(call = 0): URLSearchParams {
  return new URL(fetchSpy.mock.calls[call]![0] as string).searchParams;
}

function out(): string {
  return logs.join('\n');
}

beforeEach(() => {
  logs = [];
  process.exitCode = undefined;

  originalCwd = process.cwd();
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-tasks-scope-')));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env['ORBITMAP_CONFIG_HOME'] = join(sandbox, 'config');
  process.chdir(sandbox);

  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});

  // The real wiring the factory performs in production: the explicit `--area` refs become
  // the adapter's list filter, NOT just the header.
  vi.mocked(createAdapter).mockImplementation(async (explicitArea?: string) => {
    const areas = explicitArea ? explicitArea.split(',').map((a) => a.trim()) : [];
    return new CloudAdapter('key', explicitArea, API_URL, undefined, areas) as never;
  });
});

afterEach(() => {
  fetchSpy?.mockRestore();
  vi.restoreAllMocks();
  process.exitCode = undefined;

  process.chdir(originalCwd);
  rmSync(sandbox, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ---------------------------------------------------------------------------
// three areas, three assignees, one list
// ---------------------------------------------------------------------------

describe('a fresh key lists every area and every assignee', () => {
  it('renders work from all three areas, including a colleague’s and an unclaimed one', async () => {
    mockProvider();

    await tasksCommand({ json: false });

    const rendered = out();
    expect(rendered).toContain('TS-aaa111'); // mine
    expect(rendered).toContain('TS-bbb222'); // the colleague's
    expect(rendered).toContain('TS-ccc333'); // nobody's
    expect(rendered).toContain('Alpha Area (alpha)');
    expect(rendered).toContain('Bravo Area (bravo)');
    expect(rendered).toContain('Charlie Area (charlie)');
    expect(process.exitCode).toBeUndefined();
  });

  it('asks for no assignee narrowing at all — the default is everyone', async () => {
    mockProvider();

    await tasksCommand({ json: false });

    const params = sentParams();
    expect(params.get('agent_id')).toBeNull();
    expect(params.get('unassigned')).toBeNull();
    expect(params.get('area_id')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// context reports the workspace's real task list
// ---------------------------------------------------------------------------

describe('orbitmap context shows work the caller does not own', () => {
  // Since API 10.0.0 the context is matching material, not a task list — but the
  // workspace's REAL work still surfaces regardless of who holds it. A colleague's mission workitem and a closed intent both render.
  it('prints the colleague’s workitem and the closed intent, visibly marked', async () => {
    mockProvider();

    await contextCommand({ json: false });

    const rendered = out();
    expect(rendered).toContain('TS-bbb222'); // the colleague's mission workitem
    expect(rendered).toContain('Bravo work [todo] (bravo · MS-000001)');
    // No status filter upstream — the closed intent is present AND marked.
    expect(rendered).toContain('Finished last week [done — closed]');
    // The active mission frames the render.
    expect(rendered).toContain('▸ MS-000001 Launch [active]');
    // …and the closing pointer line comes straight from meta.more.
    expect(rendered).toContain('More: intent show IN-x · tasks --intent IN-x');
  });

  it('passes the matching material through to --json untouched', async () => {
    mockProvider();

    await contextCommand({ json: true });

    const payload = JSON.parse(out()) as {
      data: {
        tasks?: unknown;
        workitems: Array<{ number: string; area: string | null }>;
        intents: Array<{ number: string; status: string }>;
      };
    };

    // The old task array is gone — a consumer reading data.tasks now gets nothing.
    expect(payload.data.tasks).toBeUndefined();
    expect(payload.data.workitems.map((w) => w.number)).toContain('TS-bbb222');
    expect(payload.data.intents.map((i) => i.status)).toContain('done');
  });
});

// ---------------------------------------------------------------------------
// one call answers "what is under this intent"
// ---------------------------------------------------------------------------

describe('--intent spans areas in a single call', () => {
  it('sends intent_id once and renders the intent’s work from two areas', async () => {
    mockProvider();

    await tasksCommand({ json: false, intent: INTENT });

    expect(fetchSpy.mock.calls).toHaveLength(1);
    expect(sentParams().get('intent_id')).toBe(INTENT);

    const rendered = out();
    expect(rendered).toContain('TS-bbb222'); // colleague's, in Bravo
    expect(rendered).toContain('TS-ddd444'); // unclaimed, in Alpha
    expect(rendered).not.toContain('TS-ccc333'); // unrelated
    expect(rendered).toContain('Alpha Area (alpha)');
    expect(rendered).toContain('Bravo Area (bravo)');

    // And the answer says which intent produced it.
    expect(rendered).toContain(`intent ${INTENT}`);
  });
});

// ---------------------------------------------------------------------------
// --area still narrows, and narrows as a PARAMETER
// ---------------------------------------------------------------------------

describe('--area narrows to one area', () => {
  it('sends the area as the area_id parameter and prints only that area', async () => {
    mockProvider();

    await tasksCommand({ json: false, area: 'alpha' });

    // The header does not narrow a list, so an --area that only set the header would
    // silently stop filtering while every provider test stayed green.
    expect(sentParams().get('area_id')).toBe('alpha');

    const rendered = out();
    expect(rendered).toContain('TS-aaa111');
    expect(rendered).not.toContain('TS-bbb222');
    expect(rendered).not.toContain('TS-ccc333');
    expect(rendered).toContain('areas alpha (1 of 3)');
  });
});

// ---------------------------------------------------------------------------
// the list states the filters that produced it
// ---------------------------------------------------------------------------

describe('143 tasks show 30, and the output says so', () => {
  it('prints the page, the grand total and the scope that produced them', async () => {
    const page = Array.from({ length: 30 }, (_, index) =>
      taskRow({
        id: `t-${index}`,
        number: `TS-p${String(index).padStart(5, '0')}`,
        title: `Task ${index}`,
        area: ALPHA,
        agentId: index % 2 === 0 ? COLLEAGUE : null,
      }),
    );

    mockProvider(() => ({
      data: page,
      meta: {
        count: 30,
        total: 143,
        next_cursor: 'opaque-cursor',
        per_area: [
          { slug: 'alpha', shown: 30, total: 61 },
          { slug: 'bravo', shown: 0, total: 47 },
          { slug: 'charlie', shown: 0, total: 35 },
        ],
        applied_filters: appliedFilters(),
        scope: 'workspace',
        workspace: { id: 'ws-1', slug: 'orbitmap', name: 'Orbitmap' },
      },
    }));

    await tasksCommand({ json: false });

    const rendered = out();
    // The heading never overstates what is on screen.
    expect(rendered).toContain('Tasks (30 of 143)');
    // What was left out, and how to get it.
    expect(rendered).toContain('30 of 143 shown across 3 areas — run with --all for every row.');
    // And the filters that produced it — always, not only when empty or truncated.
    expect(rendered).toContain('Scope: all 3 reachable areas, status todo,in_progress, assignee any.');
  });

  it('never answers with a bare “no tasks” — an empty list states its scope too', async () => {
    mockProvider(() => ({
      data: [],
      meta: {
        count: 0,
        total: 0,
        next_cursor: null,
        per_area: [],
        applied_filters: appliedFilters({ hidden_by_status: 46 }),
      },
    }));

    await tasksCommand({ json: false });

    const rendered = out();
    expect(rendered).toContain('No tasks.');
    expect(rendered).toContain('all 3 reachable areas');
    expect(rendered).toContain('status todo,in_progress (46 hidden, add --status all)');
    expect(rendered).toContain('assignee any');
  });
});
