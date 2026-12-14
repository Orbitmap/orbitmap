/**
 * The identity seam: entity code reads who is acting from `ctx.identity`, never
 * from a constant. The files identity reproduces today's values; a fake two-person identity
 * with no agents drives the same entity modules and every stamp follows it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import {
  filesIdentity,
  type IdentityUser,
  type WorkspaceIdentity,
} from '../src/adapters/local/identity.js';
import {
  createLocalWorkspace,
  destroyLocalWorkspace,
  type LocalWorkspace,
} from './contract/local-harness.js';

type Dict = Record<string, any>;

/** Two people, no agents — the shape a Postgres `users` table would produce. */
function twoPeople(actorName: 'ann' | 'bob' = 'ann'): WorkspaceIdentity {
  const users: IdentityUser[] = [
    { id: 7, name: 'ann', email: 'ann@example.test' },
    { id: 9, name: 'bob', email: 'bob@example.test' },
  ];
  const actor = users.find((user) => user.name === actorName)!;
  const byValue = (value: string | null | undefined): IdentityUser | null =>
    users.find((user) => user.name === value) ?? null;
  return {
    actor: {
      type: 'user',
      id: actor.id,
      slug: actor.name,
      name: actor.name,
      stamp: `user:${actor.name}`,
      assignee: { agent: null, user: actor.name },
    },
    agents: [],
    users,
    userIdOf: (value) => byValue(value)?.id ?? null,
    userNameOf: (value) => byValue(value)?.name ?? null,
    agentNameOf: () => null,
    recordValueForUser: (id) => users.find((user) => user.id === Number(id))?.name ?? null,
    recordValueForAgent: () => null,
    authorOf: (stamp) => {
      if (!stamp) return null;
      const user = byValue(stamp.replace(/^user:/, ''));
      return user ? { type: 'user', id: user.id, name: user.name } : null;
    },
    agentIdOf: () => null,
    isMine: (record) => record.assigned_user === actor.name,
    matcherForRef: (ref) => {
      const name = ref.toLowerCase() === 'me' ? actor.name : ref.toLowerCase();
      return byValue(name) ? (record) => record.assigned_user === name : undefined;
    },
    assigneeOnCreate: { agent: null, user: actor.name },
    inheritAssignee: (parent) => ({
      agent: null,
      user: parent.assigned_user ?? actor.name,
    }),
    unknownUserMessage: (id) => `no such person: ${id}`,
    unknownAgentMessage: (id) => `this workspace has no agents (${id})`,
  };
}

describe('filesIdentity', () => {
  it('reproduces the implicit local agent and user exactly', () => {
    const identity = filesIdentity();
    expect(identity.actor).toEqual({
      type: 'agent',
      id: 'local-agent',
      slug: 'local-agent',
      name: 'Local Agent',
      stamp: 'agent:local-agent',
      assignee: { agent: 'local-agent', user: null },
    });
    expect(identity.agents).toEqual([{ id: 'local-agent', slug: 'local-agent', name: 'Local Agent' }]);
    expect(identity.users).toEqual([{ id: 1, name: 'me', email: 'me@localhost' }]);

    expect(identity.userIdOf('me')).toBe(1);
    expect(identity.userIdOf(null)).toBeNull();
    expect(identity.userNameOf('me')).toBe('me');
    expect(identity.agentNameOf('local-agent')).toBe('Local Agent');
    expect(identity.agentNameOf(undefined)).toBeNull();
    expect(identity.recordValueForUser(1)).toBe('me');
    expect(identity.recordValueForUser(2)).toBeNull();
    expect(identity.recordValueForAgent('local-agent')).toBe('local-agent');
    expect(identity.recordValueForAgent('other')).toBeNull();
    expect(identity.authorOf('agent:local-agent')).toEqual({ type: 'agent', id: 'local-agent', name: 'Local Agent' });
    expect(identity.authorOf('user:me')).toEqual({ type: 'user', id: 1, name: 'me' });
    expect(identity.authorOf(null)).toBeNull();

    expect(identity.isMine({ assigned_agent: 'local-agent' })).toBe(true);
    expect(identity.isMine({ assigned_user: 'me' })).toBe(false);
    const matches = (ref: string, record: Dict) => identity.matcherForRef(ref)?.(record);
    expect(['me', 'Local-Agent', 'local-agent'].map((ref) => matches(ref, { assigned_agent: 'local-agent' }))).toEqual([
      true,
      true,
      true,
    ]);
    expect(matches('me', { assigned_user: 'me' })).toBe(false);
    expect(matches('me', { assigned_agent: null })).toBe(false);
    expect(identity.matcherForRef('someone')).toBeUndefined();
    expect(identity.matcherForRef('')).toBeUndefined();

    expect(identity.agentIdOf('local-agent')).toBe('local-agent');
    expect(identity.agentIdOf(null)).toBeNull();
    expect(identity.agentIdOf(undefined)).toBeNull();

    // children follow the parent's agent; a parent held only by the user (or nobody) gives the actor default
    expect(identity.inheritAssignee({ assigned_agent: 'local-agent', assigned_user: null })).toEqual({
      agent: 'local-agent',
      user: null,
    });
    expect(identity.inheritAssignee({ assigned_agent: null, assigned_user: 'me' })).toEqual({
      agent: 'local-agent',
      user: null,
    });
    expect(identity.inheritAssignee({})).toEqual({ agent: 'local-agent', user: null });

    expect(identity.unknownUserMessage(2)).toBe(
      'local mode has exactly one user (`me`, id 1) — user 2 does not exist.',
    );
    expect(identity.unknownAgentMessage('x')).toBe(
      'local mode has exactly one agent (`local-agent`) — agent "x" does not exist.',
    );
  });
});

