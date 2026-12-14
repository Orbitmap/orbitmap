import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { OrbitMapAPIError } from '../src/errors.js';

let dir: string;
let workspacePath: string;
let store: LocalStore;
let adapter: LocalAdapter;

const AREA_SLUG = 'my-app';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-adapter-'));
  workspacePath = join(dir, 'workspace');
  store = new LocalStore(workspacePath);
  await store.scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'My App', slug: AREA_SLUG },
  });
  adapter = new LocalAdapter({ workspacePath, area: AREA_SLUG });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ── Helpers ─────────────────────────────────────────────────────────────────

interface Envelope<T> {
  data: T;
  meta?: Record<string, unknown>;
}

type Dict = Record<string, unknown>;

async function createTask(
  title: string,
  extra: Record<string, unknown> = {},
): Promise<Dict> {
  const response = (await adapter.createTask({ title, ...extra })) as Envelope<Dict>;
  return response.data;
}

async function taskBody(displayNumber: string): Promise<string> {
  const path = store.entityPath('task', displayNumber, AREA_SLUG);
  const raw = await readFile(path, 'utf8');
  return raw.slice(raw.indexOf('\n---\n', 4) + 5);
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
  expect(caught).toBeInstanceOf(OrbitMapAPIError);
  expect((caught as OrbitMapAPIError).code).toBe(code);
  return caught as OrbitMapAPIError;
}

// ── Context / areas / members / overview ────────────────────────────────────

describe('context, areas, members, overview', () => {
  it('creates an area and scaffolds its directory', async () => {
    const response = (await adapter.createArea({
      name: 'Mobile App',
      description: 'iOS + Android',
    })) as Envelope<Dict>;

    expect(response.data.slug).toBe('mobile-app');
    expect(response.data.created_by_type).toBe('agent');
    expect(response.data.workspace_id).toBe((await store.readWorkspace()).workspace_id);

    const area = await store.findAreaBySlug('mobile-app');
    expect(area?.name).toBe('Mobile App');

    const areas = (await adapter.getAreas()) as Envelope<Dict[]>;
    expect(areas.meta).toEqual({ count: 2 });

    await expectApiError(
      () => adapter.createArea({ name: 'Mobile App' }),
      'VALIDATION_ERROR',
    );
  });

  it('returns exactly the implicit member pair', async () => {
    const area = await store.readArea(AREA_SLUG);
    const response = (await adapter.getAreaMembers(area.area_id)) as Envelope<{
      agents: Dict[];
      users: Dict[];
    }>;

    expect(response.meta).toEqual({ agents_count: 1, users_count: 1 });
    expect(response.data.agents).toHaveLength(1);
    expect(response.data.agents[0]!.slug).toBe('local-agent');
    expect(response.data.users).toHaveLength(1);
    expect(response.data.users[0]!.name).toBe('me');
  });

  it('counts tasks by status in the overview', async () => {
    const first = await createTask('Alpha');
    await createTask('Beta');
    await adapter.updateTaskStatus(first.display_number as string, 'in_progress');

    const area = await store.readArea(AREA_SLUG);
    const response = (await adapter.getAreaOverview(area.area_id)) as Envelope<Dict>;

    expect(Object.keys(response.data.area as Dict).sort()).toEqual(
      // `updated_at` joined the overview's area block in API 10.1.0.
      ['default_branch', 'description', 'git_url', 'id', 'name', 'updated_at'].sort(),
    );
    expect(response.data.task_stats).toEqual({
      backlog: 0,
      todo: 1,
      in_progress: 1,
      in_review: 0,
      review_changes: 0,
      done: 0,
      blocked: 0,
      cancelled: 0,
      total: 2,
    });
  });

  it('counts cancelled tasks in the overview task_stats', async () => {
    const first = await createTask('Dropped');
    await createTask('Kept');
    await adapter.updateTaskStatus(first.display_number as string, 'cancelled');

    const area = await store.readArea(AREA_SLUG);
    const response = (await adapter.getAreaOverview(area.area_id)) as Envelope<Dict>;
    expect(response.data.task_stats).toMatchObject({ cancelled: 1, todo: 1, total: 2 });
  });

  it('falls back to the workspace default_area when several areas exist', async () => {
    await adapter.createArea({ name: 'Mobile App' });
    const unscoped = new LocalAdapter({ workspacePath });
    expect(await unscoped.getDefaultArea()).toBe(AREA_SLUG);
  });

  it('reports missing area context when several areas exist and none is pinned', async () => {
    await adapter.createArea({ name: 'Mobile App' });
    // A workspace from before `default_area` existed: nothing pins an area.
    const workspace = await store.readWorkspace();
    delete workspace.default_area;
    await store.writeWorkspace(workspace);

    const ambiguous = new LocalAdapter({ workspacePath });
    // Genuinely area-scoped operations still refuse; `getTasks` deliberately does not — with
    // no area it lists the whole workspace.
    await expectApiError(() => ambiguous.getWorkPrompt(), 'AREA_CONTEXT_REQUIRED');
  });
});

