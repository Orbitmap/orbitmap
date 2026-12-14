/**
 * How `orbitmap start` picks work (`planWork`) and what it asks before taking someone else's.
 *
 * 1. **The ladder.** A task of the active mission first, then one of an open intent, then
 *    priority order — and it says which rung chose the task.
 * 2. **Only mine or nobody's.** `GET /tasks` returns every assignee's tasks, so the pool is
 *    narrowed back to "mine or nobody's", the same rule `POST /tasks/start` applies
 *    server-side. Without it the CLI would either grab a colleague's task or pick one and then
 *    die on 403. When the only remaining work IS someone else's, the API answers 409
 *    `REASSIGN_CONFIRMATION_REQUIRED`; `confirm_reassign` is the USER's answer travelling
 *    back, never the agent's own, so it is only ever sent after a real yes.
 * 3. **A person as the actor.** A Postgres workspace has no agents: the `/context` agent block
 *    carries `user_id`, and the tasks assigned to that person count as the caller's own. Files
 *    mode is untouched: its agent block has no `user_id`.
 *
 * `planWork` is driven with stub adapters, because the precedence it implements is about the
 * responses, not about where they came from. Offline throughout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { planWork, reassignQuestion, type WorkOutcome, type WorkSelection } from '../src/commands/start.js';
import type { WorkspaceAdapter } from '../src/adapters/types.js';
import { OrbitMapAPIError } from '../src/errors.js';
import { agentShape } from '../src/adapters/local/shapes.js';
import { filesIdentity } from '../src/adapters/local/identity.js';

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the mission → intent → priority ladder', () => {
  // 10.0.0 matching material: missions[] carries every status; the ladder picks
  // the 'active' one itself. intents[] is the unfiltered union.
  const MISSION = { id: 'm-1', display_number: 'MI-aaa', name: 'Ship the CLI', status: 'active' };
  const INTENT = { id: 'i-1', number: 'IN-bbb', name: 'Make listing usable', status: 'build' };

  function adapterWith(
    tasks: Array<Record<string, unknown>>,
    context: Record<string, unknown>,
    meta: Record<string, unknown> = {},
  ): WorkspaceAdapter {
    return {
      getTasks: async () => ({ data: tasks, meta: { count: tasks.length, ...meta } }),
      getContext: async () => ({ data: context }),
    } as unknown as WorkspaceAdapter;
  }

  /** The selection of a `planWork` result, or `undefined` for any other outcome. */
  async function pick(client: WorkspaceAdapter): Promise<WorkSelection | undefined> {
    const outcome = await planWork(client);
    return outcome.kind === 'selected' ? outcome.selection : undefined;
  }

  const priorityTask = {
    task_number: 'aaa',
    display_number: 'TS-aaa',
    title: 'Unplanned chore',
    priority: 'critical',
    intent_id: null,
    mission_id: null,
    blocked_by: [],
  };
  const intentTask = {
    ...priorityTask,
    task_number: 'bbb',
    display_number: 'TS-bbb',
    title: 'Group the listing',
    priority: 'medium',
    intent_id: 'i-1',
  };
  const missionTask = {
    ...priorityTask,
    task_number: 'ccc',
    display_number: 'TS-ccc',
    title: 'Cut the release',
    priority: 'low',
    mission_id: 'm-1',
    area: { slug: 'my-cli', name: 'Alpha CLI' },
  };

  it('prefers a task of the active mission over everything else', async () => {
    // A completed mission and a closed intent come first in the payload and own tasks of
    // their own: the ladder must pick the ACTIVE mission and never a closed intent.
    const closedIntentTask = {
      ...priorityTask,
      task_number: 'ddd',
      display_number: 'TS-ddd',
      title: 'Leftover of a closed intent',
      intent_id: 'i-closed',
    };
    const doneMissionTask = {
      ...priorityTask,
      task_number: 'eee',
      display_number: 'TS-eee',
      title: 'Leftover of a completed mission',
      mission_id: 'm-done',
    };
    const selection = await pick(
      adapterWith([closedIntentTask, doneMissionTask, priorityTask, intentTask, missionTask], {
        missions: [
          { id: 'm-done', display_number: 'MI-old', name: 'Shipped', status: 'completed' },
          MISSION,
        ],
        intents: [{ id: 'i-closed', number: 'IN-done', name: 'Closed one', status: 'done' }, INTENT],
      }),
    );

    expect(selection?.basis).toBe('mission');
    expect(selection?.task).toBe('TS-ccc');
    expect(selection?.area).toBe('my-cli');
    expect(selection?.reason).toContain('active mission MI-aaa "Ship the CLI"');
    expect(selection?.reason).toContain('TS-ccc');
  });

  it('falls back to an open intent when the mission has nothing to start', async () => {
    const closedIntentTask = {
      ...intentTask,
      task_number: 'ddd',
      display_number: 'TS-ddd',
      priority: 'critical',
      intent_id: 'i-closed',
    };
    const selection = await pick(
      adapterWith([closedIntentTask, priorityTask, intentTask], {
        missions: [MISSION],
        intents: [{ id: 'i-closed', number: 'IN-done', name: 'Closed one', status: 'done' }, INTENT],
      }),
    );

    expect(selection?.basis).toBe('intent');
    expect(selection?.task).toBe('TS-bbb');
    expect(selection?.intent).toMatchObject({ number: 'IN-bbb' });
    expect(selection?.reason).toContain('open intent IN-bbb "Make listing usable"');
  });

  it('falls back to priority order last, and says so', async () => {
    const selection = await pick(
      adapterWith([priorityTask], { missions: [], intents: [] }),
    );

    expect(selection?.basis).toBe('priority');
    expect(selection?.task).toBe('TS-aaa');
    expect(selection?.reason).toContain('priority order');
    expect(selection?.reason).toContain('priority: critical');
  });

  it('skips blocked tasks while a startable one exists', async () => {
    const blocked = { ...intentTask, blocked_by: ['TS-zzz'] };
    const selection = await pick(
      adapterWith([blocked, priorityTask], {
        missions: [],
        intents: [INTENT],
      }),
    );

    expect(selection?.task).toBe('TS-aaa');
  });

  it('reports an empty pool as `nothing`, naming where it looked', async () => {
    const outcome = await planWork(
      adapterWith(
        [],
        { areas: [{ slug: 'my-cli' }, { slug: 'my-app' }] },
        { scope: 'workspace', workspace: { slug: 'my-orbit' } },
      ),
    );

    expect(outcome).toEqual({
      kind: 'nothing',
      workspace: 'my-orbit',
      areas: ['my-cli', 'my-app'],
      scope: 'workspace',
      // Nothing existed at all, as opposed to "everything left is someone else's".
      heldByOthers: 0,
    });
  });

  it('hands a failed lookup back instead of swallowing it', async () => {
    const boom = new Error('offline');
    const failing = {
      getTasks: async () => {
        throw boom;
      },
      getContext: async () => ({ data: {} }),
    } as unknown as WorkspaceAdapter;

    expect(await planWork(failing)).toEqual({ kind: 'lookup-failed', error: boom });
  });
});