describe('a custom identity drives the entity modules', () => {
  let ws: LocalWorkspace;
  let adapter: LocalAdapter;

  beforeEach(async () => {
    ws = await createLocalWorkspace();
    adapter = new LocalAdapter({ workspacePath: ws.path, area: ws.area, identity: twoPeople('ann') });
  });
  afterEach(() => destroyLocalWorkspace(ws));

  it('stamps, assigns and logs as the acting person', async () => {
    const created = (await adapter.createTask({ title: 'Seam task' })) as Dict;
    const number = created.data.display_number as string;

    const stored = await ws.store.requireEntity(number);
    expect(stored.frontmatter).toMatchObject({
      created_by: 'user:ann',
      assigned_agent: null,
      assigned_user: 'ann',
    });
    const shown = (await adapter.getTask(number)) as Dict;
    expect(shown.data.task).toMatchObject({ assigned_user_id: 7, agent_id: null });

    // start: takes the task the actor holds, logs the status change under the actor's name
    const started = (await adapter.startTask()) as Dict;
    expect(started.data.task.assigned_user_id).toBe(7);
    await adapter.logWork(number, 'note', 'Wired the identity seam into the task flow');
    await adapter.updateTaskStatus(number, 'in_review');

    const log = await ws.store.readWorkLog({ kind: 'task', ref: number });
    expect(log.length).toBeGreaterThanOrEqual(3);
    expect(new Set(log.map((entry) => entry.author))).toEqual(new Set(['user:ann']));
    expect(log.find((entry) => entry.content.includes('in_progress'))?.content).toContain('by ann.');

    // assign to the other person and to an unknown one
    const assigned = (await adapter.assignTask(number, { user_id: 9 })) as Dict;
    expect(assigned.data).toMatchObject({ agent_id: null, user_id: 9, user_name: 'bob' });
    expect((await ws.store.requireEntity(number)).frontmatter).toMatchObject({
      assigned_user: 'bob',
      assigned_agent: null,
    });
    await expect(adapter.assignTask(number, { user_id: 3 })).rejects.toThrow('no such person: 3');
    await expect(adapter.assignTask(number, { agent_id: 'local-agent' })).rejects.toThrow(
      'this workspace has no agents',
    );
  });

  it('lists members from the identity and filters "me" through it', async () => {
    const members = (await adapter.getAreaMembers(ws.area)) as Dict;
    expect(members.data.agents).toEqual([]);
    expect(members.data.users.map((user: Dict) => [user.id, user.name])).toEqual([
      [7, 'ann'],
      [9, 'bob'],
    ]);
    expect(members.meta).toEqual({ agents_count: 0, users_count: 2 });

    const mine = (await adapter.createTask({ title: 'Mine' })) as Dict;
    const theirs = (await adapter.createTask({ title: 'Theirs' })) as Dict;
    await adapter.assignTask(theirs.data.display_number, { user_id: 9 });

    const list = (await adapter.getTasks({ agentId: 'me', status: 'todo' })) as Dict;
    expect(list.data.map((task: Dict) => task.display_number)).toEqual([mine.data.display_number]);

    // another person by name lists that person's tasks; an unknown name lists nothing
    const bobs = (await adapter.getTasks({ agentId: 'bob', status: 'todo' })) as Dict;
    expect(bobs.data.map((task: Dict) => task.display_number)).toEqual([theirs.data.display_number]);
    const nobody = (await adapter.getTasks({ agentId: 'carol', status: 'todo' })) as Dict;
    expect(nobody.data).toEqual([]);
  });

  it('gives split children to the person holding the parent', async () => {
    const parent = (await adapter.createTask({ title: 'Big' })) as Dict;
    const number = parent.data.display_number as string;
    await adapter.assignTask(number, { user_id: 9 });

    const split = (await adapter.createSubtasks(number, [{ title: 'Piece one' }, { title: 'Piece two' }])) as Dict;
    expect(split.data.created_subtasks.map((task: Dict) => task.agent_id)).toEqual([null, null]);
    for (const piece of split.data.created_subtasks) {
      const stored = await ws.store.requireEntity(piece.display_number);
      expect(stored.frontmatter).toMatchObject({ assigned_agent: null, assigned_user: 'bob' });
    }
  });

  it('stamps issues and the work prompt with the acting person', async () => {
    const reported = (await adapter.registerIssue({
      title: 'Broken',
      description: 'It is',
      severity: 'low',
    })) as Dict;
    const issue = (await adapter.getIssue(reported.data.display_number)) as Dict;
    expect(issue.data.reported_by).toEqual({ type: 'user', id: 7, name: 'ann' });
    const prompt = (await adapter.getWorkPrompt()) as Dict;
    expect(prompt.data.content).toContain('You are **ann**');
    const context = (await adapter.getContext()) as Dict;
    expect(context.data.agent).toMatchObject({ id: '7', name: 'ann' });
  });
});