// ── Task lifecycle ──────────────────────────────────────────────────────────

describe('task lifecycle', () => {
  it('creates a task in the contract-shaped create envelope', async () => {
    const data = await createTask('Refactor auth middleware', {
      description: 'Free-form description.',
      priority: 'high',
      agent_instructions: 'Use the existing harness.',
    });

    expect(Object.keys(data).sort()).toEqual(
      [
        'agent_id',
        'area_id',
        'created',
        'display_number',
        'intent_id',
        'priority',
        'source_issue_linked',
        'source_issue_number',
        'status',
        'task_id',
        'task_number',
        'title',
      ].sort(),
    );
    expect(data.display_number).toMatch(/^TS-[a-hj-km-np-z2-9]{6}$/);
    expect(data.task_number).toBe((data.display_number as string).slice(3));
    expect(data.status).toBe('todo');
    expect(data.priority).toBe('high');
    expect(data.created).toBe(true);
    expect(data.agent_id).toBe('local-agent');
  });

  it('rejects unknown enum values and dangling references', async () => {
    await expectApiError(
      () => adapter.createTask({ title: 'Bad', status: 'nope' }),
      'VALIDATION_ERROR',
    );
    await expectApiError(
      () => adapter.createTask({ title: 'Bad', intent_id: 'IN-zzzzzz' }),
      'VALIDATION_ERROR',
    );
    await expectApiError(
      () => adapter.createTask({ title: 'Bad', mission_id: 'MS-zzzzzz' }),
      'VALIDATION_ERROR',
    );
  });

  // `create --mission`: the server resolves `mission_id` as a uuid, the `MS-…` display number
  // or the bare code, so the local adapter must accept the same three forms; a prefix-only
  // rewrite would mangle the uuid and the bare code.
  it('creates a task pinned to a mission by display number, bare code and uuid', async () => {
    const mission = (
      (await adapter.createMission({ name: 'Focus' })) as Envelope<Dict>
    ).data;

    const refs = [
      mission.display_number as string,
      (mission.display_number as string).replace(/^MS-/, ''),
      mission.id as string,
    ];

    for (const ref of refs) {
      const created = await createTask(`Pinned via ${ref}`, { mission_id: ref });
      const detail = (await adapter.getTask(
        created.display_number as string,
      )) as Envelope<Dict>;
      const task = detail.data.task as Dict;
      expect(task.mission_id, `mission_id via ${ref}`).toBe(mission.display_number);
      expect(task.intent_id, `intent_id via ${ref}`).toBeNull();
    }
  });

  it('rejects intent_id together with mission_id, like the provider', async () => {
    const mission = (
      (await adapter.createMission({ name: 'Exclusive' })) as Envelope<Dict>
    ).data;
    const intent = (
      (await adapter.createIntent({ name: 'Exclusive intent' })) as Envelope<Dict>
    ).data;

    const error = await expectApiError(
      () =>
        adapter.createTask({
          title: 'Doubly claimed',
          intent_id: intent.display_number as string,
          mission_id: mission.display_number as string,
        }),
      'VALIDATION_ERROR',
    );
    expect(error.status).toBe(422);
  });

  it('auto-picks the first todo task in sort order and sets it in_progress', async () => {
    const first = await createTask('First');
    const second = await createTask('Second');
    const third = await createTask('Third');

    // A task assigned to another agent must be skipped by the auto-pick.
    const other = await store.readEntity('task', third.display_number as string, { area: AREA_SLUG });
    other.frontmatter.assigned_agent = 'someone-else';
    other.frontmatter.sort_order = 0;
    await store.writeEntity(other);

    const started = (await adapter.startTask()) as Envelope<Dict>;
    expect((started.data.task as Dict).display_number).toBe(first.display_number);
    expect((started.data.task as Dict).status).toBe('in_progress');
    expect(started.data.area_instructions).toBeNull();

    const next = (await adapter.startTask()) as Envelope<Dict>;
    expect((next.data.task as Dict).display_number).toBe(second.display_number);

    await adapter.updateTaskStatus(second.display_number as string, 'done');
    await adapter.updateTaskStatus(first.display_number as string, 'done');

    const empty = (await adapter.startTask()) as Envelope<Dict | null>;
    expect(empty.data).toBeNull();
    expect(empty.meta?.message).toEqual(expect.stringContaining('No todo tasks'));
  });

  it('auto-pick skips a task the user took for themselves', async () => {
    const mine = await createTask('Taken by the human');
    const free = await createTask('Free for the agent');

    await adapter.assignItem('task', mine.display_number as string, { user_id: 1 });

    const started = (await adapter.startTask()) as Envelope<Dict>;
    expect((started.data.task as Dict).display_number).toBe(free.display_number);

    // …but a task assigned to the local agent is still auto-picked.
    const agentTask = await createTask('Agent task');
    await adapter.assignTask(agentTask.display_number as string, {
      agent_id: 'local-agent',
    });
    const next = (await adapter.startTask()) as Envelope<Dict>;
    expect((next.data.task as Dict).display_number).toBe(agentTask.display_number);
  });

  it('starts a specific task by number', async () => {
    await createTask('First');
    const second = await createTask('Second');

    const started = (await adapter.startTask(second.display_number as string)) as Envelope<Dict>;
    expect((started.data.task as Dict).id).toBe(second.task_id);
    expect((started.data.task as Dict).status).toBe('in_progress');
  });

  it('appends work-log entries without reflowing existing ones', async () => {
    const created = await createTask('Logged task', { description: 'Desc.' });
    const number = created.display_number as string;

    const logged = (await adapter.logWork(
      number,
      'code_change',
      'Implemented the parser.',
    )) as Envelope<Dict>;
    expect(logged.data).toMatchObject({
      task_id: created.task_id,
      type: 'code_change',
      logged: true,
    });
    expect(logged.data.log_id).toEqual(expect.any(String));

    const afterFirst = await taskBody(number);
    expect(afterFirst).toContain('## Work Log');
    expect(afterFirst).toContain('· code_change · agent:local-agent');

    await adapter.logWork(number, 'decision', 'Chose webhooks over polling.');
    const afterSecond = await taskBody(number);

    // Byte-stable append: everything written before is still there, verbatim.
    expect(afterSecond.startsWith(afterFirst.replace(/\s+$/, ''))).toBe(true);

    const detail = (await adapter.getTask(number)) as Envelope<Dict>;
    const logs = detail.data.logs as Dict[];
    expect(logs).toHaveLength(2);
    expect(Object.keys(logs[0]!).sort()).toEqual(
      ['author', 'content', 'created_at', 'id', 'metadata', 'type'].sort(),
    );
    expect(logs[0]).toMatchObject({
      type: 'code_change',
      content: 'Implemented the parser.',
      author: 'agent:local-agent',
    });
    expect(logs[1]).toMatchObject({
      type: 'decision',
      content: 'Chose webhooks over polling.',
    });
    expect((detail.data.task as Dict).description).toBe('Desc.');

    await expectApiError(
      () => adapter.logWork(number, 'not-a-type', 'x'),
      'VALIDATION_ERROR',
    );

    // Vibe types are not task-log types. The cloud API rejects them, so local
    // mode must reject them too — accepting the union of both enums would make the same
    // command succeed locally and 422 in the cloud.
    for (const vibeOnly of ['discovery', 'exploration', 'fix']) {
      await expectApiError(
        () => adapter.logWork(number, vibeOnly, 'x'),
        'VALIDATION_ERROR',
      );
    }
  });

  it('updates status and delivery status', async () => {
    const created = await createTask('Delivered task');
    const number = created.display_number as string;

    const response = (await adapter.updateTaskStatus(
      number,
      'in_review',
      'on_branch',
    )) as Envelope<Dict>;

    expect(Object.keys(response.data).sort()).toEqual(
      ['delivery_status', 'status', 'task_id', 'updated'].sort(),
    );
    expect(response.data).toEqual({
      task_id: created.task_id,
      status: 'in_review',
      delivery_status: 'on_branch',
      updated: true,
    });

    await expectApiError(
      () => adapter.updateTaskStatus(number, 'in_review', 'nowhere'),
      'VALIDATION_ERROR',
    );
  });

  it('moves a task to cancelled and clears its delivery status', async () => {
    const created = await createTask('Shipped then dropped');
    const number = created.display_number as string;
    await adapter.updateTaskStatus(number, 'in_review', 'on_branch');

    const cancelled = (await adapter.updateTaskStatus(number, 'cancelled')) as Envelope<Dict>;
    expect(cancelled.data.status).toBe('cancelled');
    expect(cancelled.data.delivery_status).toBeNull();

    // Cancelled reopens.
    const reopened = (await adapter.updateTaskStatus(number, 'todo')) as Envelope<Dict>;
    expect(reopened.data.status).toBe('todo');
  });

  // Splitting does not nest: the pieces are ordinary task files
  // the parent depends on, so the parent's `subtasks` array stays empty and the
  // dependency edge is what carries the relationship.
  it('splits a task into ordinary tasks the parent depends on', async () => {
    const parent = await createTask('Parent');
    const parentNumber = parent.display_number as string;

    const response = (await adapter.createSubtasks(parentNumber, [
      { title: 'Piece one' },
      { title: 'Piece two', priority: 'low' },
    ])) as Envelope<Dict>;

    const created = response.data.created_subtasks as Dict[];
    expect(response.data.parent_task_id).toBe(parent.task_id);
    expect(created).toHaveLength(2);
    expect(created[0]).toMatchObject({ title: 'Piece one', status: 'todo' });

    const detail = (await adapter.getTask(parentNumber)) as Envelope<Dict>;
    expect(detail.data.subtasks).toEqual([]);

    const dependsOn = (detail.data.dependencies as Dict).depends_on as Dict[];
    expect(dependsOn.map((entry) => entry.task_number)).toEqual(
      created.map((piece) => piece.task_number),
    );
  });

  // The rule about a parent with unfinished subtasks still holds for a task that has
  // children (pinned in local-rules.test.ts, which drives it directly). What a split
  // produces does not trip it, because a split produces dependencies, not children —
  // so the parent closes with no --force at all.
  it('closes a parent that was split, without --force', async () => {
    const parent = await createTask('Split parent');
    const parentNumber = parent.display_number as string;
    await adapter.createSubtasks(parentNumber, [{ title: 'Still open' }]);

    const closed = (await adapter.updateTaskStatus(
      parentNumber,
      'done',
    )) as Envelope<Dict>;
    expect(closed.data.status).toBe('done');

    const detail = (await adapter.getTask(parentNumber)) as Envelope<Dict>;
    expect((detail.data.task as Dict).status).toBe('done');
  });

  it('edits task content while preserving the work log', async () => {
    const created = await createTask('Old title', { description: 'Old description.' });
    const number = created.display_number as string;
    await adapter.logWork(number, 'note', 'Keep this entry through the edit.');

    const response = (await adapter.editTaskContent(number, {
      title: 'New title',
      description: 'New description.',
      agent_instructions: 'Follow the harness.',
    })) as Envelope<Dict>;

    // Flat, exactly like the provider's `task-edit-content` golden (API 10.14.0): the six
    // editable fields plus `updated`, with no `updated_fields` list and no nested `task`.
    expect(response.data).toMatchObject({
      title: 'New title',
      description: 'New description.',
      agent_instructions: 'Follow the harness.',
      updated: true,
    });

    const detail = (await adapter.getTask(number)) as Envelope<Dict>;
    expect(detail.data.logs).toHaveLength(1);
    expect((detail.data.logs as Dict[])[0]!.content).toBe('Keep this entry through the edit.');
  });

  it('assigns tasks to the implicit agent and user only', async () => {
    const created = await createTask('Assignable');
    const number = created.display_number as string;

    const toUser = (await adapter.assignItem('task', number, {
      user_id: 1,
    })) as Envelope<Dict>;
    expect(toUser.data).toMatchObject({ assigned: true, user_name: 'me' });

    const toAgent = (await adapter.assignTask(number, {
      agent_id: 'local-agent',
    })) as Envelope<Dict>;
    expect(toAgent.data).toMatchObject({ assigned: true, agent_id: 'local-agent' });

    await expectApiError(
      () => adapter.assignTask(number, { agent_id: 'someone-else' }),
      'VALIDATION_ERROR',
    );
    await expectApiError(
      () => adapter.assignTask(number, { user_id: 42 }),
      'VALIDATION_ERROR',
    );
  });

  it('adds and removes dependencies and rejects cycles', async () => {
    const a = await createTask('A');
    const b = await createTask('B');

    const added = (await adapter.addTaskDependency(a.display_number as string, {
      target_task_id: b.display_number as string,
      note: 'B first',
    })) as Envelope<Dict>;

    expect(Object.keys(added.data).sort()).toEqual(
      ['created', 'note', 'target_task_id', 'task_id', 'type'].sort(),
    );
    expect(added.data).toMatchObject({
      task_id: a.task_id,
      target_task_id: b.task_id,
      type: 'depends_on',
      note: 'B first',
      created: true,
    });

    const detail = (await adapter.getTask(a.display_number as string)) as Envelope<Dict>;
    const dependencies = detail.data.dependencies as Record<string, Dict[]>;
    expect(dependencies.depends_on!).toHaveLength(1);
    expect(dependencies.depends_on![0]!.display_number).toBe(b.display_number);

    const blocked = (await adapter.getTask(
      b.display_number as string,
    )) as Envelope<Dict>;
    expect((blocked.data.dependencies as Record<string, Dict[]>).blocks!).toHaveLength(1);

    await expectApiError(
      () =>
        adapter.addTaskDependency(b.display_number as string, {
          target_task_id: a.display_number as string,
        }),
      'VALIDATION_ERROR',
    );

    const removed = (await adapter.removeTaskDependency(
      a.display_number as string,
      b.display_number as string,
    )) as Envelope<Dict>;
    expect(removed.data).toMatchObject({ removed: true, type: 'depends_on' });

    const after = (await adapter.getTask(a.display_number as string)) as Envelope<Dict>;
    expect((after.data.dependencies as Record<string, Dict[]>).depends_on!).toEqual([]);
  });

  // The row and envelope shape is the tasks-list golden's job (contract/commands.test.ts).
  it('filters tasks by status and priority', async () => {
    const first = await createTask('Alpha Task', { priority: 'high' });
    await createTask('Beta Task');
    await adapter.updateTaskStatus(first.display_number as string, 'in_progress');

    const inProgress = (await adapter.getTasks({
      status: 'in_progress',
    })) as Envelope<Dict[]>;
    expect(inProgress.meta?.count).toBe(1);
    expect(inProgress.data[0]!.title).toBe('Alpha Task');

    const both = (await adapter.getTasks({
      status: 'todo,in_progress',
    })) as Envelope<Dict[]>;
    expect(both.meta?.count).toBe(2);

    const highOnly = (await adapter.getTasks({ priority: 'high' })) as Envelope<Dict[]>;
    expect(highOnly.meta?.count).toBe(1);

    const done = (await adapter.getTasks({ status: 'done' })) as Envelope<Dict[]>;
    expect(done.data).toEqual([]);
  });

  it('surfaces only mission-linked, intent-less tasks as context workitems', async () => {
    // Context is matching material since 10.0.0, not a work queue: a plain task never
    // appears — task truth lives on the list endpoints.
    const plain = await createTask('Plain Task');
    let response = (await adapter.getContext()) as Envelope<Dict>;
    expect(response.data.workitems).toEqual([]);
    expect(response.data).not.toHaveProperty('tasks');

    // A task hanging directly off a mission IS a workitem…
    const mission = (
      (await adapter.createMission({ name: 'Focus' })) as Envelope<Dict>
    ).data;
    await adapter.linkMissionItem(mission.display_number as string, {
      item_type: 'task',
      item_id: plain.task_id as string,
    });

    response = (await adapter.getContext()) as Envelope<Dict>;
    const workitems = response.data.workitems as Dict[];
    expect(workitems).toHaveLength(1);
    expect(Object.keys(workitems[0]!).sort()).toEqual(
      ['area', 'mission', 'number', 'status', 'title'].sort(),
    );
    expect(workitems[0]).toMatchObject({
      number: plain.display_number,
      title: 'Plain Task',
      status: 'todo',
      area: AREA_SLUG,
      mission: mission.display_number,
    });

    // …until an intent claims it: intent-linked work is reached through its intent.
    const intent = (
      (await adapter.createIntent({ name: 'Claiming intent' })) as Envelope<Dict>
    ).data;
    await adapter.linkIntentItem(intent.display_number as string, {
      item_type: 'task',
      item_id: plain.task_id as string,
    });

    response = (await adapter.getContext()) as Envelope<Dict>;
    expect(response.data.workitems).toEqual([]);
  });
});

