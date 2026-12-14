/**
 * PgStore contract tests: the files store's behaviours that matter, on Postgres — create / read /
 * list / write / links / delete, work logs, transactions (documents: pg-documents.test.ts). Driven straight at
 * the store inside `store.transaction(...)`, the way an adapter method does.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PgStore } from '../../src/adapters/postgres/pg-store.js';
import type { FoundEntity, TaskRecord } from '../../src/adapters/local/types.js';
import { LATEST, pgAvailable } from './support.js';
import { createTeamWorkspace, plainUrl, type TeamWorkspace } from './team-support.js';

const AREA = 'web';

describe.skipIf(!pgAvailable)('PgStore contract', () => {
  let ws: TeamWorkspace;
  let store: PgStore;

  const taskRecord = (title: string, extra: Partial<TaskRecord> = {}) =>
    (number: string) => ({
      frontmatter: {
        id: crypto.randomUUID(),
        task_number: number,
        title,
        area: AREA,
        status: 'todo',
        priority: 'medium',
        parent_task: null,
        intent: null,
        mission: null,
        mission_position: null,
        orbit: null,
        assigned_agent: null,
        assigned_user: store.identity.actor.stamp,
        branch_name: null,
        delivery_status: null,
        estimated_effort: null,
        sort_order: 1,
        depends_on: [],
        related: [],
        agent_instructions: null,
        created_by: 'user:999',
        created_at: '2000-01-01T00:00:00Z',
        updated_at: '2000-01-01T00:00:00Z',
        ...extra,
      } as TaskRecord,
      content: { description: `About ${title}` },
    });

  beforeAll(async () => {
    ws = await createTeamWorkspace();
    store = ws.store(0);
    await store.open();
    await store.transaction('write', () => store.createArea({ name: 'Web', slug: AREA }));
  });
  afterAll(async () => {
    await ws?.drop();
  });

  describe('open', () => {
    it('reads the header and builds the identity from the login', async () => {
      const other = ws.store(1);
      const header = await other.open();
      expect(header).toMatchObject({ slug: 'workspace', schema_version: LATEST });
      expect(other.identity.actor).toMatchObject({ type: 'user', name: 'Boris', stamp: `user:${ws.people[1]!.number}` });
      expect(other.identity.users.map((u) => u.name)).toEqual(['Anna', 'Boris']);
      expect(other.identity.agents).toEqual([]);
    });

    it('refuses a login that is not a registered user, and a deactivated one', async () => {
      const stranger = await ws.db.createRole();
      // plain TCP (the throwaway server has no TLS): the login itself works, the workspace refuses it
      await expect(ws.store(0, { url: plainUrl(stranger.url) }).open()).rejects.toMatchObject({
        code: 'POSTGRES_ACCESS_DENIED',
      });
      const strangerStore = new (await import('../../src/adapters/postgres/pg-store.js')).PgStore({
        url: (await import('./team-support.js')).plainUrl(stranger.url),
      });
      await expect(strangerStore.open()).rejects.toMatchObject({ code: 'POSTGRES_ACCESS_DENIED' });

      const gone = await ws.db.createRole();
      await ws.owner.query(
        `INSERT INTO orbitmap.users (name, email, db_role, deactivated_at) VALUES ('Gone', 'gone@example.test', $1, clock_timestamp())`,
        [gone.name],
      );
      const goneStore = new (await import('../../src/adapters/postgres/pg-store.js')).PgStore({
        url: (await import('./team-support.js')).plainUrl(gone.url),
      });
      await expect(goneStore.open()).rejects.toMatchObject({ code: 'POSTGRES_ACCESS_DENIED', message: expect.stringContaining('deactivated') });
    });

    it('never puts the URL or the password into an error', async () => {
      const bad = new URL(ws.people[0]!.url);
      bad.password = 'definitely-wrong-secret';
      const broken = new (await import('../../src/adapters/postgres/pg-store.js')).PgStore({ url: bad.toString() });
      const error = await broken.open().then(() => undefined, (err: Error) => err);
      expect(error).toBeDefined();
      expect(error!.message).not.toContain('definitely-wrong-secret');
      expect(error!.message).not.toContain(bad.toString());
    });
  });

  describe('entities', () => {
    it('creates with a random code, a registry row, and stored (not client) actor and times', async () => {
      const created = await store.transaction('write', () => store.createEntity('task', taskRecord('First'), { area: AREA }));
      expect(created.kind).toBe('task');
      expect(created.area).toBe(AREA);
      const fm = created.frontmatter;
      expect(fm.task_number).toMatch(/^TS-[abcdefghjkmnpqrstuvwxyz23456789]{6}$/);
      expect(fm.created_by).toBe(store.identity.actor.stamp); // the forged `user:999` was ignored
      expect(fm.created_at.startsWith('2000')).toBe(false);
      expect(created.content).toEqual({ description: 'About First' });
      const registry = await ws.owner.query(`SELECT kind FROM orbitmap.entity_codes WHERE code = $1`, [fm.task_number.slice(3)]);
      expect(registry.rows[0]!['kind']).toBe('task');
    });

    it('draws again when a code is taken, across kinds', async () => {
      const taken = 'zzzzzz';
      await ws.owner.query(`INSERT INTO orbitmap.entity_codes (code, kind) VALUES ($1, 'mission')`, [taken]);
      const codes = [taken, taken, 'abcdef'];
      const racing = ws.store(0, { generateCode: () => codes.shift() ?? 'qqqqqq' });
      await racing.open();
      const created = await racing.transaction('write', () => racing.createEntity('task', taskRecord('Clash'), { area: AREA }));
      expect(created.frontmatter.task_number).toBe('TS-abcdef');
      expect(codes).toEqual([]);
    });

    it('reads by display number (any case), bare code and uuid; a wrong prefix finds nothing', async () => {
      const created = await store.transaction('write', () => store.createEntity('task', taskRecord('Findable'), { area: AREA }));
      const number = created.frontmatter.task_number;
      const code = number.slice(3);
      await store.transaction('read', async () => {
        expect((await store.tryReadEntity('task', number))?.frontmatter.id).toBe(created.frontmatter.id);
        expect((await store.findEntity(number.toLowerCase()))?.frontmatter.id).toBe(created.frontmatter.id);
        // a bare code is not a reference (the files store does not resolve it either)
        expect(await store.findEntity(code)).toBeUndefined();
        expect((await store.findEntity(created.frontmatter.id))?.frontmatter.task_number).toBe(number);
        expect(await store.tryReadEntity('issue', number)).toBeUndefined();
        expect(await store.tryReadEntity('task', number, { area: 'other' })).toBeUndefined();
        expect(await store.findEntity('TS-nosuch')).toBeUndefined();
        await expect(store.requireEntity('TS-nosuch')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      });
    });

    it('lists with area, intent and mission filters', async () => {
      await store.transaction('write', async () => {
        await store.createArea({ name: 'Api', slug: 'api' });
        const intent = await store.createEntity('intent', (n) => ({
          frontmatter: { id: crypto.randomUUID(), intent_number: n, name: 'I', status: 'new', design: null, plan: null, mission: null, mission_position: null, orbit: null, roadmap_priority: 'parking lot', areas: ['web', 'api'], assigned_agent: null, assigned_user: null, created_by: '', created_at: '', updated_at: '' } as never,
          content: { outcome: 'Outcome text' },
        }));
        const mission = await store.createEntity('mission', (n) => ({
          frontmatter: { id: crypto.randomUUID(), mission_number: n, name: 'M', status: 'new', outcome: null, start_date: '2026-12-01', end_date: null, sort_order: 1, created_by: '', created_at: '', updated_at: '' } as never,
          content: { description: null },
        }));
        const inIntent = await store.createEntity('task', taskRecord('Under intent', { area: 'api', intent: intent.frontmatter['intent_number' as never] as string }), { area: 'api' });
        await store.createEntity('task', taskRecord('Under mission', { mission: mission.frontmatter['mission_number' as never] as string }), { area: AREA });
        expect(inIntent.frontmatter.intent).toBe(intent.frontmatter['intent_number' as never]);
        expect((intent.frontmatter as unknown as { areas: string[] }).areas).toEqual(['api', 'web']);
        expect((mission.frontmatter as unknown as { start_date: string }).start_date).toBe('2026-12-01');
      });
      await store.transaction('read', async () => {
        const all = await store.listEntities('task');
        expect(all.length).toBeGreaterThanOrEqual(4);
        expect([...all].map((t) => t.frontmatter.task_number)).toEqual([...all].map((t) => t.frontmatter.task_number).sort());
        const api = await store.listEntities('task', { area: 'api' });
        expect(api.map((t) => t.frontmatter.title)).toEqual(['Under intent']);
        const [intent] = await store.listEntities('intent');
        const byIntent = await store.listEntities('task', { intent: (intent!.frontmatter as unknown as { intent_number: string }).intent_number });
        expect(byIntent.map((t) => t.frontmatter.title)).toEqual(['Under intent']);
        const [mission] = await store.listEntities('mission');
        const byMission = await store.listEntities('task', { mission: (mission!.frontmatter as unknown as { mission_number: string }).mission_number });
        expect(byMission.map((t) => t.frontmatter.title)).toEqual(['Under mission']);
        expect(await store.listEntities('task', { intent: 'IN-nosuch' })).toEqual([]);
      });
    });

    it('writes whole records, diffs link tables, ignores actor and time fields, echoes stored values', async () => {
      const a = await store.transaction('write', () => store.createEntity('task', taskRecord('Dep A'), { area: AREA }));
      const b = await store.transaction('write', () => store.createEntity('task', taskRecord('Dep B'), { area: AREA }));
      const c = await store.transaction('write', () => store.createEntity('task', taskRecord('Dep C'), { area: AREA }));
      await new Promise((r) => setTimeout(r, 20));
      const sent = b.frontmatter.updated_at;
      await store.transaction('write', async () => {
        b.frontmatter.depends_on = [a.frontmatter.task_number, c.frontmatter.task_number];
        b.frontmatter.related = [a.frontmatter.task_number];
        b.frontmatter.title = 'Dep B renamed';
        b.frontmatter.created_by = 'user:999';
        b.frontmatter.created_at = '1999-01-01T00:00:00Z';
        b.frontmatter.updated_at = '1999-01-01T00:00:00Z';
        b.content.description = 'New text';
        await store.writeEntity(b);
      });
      expect(b.frontmatter.updated_at > sent).toBe(true);
      expect(b.frontmatter.created_at.startsWith('1999')).toBe(false);
      expect(b.frontmatter.created_by).toBe(store.identity.actor.stamp);
      const reread = (await store.transaction('read', () => store.tryReadEntity('task', b.frontmatter.task_number)))!;
      // as a set: the order of a link list is not part of the contract (see the mapping doc)
      expect([...reread.frontmatter.depends_on].sort()).toEqual([a.frontmatter.task_number, c.frontmatter.task_number].sort());
      expect(reread.frontmatter.related).toEqual([a.frontmatter.task_number]);
      expect(reread.content.description).toBe('New text');

      await store.transaction('write', async () => {
        reread.frontmatter.depends_on = [c.frontmatter.task_number];
        reread.frontmatter.related = [];
        await store.writeEntity(reread);
      });
      const again = (await store.transaction('read', () => store.tryReadEntity('task', b.frontmatter.task_number)))!;
      expect(again.frontmatter.depends_on).toEqual([c.frontmatter.task_number]);
      expect(again.frontmatter.related).toEqual([]);
      const changes = await ws.owner.query(
        `SELECT action, entity FROM orbitmap.changes WHERE entity IN ('task_relationships') AND entity_id = $1`, [b.frontmatter.id]);
      expect(changes.rows.length).toBeGreaterThanOrEqual(3);
    });

    it('a write that changes nothing stores nothing (updated_at stays)', async () => {
      const t = await store.transaction('write', () => store.createEntity('task', taskRecord('Quiet'), { area: AREA }));
      const before = t.frontmatter.updated_at;
      await new Promise((r) => setTimeout(r, 15));
      await store.transaction('write', async () => {
        t.frontmatter.updated_at = new Date().toISOString(); // what logWork does
        await store.writeEntity(t);
      });
      expect(t.frontmatter.updated_at).toBe(before);
    });

    it('refuses an unknown link target, agents, and unknown people', async () => {
      const t = await store.transaction('write', () => store.createEntity('task', taskRecord('Refusals'), { area: AREA }));
      const attempt = (mutate: (fm: TaskRecord) => void) =>
        store.transaction('write', async () => {
          const copy = { ...t, frontmatter: { ...t.frontmatter } } as FoundEntity<'task'>;
          mutate(copy.frontmatter);
          await store.writeEntity(copy);
        });
      await expect(attempt((fm) => { fm.depends_on = ['TS-nosuch']; })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(attempt((fm) => { fm.assigned_agent = 'some-agent'; })).rejects.toMatchObject({ code: 'NOT_SUPPORTED_IN_LOCAL_MODE' });
      await expect(attempt((fm) => { fm.assigned_user = 'user:777'; })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(attempt((fm) => { fm.status = 'bogus' as never; })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('deletes vibes only', async () => {
      await store.transaction('write', async () => {
        const vibe = await store.createEntity('vibe', (n) => ({
          frontmatter: { id: crypto.randomUUID(), vibe_number: n, area: AREA, type: 'note', title: null, task: null, author: '', created_at: '' } as never,
          content: { content: 'a thought' },
        }), { area: AREA });
        await store.deleteEntity(vibe);
        expect(await store.tryReadEntity('vibe', (vibe.frontmatter as unknown as { vibe_number: string }).vibe_number)).toBeUndefined();
        const [task] = await store.listEntities('task');
        await expect(store.deleteEntity(task!)).rejects.toMatchObject({ code: 'NOT_SUPPORTED_IN_LOCAL_MODE' });
      });
    });
  });

  describe('work logs', () => {
    it('reads in id order, stamps author and time, and runs the callback on the current entries atomically', async () => {
      const t = await store.transaction('write', () => store.createEntity('task', taskRecord('Logged'), { area: AREA }));
      const target = { kind: 'task' as const, ref: t.frontmatter.task_number };
      const entry = (content: string, extra = {}) => ({ created_at: '1999-01-01T00:00:00Z', type: 'note', author: 'user:999', content, ...extra });
      await store.transaction('write', async () => {
        expect(await store.appendWorkLog(target, [entry('one'), entry('two', { metadata: { a: 1 } })])).toBe(2);
        const seen = await store.appendWorkLog(target, (current) => ({ entries: [entry('three')], result: current.map((e) => e.content) }));
        expect(seen).toEqual(['one', 'two']);
        expect(await store.appendWorkLog(target, (current) => ({ entries: [], result: current.length }))).toBe(3);
      });
      const log = await store.transaction('read', () => store.readWorkLog(target));
      expect(log.map((e) => e.content)).toEqual(['one', 'two', 'three']);
      expect(log[1]!.metadata).toEqual({ a: 1 });
      expect(log.every((e) => e.author === store.identity.actor.stamp && !e.created_at.startsWith('1999'))).toBe(true);

      // a throwing callback appends nothing (and rolls the whole transaction back)
      await expect(
        store.transaction('write', () => store.appendWorkLog(target, () => { throw new Error('guard says no'); })),
      ).rejects.toThrow('guard says no');
      expect((await store.transaction('read', () => store.readWorkLog(target))).length).toBe(3);
    });

    it('works for intents, missions and issues; unknown target: [] to read, NOT_FOUND to append', async () => {
      await store.transaction('write', async () => {
        const [mission] = await store.listEntities('mission');
        const target = { kind: 'mission' as const, ref: (mission!.frontmatter as unknown as { mission_number: string }).mission_number };
        await store.appendWorkLog(target, [{ created_at: '', type: 'decision', author: '', content: 'mission note' }]);
        expect((await store.readWorkLog(target)).map((e) => e.content)).toEqual(['mission note']);
        expect(await store.readWorkLog({ kind: 'issue', ref: 'IS-nosuch' })).toEqual([]);
        await expect(
          store.appendWorkLog({ kind: 'issue', ref: 'IS-nosuch' }, [{ created_at: '', type: 'note', author: '', content: 'x' }]),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      });
    });
  });

  describe('transactions', () => {
    it('a write inside a read is the same internal error as the files store; nested kinds join', async () => {
      await expect(store.transaction('read', () => store.transaction('write', async () => 'never'))).rejects.toMatchObject({
        message: expect.stringContaining('Internal error'),
      });
      await expect(
        store.transaction('read', () => store.createArea({ name: 'Nope', slug: 'nope' })),
      ).rejects.toMatchObject({ message: expect.stringContaining('Internal error') });
      await expect(store.transaction('read', () => store.transaction('read', async () => 'r'))).resolves.toBe('r');
      await expect(store.transaction('write', () => store.transaction('write', async () => 'w'))).resolves.toBe('w');
      const seen = await store.transaction('write', async () => {
        await store.createArea({ name: 'Joined', slug: 'joined' });
        return store.transaction('read', async () => (await store.listAreas()).map((a) => a.slug));
      });
      expect(seen).toContain('joined');
    });

    it('a query outside a transaction is a bug', async () => {
      await expect(store.listAreas()).rejects.toMatchObject({ message: expect.stringContaining('outside a store transaction') });
    });

    it('rolls back on a throw and commits on return', async () => {
      await expect(
        store.transaction('write', async () => {
          await store.createArea({ name: 'Ghost', slug: 'ghost' });
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(await store.transaction('read', () => store.tryReadArea('ghost'))).toBeUndefined();
      await store.transaction('write', () => store.createArea({ name: 'Real', slug: 'real' }));
      expect(await store.transaction('read', () => store.tryReadArea('real'))).toBeDefined();
    });

    it('takes the workspace lock: a second connection writes only after the first commits', async () => {
      const second = ws.store(1);
      await second.open();
      const order: string[] = [];
      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => { releaseFirst = r; });
      const first = store.transaction('write', async () => {
        order.push('first-in');
        await gate;
        order.push('first-out');
      });
      await new Promise((r) => setTimeout(r, 100));
      const waiting = second.transaction('write', async () => { order.push('second-in'); });
      await new Promise((r) => setTimeout(r, 150));
      expect(order).toEqual(['first-in']);
      releaseFirst();
      await Promise.all([first, waiting]);
      expect(order).toEqual(['first-in', 'first-out', 'second-in']);
    });

    it('a write that waits longer than lock_timeout is a LOCK_TIMEOUT; reads are never blocked', async () => {
      const impatient = ws.store(1, { lockTimeoutMs: 150 });
      await impatient.open();
      let releaseFirst!: () => void;
      const gate = new Promise<void>((r) => { releaseFirst = r; });
      const holding = store.transaction('write', () => gate);
      await new Promise((r) => setTimeout(r, 100));
      await expect(impatient.transaction('write', async () => 'late')).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
      await expect(impatient.transaction('read', () => impatient.listAreas())).resolves.toBeDefined();
      releaseFirst();
      await holding;
      await expect(impatient.transaction('write', async () => 'now')).resolves.toBe('now');
    });

    it('a read transaction sees one snapshot (REPEATABLE READ)', async () => {
      const other = ws.store(1);
      await other.open();
      const counts = await store.transaction('read', async () => {
        const before = (await store.listAreas()).length;
        await other.transaction('write', () => other.createArea({ name: 'Mid read', slug: 'mid-read' }));
        return [before, (await store.listAreas()).length];
      });
      expect(counts[0]).toBe(counts[1]);
    });

    it('adapter methods running concurrently on one store are queued, not interleaved', async () => {
      const results = await Promise.all([
        store.transaction('read', async () => (await store.listAreas()).length),
        store.transaction('write', async () => (await store.createArea({ name: 'Cc1', slug: 'cc1' })).slug),
        store.transaction('read', async () => (await store.listAreas()).length),
        store.transaction('write', async () => (await store.createArea({ name: 'Cc2', slug: 'cc2' })).slug),
      ]);
      expect(results[1]).toBe('cc1');
      expect(results[3]).toBe('cc2');
      expect(results[2]).toBeGreaterThan(results[0] as number);
    });
  });
});