describe('a work pool narrowed to mine or nobody’s', () => {
  const ME = 'agent-me';
  const COLLEAGUE = 'agent-them';

  function task(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      task_number: 'aaa111',
      display_number: 'TS-aaa111',
      title: 'A task',
      priority: 'high',
      status: 'todo',
      intent_id: null,
      mission_id: null,
      agent_id: null,
      assigned_user_id: null,
      blocked_by: [],
      ...overrides,
    };
  }

  function adapterWith(tasks: Array<Record<string, unknown>>): WorkspaceAdapter {
    return {
      getTasks: async () => ({ data: tasks, meta: { count: tasks.length } }),
      getContext: async () => ({
        data: { agent: { id: ME, name: 'Me' }, missions: [], intents: [] },
      }),
    } as unknown as WorkspaceAdapter;
  }

  async function outcome(tasks: Array<Record<string, unknown>>): Promise<WorkOutcome> {
    return planWork(adapterWith(tasks));
  }

  describe('auto-pick takes only what is mine or nobody’s', () => {
    it('skips a task held by another agent, even when it sorts first', async () => {
      const picked = await outcome([
        task({ display_number: 'TS-theirs', agent_id: COLLEAGUE }),
        task({ display_number: 'TS-free' }),
      ]);

      expect(picked.kind).toBe('selected');
      expect(picked.kind === 'selected' && picked.selection.task).toBe('TS-free');
    });

    it('takes a task already assigned to me', async () => {
      const picked = await outcome([task({ display_number: 'TS-mine', agent_id: ME })]);

      expect(picked.kind === 'selected' && picked.selection.task).toBe('TS-mine');
    });

    it('skips one claimed by a human, which is nobody’s to auto-take either', async () => {
      const picked = await outcome([
        task({ display_number: 'TS-human', assigned_user_id: 'user-1' }),
        task({ display_number: 'TS-free' }),
      ]);

      expect(picked.kind === 'selected' && picked.selection.task).toBe('TS-free');
    });

    it('reports "nothing startable" when everything left belongs to someone else — and counts it', async () => {
      const picked = await outcome([
        task({ display_number: 'TS-a', agent_id: COLLEAGUE }),
        task({ display_number: 'TS-b', agent_id: COLLEAGUE }),
      ]);

      expect(picked.kind).toBe('nothing');
      expect(picked.kind === 'nothing' && picked.heldByOthers).toBe(2);
    });

    it('behaves exactly as before against a payload with no ownership fields', async () => {
      // Local mode and any API older than 9.0.0 send no `agent_id` at all; narrowing on a
      // field that is not there would hide every task.
      const legacy = { ...task(), agent_id: undefined, assigned_user_id: undefined };
      const picked = await outcome([legacy]);

      expect(picked.kind).toBe('selected');
    });
  });

  describe('the candidate pool is the whole workspace, not the first page', () => {
    it('asks for the biggest page and follows next_cursor before choosing', async () => {
      const pages: Record<string, unknown> = {
        '': {
          data: [task({ display_number: 'TS-early', priority: 'low' })],
          meta: { count: 1, next_cursor: 'page-2' },
        },
        'page-2': {
          data: [task({ display_number: 'TS-late', priority: 'critical' })],
          meta: { count: 1, next_cursor: null },
        },
      };
      const getTasks = vi.fn(async (options?: { cursor?: string }) => pages[options?.cursor ?? '']);
      const client = {
        getTasks,
        getContext: async () => ({ data: { agent: { id: ME }, missions: [], intents: [] } }),
      } as unknown as WorkspaceAdapter;

      const picked = await planWork(client);

      expect(getTasks).toHaveBeenCalledTimes(2);
      expect(getTasks.mock.calls[0]![0]).toMatchObject({ status: 'todo', limit: 100 });
      expect(getTasks.mock.calls[1]![0]).toMatchObject({ cursor: 'page-2' });
      // A task that only exists on page 2 is still a candidate — lists are ordered by AREA
      // first, so a single page would hide every task of a late-alphabet area.
      expect(picked.kind === 'selected' && picked.selection.task).toBe('TS-early');
    });
  });

  describe('the 409 becomes a question, not a silent takeover', () => {
    function conflict(details: Record<string, unknown>): OrbitMapAPIError {
      return OrbitMapAPIError.fromResponse({
        error: {
          code: 'REASSIGN_CONFIRMATION_REQUIRED',
          message: 'The next task belongs to another agent.',
          status: 409,
          ...details,
        },
      } as never);
    }

    it('keeps the task, title and owner the server sent (they survive fromResponse)', () => {
      const error = conflict({
        task_id: 'uuid-1',
        task_number: 'TS-zzz999',
        task_title: 'Ship the CLI',
        current_owner: { agent_id: COLLEAGUE, name: 'Grace Agent', slug: 'grace' },
        suggestion: 'Ask the user…',
      });

      expect(error.details?.['task_number']).toBe('TS-zzz999');
      expect(error.details?.['current_owner']).toMatchObject({ name: 'Grace Agent' });

      const question = reassignQuestion(error, undefined);
      expect(question?.taskRef).toBe('TS-zzz999');
      expect(question?.question).toContain('TS-zzz999');
      expect(question?.question).toContain('Ship the CLI');
      expect(question?.question).toContain('Grace Agent');
    });

    it('falls back to "another agent" when the owner has no name', () => {
      const question = reassignQuestion(conflict({ task_number: 'TS-zzz999' }), undefined);

      expect(question?.question).toContain('another agent');
    });

    it('asks about an explicitly named task refused with TASK_NOT_OWNED', () => {
      const error = new OrbitMapAPIError('Assigned to another agent.', 'TASK_NOT_OWNED', 403);

      expect(reassignQuestion(error, 'TS-abc123')).toEqual({
        taskRef: 'TS-abc123',
        question: 'TS-abc123 is held by someone else.',
      });
      // …but there is nothing to ask about when no task was named.
      expect(reassignQuestion(error, undefined)).toBeUndefined();
    });

    it('says nothing about any other error — they are rethrown untouched', () => {
      expect(
        reassignQuestion(new OrbitMapAPIError('Nope.', 'ACCESS_DENIED', 403), 'TS-a'),
      ).toBeUndefined();
      expect(reassignQuestion(new Error('offline'), 'TS-a')).toBeUndefined();
      expect(reassignQuestion(undefined, 'TS-a')).toBeUndefined();
    });
  });
});

