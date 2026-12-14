/**
 * Local mode against the 9.0.0 list contract.
 *
 * `tests/contract/commands.test.ts` already proves the local ENVELOPE matches the cloud
 * goldens key for key. What it cannot prove, on a one-area workspace holding two rows, is
 * the behaviour behind that envelope, which is the whole point of the change:
 *
 * 1. **Default scope** — a list spans EVERY area of the workspace, and the directory-derived
 *    context area does not shrink it. That is only visible with more than one area.
 * 2. **The flags actually filter** — `--status all`, `--intent`, `--mission`, `--agent`,
 *    `--unassigned`, multi-value `--area`; a flag that is accepted but dropped would pass a
 *    shape check.
 * 3. **Paging** — `--limit` defaults to 30, `next_cursor` advances, and `--all` (through the
 *    real `fetchAllPages`) assembles every page.
 * 4. **What cannot be honoured says so** — `--orbit` and a forged cursor fail loudly rather
 *    than answering something that merely looks right.
 *
 * Everything runs against a REAL on-disk workspace through the LocalAdapter. Offline by
 * construction: local mode never opens a socket.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { OrbitMapAPIError } from '../src/errors.js';
import { fetchAllPages, type ListEnvelope } from '../src/list-meta.js';

const CLI_AREA = 'my-cli';
const APP_AREA = 'my-app';

let dir: string;
let workspacePath: string;
let store: LocalStore;

/** Adapter with no explicit area filter — the "I just typed `orbitmap tasks`" case. */
let adapter: LocalAdapter;
/** Adapter standing in the CLI area, exactly as a directory-derived context would. */
let inCliArea: LocalAdapter;

type Dict = Record<string, unknown>;

interface Envelope {
  data: Dict[];
  meta: {
    count: number;
    total: number;
    next_cursor: string | null;
    per_area: Array<{ slug: string | null; shown: number; total: number }>;
    applied_filters: Dict;
    scope: string;
    workspace: Dict;
  };
}

/** A fresh two-area workspace with no `default_area`, in its own temp directory. */
async function scaffoldWorkspace(): Promise<{ dir: string; workspacePath: string; store: LocalStore }> {
  const dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-lists-'));
  const workspacePath = join(dir, 'workspace');
  const store = new LocalStore(workspacePath);
  await store.scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'Alpha CLI', slug: CLI_AREA },
  });
  await store.scaffoldArea({ name: 'Beta App', slug: APP_AREA });

  // No `default_area`: nothing in the workspace pins one, so the context area is only ever
  // what the caller (or the directory) supplies.
  const workspace = await store.readWorkspace();
  delete workspace.default_area;
  await store.writeWorkspace(workspace);
  return { dir, workspacePath, store };
}