// ── Prefixed task references ────────────────────────────────────────────────

/**
 * Every task command resolves a task reference in all three forms the CLI accepts (display
 * number, bare code, uuid), as the cloud adapter does.
 */
describe('prefixed task references — the local side of the same contract', () => {
  /** Display number, bare code and uuid, all naming the same task. */
  function refs(task: Dict): string[] {
    const display = task.display_number as string;
    return [display, display.slice(3), task.task_id as string];
  }

  it('status, log, edit-content and show accept every reference form', async () => {
    const created = await createTask('Every reference form');
    const uuid = created.task_id as string;
    expect(refs(created)).toEqual([
      created.display_number,
      (created.display_number as string).slice(3),
      uuid,
    ]);

    // Distinct wording per reference: the work-log content guard refuses near-duplicates.
    const entryTexts = [
      'Resolved through the display number.',
      'Reached via the bare code instead.',
      'Finally addressed by uuid lookup.',
    ];
    for (const [index, ref] of refs(created).entries()) {
      const status = (await adapter.updateTaskStatus(ref, 'in_progress')) as Envelope<Dict>;
      expect(status.data.task_id, ref).toBe(uuid);

      const logged = (await adapter.logWork(ref, 'note', entryTexts[index]!)) as Envelope<Dict>;
      expect(logged.data.task_id, ref).toBe(uuid);

      const edited = (await adapter.editTaskContent(ref, {
        title: `Title via ${ref}`,
      })) as Envelope<Dict>;
      expect(edited.data.task_id, ref).toBe(uuid);

      const detail = (await adapter.getTask(ref)) as Envelope<Dict>;
      expect((detail.data.task as Dict).id, ref).toBe(uuid);
    }
  });

  it('start, assign and subtask accept every reference form', async () => {
    const created = await createTask('Startable by any name');
    const uuid = created.task_id as string;

    for (const ref of refs(created)) {
      const started = (await adapter.startTask(ref)) as Envelope<Dict>;
      expect((started.data.task as Dict).id, ref).toBe(uuid);

      const assigned = (await adapter.assignTask(ref, {
        agent_id: 'local-agent',
      })) as Envelope<Dict>;
      expect(assigned.data.task_id, ref).toBe(uuid);

      const viaItem = (await adapter.assignItem('task', ref, {
        user_id: 1,
      })) as Envelope<Dict>;
      expect(viaItem.data.task_id, ref).toBe(uuid);

      const subtasks = (await adapter.createSubtasks(ref, [
        { title: `Sub via ${ref}` },
      ])) as Envelope<Dict>;
      expect(subtasks.data.parent_task_id, ref).toBe(uuid);
    }
  });

  it('dep add and dep remove resolve BOTH ends in every reference form', async () => {
    const a = await createTask('Dependency source');
    const b = await createTask('Dependency target');
    const [aDisplay, aCode, aUuid] = refs(a) as [string, string, string];
    const [bDisplay, bCode, bUuid] = refs(b) as [string, string, string];

    for (const [from, to] of [
      [aDisplay, bDisplay],
      [aCode, bCode],
      [aUuid, bUuid],
      // Mixed forms too: the target travels separately from the source.
      [aDisplay, bUuid],
      [aUuid, bDisplay],
    ] as Array<[string, string]>) {
      const added = (await adapter.addTaskDependency(from, {
        target_task_id: to,
      })) as Envelope<Dict>;
      expect(added.data, `${from} → ${to}`).toMatchObject({
        task_id: aUuid,
        target_task_id: bUuid,
        created: true,
      });

      const removed = (await adapter.removeTaskDependency(from, to)) as Envelope<Dict>;
      expect(removed.data, `${from} → ${to}`).toMatchObject({
        task_id: aUuid,
        target_task_id: bUuid,
        removed: true,
      });
    }
  });

  it('an unknown reference is a NOT_FOUND in every form, never a silent miss', async () => {
    await createTask('The only real task');

    for (const ref of ['TS-999999', '999999', '019cc8a1-621b-71fa-ad96-75eb06a7aa9a']) {
      await expectApiError(() => adapter.getTask(ref), 'NOT_FOUND');
      await expectApiError(() => adapter.updateTaskStatus(ref, 'done'), 'NOT_FOUND');
      await expectApiError(() => adapter.logWork(ref, 'note', 'x'), 'NOT_FOUND');
      await expectApiError(() => adapter.startTask(ref), 'NOT_FOUND');
    }
  });
});