describe('a person as the actor', () => {
  const task = (display_number: string, overrides: Record<string, unknown> = {}) => ({
    task_number: display_number.slice(3),
    display_number,
    title: display_number,
    priority: 'medium',
    status: 'todo',
    intent_id: null,
    mission_id: null,
    agent_id: null,
    assigned_user_id: null,
    blocked_by: [],
    ...overrides,
  });

  const adapterFor = (agent: Record<string, unknown>, tasks: unknown[]): WorkspaceAdapter =>
    ({
      getTasks: async () => ({ data: tasks, meta: { count: tasks.length } }),
      getContext: async () => ({ data: { agent, missions: [], intents: [] } }),
    }) as unknown as WorkspaceAdapter;

  const ME = { id: '2', name: 'Boris', slug: 'boris', user_id: 2 };

  describe('planWork with a person as the actor', () => {
    it('takes a task assigned to me, even when a colleague’s sorts first', async () => {
      const picked = await planWork(
        adapterFor(ME, [task('TS-theirs', { assigned_user_id: 1 }), task('TS-mine', { assigned_user_id: 2 })]),
      );
      expect(picked.kind === 'selected' && picked.selection.task).toBe('TS-mine');
    });

    it('still takes an unassigned task, and never a colleague’s', async () => {
      const free = await planWork(adapterFor(ME, [task('TS-theirs', { assigned_user_id: 1 }), task('TS-free')]));
      expect(free.kind === 'selected' && free.selection.task).toBe('TS-free');

      const none = await planWork(adapterFor(ME, [task('TS-theirs', { assigned_user_id: 1 })]));
      expect(none.kind).toBe('nothing');
      expect(none.kind === 'nothing' && none.heldByOthers).toBe(1);
    });
  });

  describe('the /context agent block', () => {
    it('has no user_id in files mode (the implicit agent)', () => {
      expect(agentShape(filesIdentity())).toEqual({ id: 'local-agent', name: 'Local Agent', slug: 'local-agent' });
    });
  });
});