beforeEach(async () => {
  ({ dir, workspacePath, store } = await scaffoldWorkspace());
  adapter = new LocalAdapter({ workspacePath });
  inCliArea = new LocalAdapter({ workspacePath, area: CLI_AREA });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ── Helpers ─────────────────────────────────────────────────────────────────

function area(slug: string, areas?: string[]): LocalAdapter {
  return new LocalAdapter({ workspacePath, area: slug, ...(areas ? { areas } : {}) });
}

async function createTask(
  slug: string,
  title: string,
  extra: Dict = {},
): Promise<Dict> {
  const response = (await area(slug).createTask({ title, ...extra })) as {
    data: Dict;
  };
  return response.data;
}

async function expectApiError(
  run: () => Promise<unknown>,
  code: string,
): Promise<OrbitMapAPIError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected ${code} to be thrown`).toBeInstanceOf(OrbitMapAPIError);
  expect((caught as OrbitMapAPIError).code).toBe(code);
  return caught as OrbitMapAPIError;
}

/** Titles of a list envelope, in the order the adapter returned them. */
function titles(envelope: Envelope): string[] {
  return envelope.data.map((row) => row.title as string);
}

// ── 1. Default scope ────────────────────────────────────────────────────────

describe('default scope — every area of the workspace', () => {
  beforeEach(async () => {
    await createTask(CLI_AREA, 'CLI task');
    await createTask(APP_AREA, 'App task');
  });

  it('spans both areas even though an area IS in context', async () => {
    const listed = (await inCliArea.getTasks()) as Envelope;

    expect(titles(listed).sort()).toEqual(['App task', 'CLI task']);
    expect(listed.meta.applied_filters.areas).toBe('all reachable (2)');
    expect(listed.meta.scope).toBe('workspace');
  });

  it('splits the total per area, and every row names its own', async () => {
    const listed = (await inCliArea.getTasks()) as Envelope;

    expect(listed.meta.per_area).toEqual([
      { slug: CLI_AREA, shown: 1, total: 1 },
      { slug: APP_AREA, shown: 1, total: 1 },
    ]);
    for (const row of listed.data) {
      expect((row.area as Dict).slug).toEqual(expect.any(String));
    }
  });

  it('narrows only when an area was EXPLICITLY named', async () => {
    const listed = (await area(CLI_AREA, [CLI_AREA]).getTasks()) as Envelope;

    expect(titles(listed)).toEqual(['CLI task']);
    expect(listed.meta.applied_filters.areas).toBe(`${CLI_AREA} (1 of 2)`);
    expect(listed.meta.total).toBe(1);
  });

  it('takes several named areas at once', async () => {
    const listed = (await area(CLI_AREA, [APP_AREA, CLI_AREA]).getTasks()) as Envelope;

    expect(titles(listed).sort()).toEqual(['App task', 'CLI task']);
    // Naming every area narrows nothing, so it is reported as the unnarrowed reach rather
    // than as a filter that hid rows it did not hide.
    expect(listed.meta.applied_filters.areas).toBe('all reachable (2)');
  });

  it('lets a per-call areaId override the adapter-wide filter', async () => {
    const listed = (await area(CLI_AREA, [CLI_AREA]).getTasks({
      areaId: APP_AREA,
    })) as Envelope;

    expect(titles(listed)).toEqual(['App task']);
  });

  it('rejects an area the workspace does not have, listing the ones it does', async () => {
    const error = await expectApiError(
      () => area(CLI_AREA, ['nope']).getTasks(),
      'NOT_FOUND',
    );
    expect(error.details?.['available_areas']).toEqual([APP_AREA, CLI_AREA]);
  });

  it('spans every area for issues, ideas and vibes too', async () => {
    await area(CLI_AREA).registerIssue({ title: 'CLI issue', description: 'x' });
    await area(APP_AREA).registerIssue({ title: 'App issue', description: 'y' });
    await area(CLI_AREA).logVibe({ content: 'cli', type: 'note' });
    await area(APP_AREA).logVibe({ content: 'app', type: 'note' });

    const issues = (await inCliArea.listIssues()) as Envelope;
    expect(titles(issues).sort()).toEqual(['App issue', 'CLI issue']);

    const vibes = (await inCliArea.listVibes()) as Envelope;
    expect(vibes.meta.count).toBe(2);
    expect(vibes.meta.per_area).toHaveLength(2);
  });
});

// ── 2. Status ───────────────────────────────────────────────────────────────

describe('status filtering and the honest hidden count', () => {
  beforeEach(async () => {
    const done = await createTask(CLI_AREA, 'Finished');
    await area(CLI_AREA).updateTaskStatus(done.display_number as string, 'done');
    await createTask(CLI_AREA, 'Open');
  });

  it('defaults to todo,in_progress and REPORTS what that hid', async () => {
    const listed = (await adapter.getTasks()) as Envelope;

    expect(titles(listed)).toEqual(['Open']);
    expect(listed.meta.applied_filters.status).toBe('todo,in_progress');
    // The number that turns "one task" from a mystery into an answer.
    expect(listed.meta.applied_filters.hidden_by_status).toBe(1);
  });

  it('--status all clears the default', async () => {
    const listed = (await adapter.getTasks({ status: 'all' })) as Envelope;

    expect(titles(listed).sort()).toEqual(['Finished', 'Open']);
    expect(listed.meta.applied_filters.status).toBe('all');
    expect(listed.meta.applied_filters.hidden_by_status).toBe(0);
  });

  it('takes an explicit comma-separated set', async () => {
    const listed = (await adapter.getTasks({ status: 'done' })) as Envelope;

    expect(titles(listed)).toEqual(['Finished']);
    expect(listed.meta.applied_filters.status).toBe('done');
    expect(listed.meta.applied_filters.hidden_by_status).toBe(1);
  });

  it('applies each list its own default', async () => {
    const issues = (await adapter.listIssues()) as Envelope;
    expect(issues.meta.applied_filters.status).toBe('open,investigating');

    const ideas = (await adapter.listIdeas()) as Envelope;
    expect(ideas.meta.applied_filters.status).toBe('pending,accepted');

    const intents = (await adapter.listIntents()) as Envelope;
    expect(intents.meta.applied_filters.status).toBe('new,design,plan,build,in_review');

    const missions = (await adapter.listMissions()) as Envelope;
    expect(missions.meta.applied_filters.status).toBe('new,active');

    // Vibes have no status dimension at all — `all` is the honest report, not `null`.
    const vibes = (await adapter.listVibes()) as Envelope;
    expect(vibes.meta.applied_filters.status).toBe('all');
  });
});

// ── 3. Assignee ─────────────────────────────────────────────────────────────

describe('--agent / --unassigned', () => {
  beforeEach(async () => {
    // Created tasks are held by the implicit local agent…
    await createTask(CLI_AREA, 'Mine');
    // …and one is left held by nobody. Local mode has no unassign route (the one agent
    // always claims what it creates), but the files are on disk and a human — or another
    // tool — can leave a task free, so the listing has to cope with it.
    const free = await createTask(CLI_AREA, 'Free');
    const file = (await store.tryReadEntity('task', free.display_number as string))!;
    file.frontmatter.assigned_agent = null;
    file.frontmatter.assigned_user = null;
    await store.writeEntity(file);
  });

  it('defaults to every assignee', async () => {
    const listed = (await adapter.getTasks()) as Envelope;

    expect(listed.meta.applied_filters.assignee).toBe('any');
    expect(listed.meta.count).toBe(2);
  });

  it('--agent me keeps only the local agent’s work', async () => {
    const listed = (await adapter.getTasks({ agentId: 'me' })) as Envelope;

    expect(titles(listed)).toEqual(['Mine']);
    expect(listed.meta.applied_filters.assignee).toBe('me');
  });

  it('--unassigned keeps only what nobody holds', async () => {
    const listed = (await adapter.getTasks({ unassigned: true })) as Envelope;

    expect(titles(listed)).toEqual(['Free']);
    expect(listed.meta.applied_filters.assignee).toBe('unassigned');
  });

  it('another agent matches nothing, and the scope says whose work was asked for', async () => {
    // Local mode has exactly one agent (docs/files-format.md, "Not in files mode"), so this is empty by construction — but it
    // is empty WITH A REASON attached, which is the difference that matters.
    const listed = (await adapter.getTasks({ agentId: 'someone-else' })) as Envelope;

    expect(listed.data).toEqual([]);
    expect(listed.meta.applied_filters.assignee).toBe('someone-else');
  });
});

// ── 4. Intent / mission ─────────────────────────────────────────────────────

describe('--intent / --mission', () => {
  let intentNumber: string;
  let missionNumber: string;

  beforeEach(async () => {
    const intent = (await adapter.createIntent({ name: 'Auth rework' })) as { data: Dict };
    intentNumber = intent.data.display_number as string;
    const mission = (await adapter.createMission({ name: 'Ship v1' })) as { data: Dict };
    missionNumber = mission.data.display_number as string;

    await createTask(CLI_AREA, 'On the intent', { intent_id: intentNumber });

    // A task cannot carry both (rule: an item on an intent inherits that intent's mission),
    // so the mission gets a task of its own.
    const onMission = await createTask(CLI_AREA, 'On the mission');
    await adapter.linkMissionItem(missionNumber, {
      item_type: 'task',
      item_id: onMission.task_id as string,
    });

    await createTask(APP_AREA, 'Unrelated');
  });

  it('--intent keeps only that intent’s tasks, and echoes the ref', async () => {
    const listed = (await adapter.getTasks({ intentId: intentNumber })) as Envelope;

    expect(titles(listed)).toEqual(['On the intent']);
    expect(listed.meta.applied_filters.intent).toBe(intentNumber);
  });

  it('accepts the bare code as well as the prefixed form', async () => {
    const bare = intentNumber.slice(3);
    const listed = (await adapter.getTasks({ intentId: bare })) as Envelope;

    expect(titles(listed)).toEqual(['On the intent']);
  });

  it('--mission keeps only that mission’s tasks', async () => {
    const listed = (await adapter.getTasks({ missionId: missionNumber })) as Envelope;

    expect(titles(listed)).toEqual(['On the mission']);
    expect(listed.meta.applied_filters.mission).toBe(missionNumber);
  });

  it('an intent that does not exist is an error, not an empty list', async () => {
    // An empty answer would read as "no work on it" — the one thing it must not mean.
    await expectApiError(() => adapter.getTasks({ intentId: 'IN-zzzzzz' }), 'NOT_FOUND');
  });

  it('issues take --intent too', async () => {
    const issue = (await area(CLI_AREA).registerIssue({
      title: 'Linked issue',
      description: 'x',
      intent_id: intentNumber,
    })) as { data: Dict };
    expect(issue.data.display_number).toBeTruthy();
    await area(APP_AREA).registerIssue({ title: 'Loose issue', description: 'y' });

    const listed = (await adapter.listIssues({ intentId: intentNumber })) as Envelope;
    expect(titles(listed)).toEqual(['Linked issue']);
    expect(listed.meta.applied_filters.intent).toBe(intentNumber);
  });

  it('intents take --mission', async () => {
    const intents = (await adapter.listIntents({ missionId: missionNumber })) as Envelope;

    expect(intents.data).toEqual([]);
    expect(intents.meta.applied_filters.mission).toBe(missionNumber);
  });
});

// ── 5. Paging ───────────────────────────────────────────────────────────────

describe('--limit, next_cursor and --all', () => {
  // Every test here only reads, so the 35 tasks are created once, in a workspace of their own
  // (the file-level hooks give every other test a fresh one).
  let pagedDir: string;
  let paged: LocalAdapter;

  beforeAll(async () => {
    const created = await scaffoldWorkspace();
    pagedDir = created.dir;
    paged = new LocalAdapter({ workspacePath: created.workspacePath });
    const inCli = new LocalAdapter({ workspacePath: created.workspacePath, area: CLI_AREA });
    for (let index = 1; index <= 35; index += 1) {
      await inCli.createTask({ title: `Task ${String(index).padStart(2, '0')}` });
    }
  });

  afterAll(async () => {
    await rm(pagedDir, { recursive: true, force: true });
  });

  it('defaults to 30 rows and hands back a cursor for the rest', async () => {
    const first = (await paged.getTasks()) as Envelope;

    expect(first.data).toHaveLength(30);
    expect(first.meta.count).toBe(30);
    expect(first.meta.total).toBe(35);
    expect(first.meta.applied_filters.limit).toBe(30);
    expect(first.meta.next_cursor).toBe('30');
    // `shown` is this page, `total` is everything the filters matched.
    expect(first.meta.per_area).toEqual([{ slug: CLI_AREA, shown: 30, total: 35 }]);
  });

  it('follows the cursor to the last page', async () => {
    const first = (await paged.getTasks()) as Envelope;
    const second = (await paged.getTasks({
      cursor: first.meta.next_cursor!,
    })) as Envelope;

    expect(second.data).toHaveLength(5);
    expect(second.meta.next_cursor).toBeNull();
    expect(second.meta.total).toBe(35);
  });

  it('honours an explicit --limit and clamps it to the documented maximum', async () => {
    const small = (await paged.getTasks({ limit: '5' })) as Envelope;
    expect(small.data).toHaveLength(5);
    expect(small.meta.applied_filters.limit).toBe(5);

    const huge = (await paged.getTasks({ limit: 5000 })) as Envelope;
    expect(huge.meta.applied_filters.limit).toBe(100);
  });

  it('--all assembles every page through the real fetchAllPages', async () => {
    const assembled = await fetchAllPages<Dict>(
      (cursor) =>
        paged.getTasks({
          ...(cursor !== undefined ? { cursor } : {}),
        }) as Promise<ListEnvelope<Dict>>,
      (row) => ((row.area as Dict | null)?.slug as string) ?? null,
    );

    expect(assembled.data).toHaveLength(35);
    expect(assembled.meta?.count).toBe(35);
    expect(assembled.meta?.next_cursor).toBeNull();
    expect(assembled.meta?.total).toBe(35);
  });

  it('refuses a cursor it never issued instead of silently restarting', async () => {
    // Silently returning page 1 would make `--all` loop over the same rows for ever.
    await expectApiError(() => paged.getTasks({ cursor: 'not-a-cursor' }), 'VALIDATION_ERROR');
  });

  it('pages every other list the same way', async () => {
    const docs = (await paged.getDocuments({ limit: '1' })) as Envelope;
    expect(docs.meta.applied_filters.limit).toBe(1);

    const intents = (await paged.listIntents({ limit: 1 })) as Envelope;
    expect(intents.meta.applied_filters.limit).toBe(1);
  });
});

// ── 6. What local mode cannot honour ────────────────────────────────────────

describe('a filter local mode cannot honour says so', () => {
  it('--orbit is refused rather than ignored', async () => {
    // Orbits are cloud-only (docs/files-format.md, "Not in files mode"). Answering an unfiltered list would tell the caller
    // the filter matched everything, which is not the same as "there are no orbits here".
    const error = await expectApiError(
      () => adapter.getTasks({ orbit: 'growth-q3' }),
      'NOT_SUPPORTED_IN_LOCAL_MODE',
    );
    expect(error.message).toContain('--orbit');
    // Orbits are out of files mode by design: the refusal points at the intent instead.
    expect(error.message).toContain('not available in files mode');
    expect(error.message).toContain('orbitmap intent create');
    expect(error.message).not.toContain('yet');
  });

  it('every orbit command gets the same intent hint', async () => {
    const error = await expectApiError(() => adapter.listOrbits(), 'NOT_SUPPORTED_IN_LOCAL_MODE');
    expect(error.message).toContain('intent create');
  });
});
