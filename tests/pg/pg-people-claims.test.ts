/**
 * People, not agents, on a Postgres workspace: the acting person in /context, people as the only
 * members and assignees, and claim protection that matches the cloud (ADR 0005): the operations the cloud
 * guards for a task held by someone else (start by id, status, content edit, split, assign) answer 403 TASK_NOT_OWNED for a task someone else holds; `confirm_reassign` takes it over
 * only for start and for an assign to the caller; the work log is NOT gated; auto-pick answers the
 * 409 REASSIGN_CONFIRMATION_REQUIRED when only colleagues' work is left. Also: ambiguous person refs,
 * and the database clock in the rules.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LocalAdapter } from '../../src/adapters/local/adapter.js';
import type { PgStore } from '../../src/adapters/postgres/pg-store.js';
import { taskCloseCheckFor } from '../../src/rules/index.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

type Who = { adapter: LocalAdapter; store: PgStore };

async function failure(call: Promise<unknown>): Promise<Record<string, any>> {
  return call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (err: unknown) => err as Record<string, any>,
  );
}

describe.skipIf(!pgAvailable)('PgStore: people and claim protection (the cloud’s rules)', () => {
  let ws: TeamWorkspace;
  let anna: Who;
  let boris: Who;
  let cleo: Who;

  // A new task is unassigned (as in a cloud team account); these tests need a holder, so the creator takes it.
  const create = async (who: Who, title: string): Promise<string> => {
    const TS = ((await who.adapter.createTask({ title })) as any).data.display_number as string;
    await who.adapter.assignTask(TS, { user_id: ws.people[[anna, boris, cleo].indexOf(who)]!.number });
    return TS;
  };
  const task = async (who: Who, ref: string) => ((await who.adapter.getTask(ref)) as any).data;

  beforeAll(async () => {
    ws = await createTeamWorkspace(['Anna', 'Boris', 'Cleo']);
    await ws.adapter(0).adapter.createArea({ name: 'Web' });
    anna = ws.adapter(0);
    boris = ws.adapter(1);
    cleo = ws.adapter(2);
    for (const who of [anna, boris, cleo]) await who.store.open();
  });
  afterAll(async () => {
    await ws?.drop();
  });

  const refused = (err: Record<string, any>) => {
    expect(err['code']).toBe('TASK_NOT_OWNED');
    expect(err['status']).toBe(403);
    expect(err['details']).toMatchObject({
      current_owner: { name: 'Anna', user_id: ws.people[0]!.number },
      supported_path: 'PATCH /tasks/{id}/assign with confirm_reassign=true',
    });
  };

  it('shows the acting person in /context and lists only people as members', async () => {
    const context = (await boris.adapter.getContext()) as any;
    expect(context.data.agent).toEqual({
      id: String(ws.people[1]!.number),
      name: 'Boris',
      slug: ws.people[1]!.role.name,
      user_id: ws.people[1]!.number,
    });
    const members = (await anna.adapter.getAreaMembers('web')) as any;
    expect(members.data.agents).toEqual([]);
    expect(members.data.users.map((u: any) => u.name)).toEqual(['Anna', 'Boris', 'Cleo']);
  });

  it('refuses agents everywhere they could be named', async () => {
    const created = await failure(anna.adapter.createTask({ title: 'For an agent', agent_id: 'some-agent' }));
    expect(created['code']).toBe('NOT_SUPPORTED_IN_LOCAL_MODE');
    const TS = await create(anna, 'Assign me');
    const toAgent = await failure(anna.adapter.assignTask(TS, { agent_id: 'some-agent' }));
    expect(toAgent['message']).toContain('no agents');
    await failure(anna.adapter.assignTask(TS, { user_id: 4242 }));
    await anna.adapter.assignTask(TS, { user_id: ws.people[1]!.number });
    const shown = await task(anna, TS);
    expect(shown.task.assigned_user_id).toBe(ws.people[1]!.number);
    expect(shown.task.agent_id ?? null).toBeNull();
  });

  it('start by id: 403 for a colleague’s task, the holder and a free task are fine', async () => {
    const TS = await create(anna, 'Anna holds this');
    refused(await failure(boris.adapter.startTask(TS)));
    expect((await task(anna, TS)).task.status).toBe('todo');
    expect(((await anna.adapter.startTask(TS)) as any).data.task.status).toBe('in_progress');
  });

  it('status update, content edit and split are refused for a colleague’s task', async () => {
    const TS = await create(anna, 'Guarded');
    refused(await failure(boris.adapter.updateTaskStatus(TS, 'in_progress')));
    refused(await failure(boris.adapter.editTaskContent(TS, { title: 'Hijacked' } as never)));
    refused(await failure(boris.adapter.createSubtasks(TS, [{ title: 'Piece' }])));
    const after = await task(anna, TS);
    expect(after.task).toMatchObject({ status: 'todo', title: 'Guarded' });
    // the holder may do all three
    await anna.adapter.updateTaskStatus(TS, 'in_progress');
    await anna.adapter.editTaskContent(TS, { title: 'Guarded by Anna' } as never);
    await anna.adapter.createSubtasks(TS, [{ title: 'Piece' }]);
  });

  it('the work log is not gated (as in the cloud)', async () => {
    const TS = await create(anna, 'Loggable');
    await boris.adapter.logWork(TS, 'note', 'Boris adds context to Anna’s task');
    expect((await task(anna, TS)).logs).toHaveLength(1);
  });

  it('assign: refused without the flag, refused for a third person even with it, takeover only for the caller', async () => {
    const TS = await create(anna, 'Handover');
    refused(await failure(boris.adapter.assignTask(TS, { user_id: ws.people[1]!.number })));
    refused(await failure(boris.adapter.assignItem('task', TS, { user_id: ws.people[1]!.number })));
    // confirm_reassign is no widening: handing Anna's task to Cleo is not "taking it over"
    refused(await failure(boris.adapter.assignTask(TS, { user_id: ws.people[2]!.number }, { confirmReassign: true })));
    refused(await failure(boris.adapter.assignItem('task', TS, { user_id: ws.people[2]!.number }, { confirmReassign: true })));
    expect((await task(anna, TS)).task.assigned_user_id).toBe(ws.people[0]!.number);

    const taken = (await boris.adapter.assignTask(TS, { user_id: ws.people[1]!.number }, { confirmReassign: true })) as any;
    expect(taken.data.user_id ?? taken.data.assigned_user_id).toBe(ws.people[1]!.number);
    const detail = await task(boris, TS);
    expect(detail.task.assigned_user_id).toBe(ws.people[1]!.number);
    expect(detail.logs.at(-1)).toMatchObject({ type: 'note', metadata: { confirmed_reassign: true, previous_user_id: ws.people[0]!.number } });
    // Anna is now the foreigner
    await failure(anna.adapter.updateTaskStatus(TS, 'in_progress'));

    // the flag on a task nobody else holds is a no-op; the holder may reassign freely
    const own = await create(boris, 'Boris gives it away');
    await boris.adapter.assignItem('task', own, { user_id: ws.people[2]!.number }, { confirmReassign: true });
    expect((await task(cleo, own)).task.assigned_user_id).toBe(ws.people[2]!.number);
  });

  it('start with confirmation takes the task over and records it', async () => {
    const TS = await create(anna, 'Take me');
    const taken = (await boris.adapter.startTask(TS, { confirmReassign: true })) as any;
    expect(taken.data.task).toMatchObject({ status: 'in_progress', assigned_user_id: ws.people[1]!.number });
    const logs = (await task(boris, TS)).logs;
    expect(logs.some((l: any) => l.metadata?.confirmed_reassign === true)).toBe(true);
  });

  it('auto-pick keeps the cloud’s 409 shape when only a colleague’s work is left', async () => {
    const solo = await createTeamWorkspace(['Dora', 'Emil']);
    try {
      await solo.adapter(0).adapter.createArea({ name: 'Web' });
      const dora = solo.adapter(0, { area: 'web' });
      const emil = solo.adapter(1, { area: 'web' });
      await dora.store.open();
      await emil.store.open();
      // empty queue: still `data: null`
      expect(((await emil.adapter.startTask()) as any).data).toBeNull();
      const TS = ((await dora.adapter.createTask({ title: 'Dora’s only task' })) as any).data.display_number;
      await dora.adapter.assignTask(TS, { user_id: solo.people[0]!.number });
      const err = await failure(emil.adapter.startTask());
      expect(err['code']).toBe('REASSIGN_CONFIRMATION_REQUIRED');
      expect(err['status']).toBe(409);
      expect(err['details']).toMatchObject({
        task_number: TS,
        task_title: 'Dora’s only task',
        current_owner: { name: 'Dora' },
      });
      expect(typeof err['details'].task_id).toBe('string');
      expect(err['details'].suggestion).toContain('confirm_reassign=true');
      expect(err['message']).toContain("Auto-pick does not take");
    } finally {
      await solo.drop();
    }
  });

  it('refuses an ambiguous person name instead of matching both', async () => {
    const twins = await createTeamWorkspace(['Anna', 'Boris']);
    try {
      const role = await twins.db.createRole();
      await twins.owner.query(`INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Anna', 'anna2@example.test', $1)`, [role.name]);
      const gone = await twins.db.createRole();
      await twins.owner.query(
        `INSERT INTO orbitmap.users (name, email, db_role, deactivated_at) VALUES ('Boris', 'boris-old@example.test', $1, clock_timestamp())`,
        [gone.name],
      );
      const who = twins.adapter(1);
      await who.adapter.createArea({ name: 'Web' });
      await who.store.open();
      const err = await failure(who.adapter.getTasks({ agentId: 'Anna', all: true } as never));
      expect(err['code']).toBe('VALIDATION_ERROR');
      expect(err['message']).toContain('matches 2 people');
      // unique handles still work, and a deactivated namesake does not make a name ambiguous
      await who.adapter.getTasks({ agentId: 'anna2@example.test', all: true } as never);
      await who.adapter.getTasks({ agentId: 'anna@example.test', all: true } as never);
      await who.adapter.getTasks({ agentId: 'Boris', all: true } as never);
    } finally {
      await twins.drop();
    }
  });

  it('time-based rules use the database clock, not this machine’s', async () => {
    const closeInstructions = async (title: string): Promise<unknown> => {
      const TS = await create(anna, title);
      await anna.adapter.startTask(TS);
      const instructions = ((await anna.adapter.updateTaskStatus(TS, 'done')) as any).instructions ?? null;
      return JSON.parse(JSON.stringify(instructions).split(TS).join('TS-x'));
    };
    const baseline = await closeInstructions('Closed on time');

    // This machine's clock runs 20 minutes ahead: by it the task has been in progress for 20
    // minutes with no note → "reconstructed". The database says it started a moment ago.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 20 * 60_000);
    try {
      const skewed = await closeInstructions('Closed with a skewed client clock');
      expect(skewed).toEqual(baseline);

      // sanity: the same log judged by the client clock alone (no reader clock) does differ
      const TS = await create(anna, 'Judged by the client clock');
      await anna.adapter.startTask(TS);
      const log = await anna.store.transaction('read', () =>
        anna.store.readWorkLog({ kind: 'task', ref: TS }),
      );
      const bare = {
        readWorkLog: async () => log as never,
        readIntent: async () => null,
        readMission: async () => null,
        readLogSinceLastStatusChange: async () => [],
      };
      const byClient = JSON.parse(
        JSON.stringify(await taskCloseCheckFor(bare as never, { task_number: TS, delivery_status: null }, 'in_progress', 'done')).split(TS).join('TS-x'),
      );
      expect(byClient).not.toEqual(baseline);
    } finally {
      vi.useRealTimers();
    }
  });
});