// ── Unsupported surfaces ────────────────────────────────────────────────────

describe('unsupported in local mode', () => {
  it('rejects orbit and document-sharing surfaces with a clear error', async () => {
    const orbit = await expectApiError(
      () => adapter.listOrbits(),
      'NOT_SUPPORTED_IN_LOCAL_MODE',
    );
    expect(orbit.status).toBe(400);
    expect(orbit.message).toContain('files mode');

    await expectApiError(
      () => adapter.shareDocument('doc', 'area'),
      'NOT_SUPPORTED_IN_LOCAL_MODE',
    );
    await expectApiError(
      () => adapter.requestUploadUrl({ title: 't', type: 'spec' }),
      'NOT_SUPPORTED_IN_LOCAL_MODE',
    );
  });
});

// ── Prompts ─────────────────────────────────────────────────────────────────

describe('prompts', () => {
  it('builds the work prompt locally', async () => {
    const empty = (await adapter.getWorkPrompt()) as Envelope<{
      content: string;
      has_task: boolean;
    }>;
    expect(empty.data.has_task).toBe(false);
    expect(empty.data.content).toContain('No pending tasks');

    await createTask('Next Task For Prompt', { description: 'Do the thing.' });
    const filled = (await adapter.getWorkPrompt()) as Envelope<{
      content: string;
      has_task: boolean;
    }>;
    expect(filled.data.has_task).toBe(true);
    expect(filled.data.content).toContain('Next Task For Prompt');
    expect(filled.data.content).toContain('Do the thing.');

    const docs = (await adapter.getImportDocsPrompt()) as Envelope<{ content: string }>;
    expect(docs.data.content).toContain('Import documentation');
  });
});

// ── Area resolution ladder ──────────────────────────────────────────────

/**
 * The rungs that need the workspace on disk, i.e. everything below `link.json`:
 * `workspace.yml` `default_area` → global config `area` → single-area auto-select →
 * `AREA_CONTEXT_REQUIRED`. `areaSource: 'config'` marks the slug as the machine-wide
 * default (the only one a workspace may override or ignore); anything else is explicit.
 */
describe('area resolution — default_area and legacy leniency', () => {
  /** A workspace with `areas[0]` as its `default_area`, unless `legacy` is set. */
  async function makeWorkspace(
    name: string,
    areas: string[],
    { legacy = false }: { legacy?: boolean } = {},
  ): Promise<string> {
    const path = join(dir, name);
    const ws = new LocalStore(path);
    await ws.scaffold({
      name,
      area: { name: areas[0] as string, slug: areas[0] as string },
    });
    for (const slug of areas.slice(1)) await ws.scaffoldArea({ name: slug, slug });
    if (legacy) {
      // A workspace written before `default_area` existed.
      const file = await ws.readWorkspace();
      delete file.default_area;
      await ws.writeWorkspace(file);
    }
    return path;
  }

  it('default_area beats a conflicting global config area', async () => {
    const path = await makeWorkspace('projb', ['projb']);
    const local = new LocalAdapter({ workspacePath: path, area: 'my-app', areaSource: 'config' });
    expect(await local.getDefaultArea()).toBe('projb');
  });

  it('--area, ORBITMAP_AREA, link.json and a project config all beat default_area', async () => {
    const path = await makeWorkspace('two', ['projb', 'other']);
    // `project-config` is the rung ADR 0002 added; like the three above it, an area named
    // by a *project's own* file is explicit and must not be swapped for `default_area`.
    for (const source of ['flag', 'env', 'link', 'project-config'] as const) {
      const local = new LocalAdapter({ workspacePath: path, area: 'other', areaSource: source });
      expect(await local.getDefaultArea()).toBe('other');
    }
    // An area passed without provenance (direct adapter use) is explicit too.
    const bare = new LocalAdapter({ workspacePath: path, area: 'other' });
    expect(await bare.getDefaultArea()).toBe('other');
  });

  it('keeps a global config area that does exist in the workspace', async () => {
    const path = await makeWorkspace('legacy-one', ['projb', 'other'], { legacy: true });
    const local = new LocalAdapter({ workspacePath: path, area: 'other', areaSource: 'config' });
    expect(await local.getDefaultArea()).toBe('other');
  });

  it('legacy workspace: a foreign global area falls through to the single area', async () => {
    const path = await makeWorkspace('legacy-single', ['projb'], { legacy: true });
    const local = new LocalAdapter({ workspacePath: path, area: 'my-app', areaSource: 'config' });
    expect(await local.getDefaultArea()).toBe('projb');
    expect(((await local.getContext()) as Envelope<Dict>).data['area']).toMatchObject({
      slug: 'projb',
    });
  });

  it('legacy workspace with several areas: AREA_CONTEXT_REQUIRED listing them', async () => {
    const path = await makeWorkspace('legacy-many', ['projb', 'other'], { legacy: true });
    const local = new LocalAdapter({ workspacePath: path, area: 'my-app', areaSource: 'config' });
    expect(await local.getDefaultArea()).toBeUndefined();
    const error = await expectApiError(() => local.getWorkPrompt(), 'AREA_CONTEXT_REQUIRED');
    // toMatchObject, not toEqual: the CLI enriches AREA_CONTEXT_REQUIRED with
    // `mapped_directories` discovered by walking UP from the real cwd, so an exact match
    // asserts the developer's own machine config. This test owns `available_areas` — the
    // part the adapter actually produces.
    expect(error.details).toMatchObject({ available_areas: ['other', 'projb'] });
    // The message names the areas of *this* workspace instead of asking for a bare --area.
    expect(error.message).toContain('other, projb');
  });

  it('an explicitly named missing area still fails with NOT_FOUND', async () => {
    const path = await makeWorkspace('explicit', ['projb']);
    for (const source of ['flag', 'env', 'link', 'project-config'] as const) {
      const local = new LocalAdapter({
        workspacePath: path,
        area: 'does-not-exist',
        areaSource: source,
      });
      await expectApiError(() => local.getContext(), 'NOT_FOUND');
    }
  });

  it('a missing default_area is never silently substituted either', async () => {
    const path = await makeWorkspace('bad-default', ['projb']);
    const ws = new LocalStore(path);
    const file = await ws.readWorkspace();
    file.default_area = 'gone';
    await ws.writeWorkspace(file);

    const local = new LocalAdapter({ workspacePath: path, area: 'my-app', areaSource: 'config' });
    expect(await local.getDefaultArea()).toBe('gone');
    await expectApiError(() => local.getContext(), 'NOT_FOUND');
  });
});
