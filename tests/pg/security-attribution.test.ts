/**
 * Who did what, and that a member cannot rewrite it: actor, agent label, time and id columns are
 * the database's; the audit trail (`changes`) records every write, including link tables and the
 * workspace row; append-only tables stay append-only; entity codes are enforced; only an active
 * registered person may write at all. Each attack runs as a member of a real Postgres workspace and
 * must fail or be silently corrected.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/adapters/postgres/migrations.js';
import { createTestDatabase, LATEST, pgAvailable, type LoginRole, type TestDatabase } from './support.js';
import type pg from 'pg';

describe.skipIf(!pgAvailable)('postgres schema: attribution and the audit trail', () => {
  let db: TestDatabase;
  let owner: pg.Client;
  let roleA: LoginRole;
  let roleB: LoginRole;
  let a: pg.Client;
  let b: pg.Client;
  let userA: string;
  let userB: string;
  let userOwner: string;
  let area: string;
  let n = 0;
  const code = () => `rd${String(++n).padStart(4, '0')}`;

  const user = async (name: string, role: string) =>
    (
      await owner.query('INSERT INTO orbitmap.users (name, email, db_role) VALUES ($1, $2, $3) RETURNING id', [
        name,
        `${name.toLowerCase()}@example.test`,
        role,
      ])
    ).rows[0]!['id'] as string;
  const reg = (c: pg.Client, cd: string, kind: string) =>
    c.query('INSERT INTO orbitmap.entity_codes (code, kind) VALUES ($1, $2)', [cd, kind]);
  const newTask = async (title: string): Promise<string> => {
    const cd = code();
    await reg(a, cd, 'task');
    return (await a.query('INSERT INTO orbitmap.tasks (code, area_id, title) VALUES ($1, $2, $3) RETURNING id', [cd, area, title])).rows[0]!['id'] as string;
  };
  const newDoc = async (slug: string): Promise<string> =>
    (await a.query(`INSERT INTO orbitmap.documents (slug, title, content) VALUES ($1, 't', 'secret body') RETURNING id`, [slug])).rows[0]!['id'] as string;

  beforeAll(async () => {
    db = await createTestDatabase();
    owner = await db.open();
    await migrate(owner);
    roleA = await db.createRole();
    roleB = await db.createRole();
    userA = await user('Anna', roleA.name);
    userB = await user('Boris', roleB.name);
    userOwner = await user('Owner', (await owner.query('SELECT current_user AS u')).rows[0]!['u'] as string);
    a = await db.open(roleA);
    b = await db.open(roleB);
    area = (await a.query(`INSERT INTO orbitmap.areas (slug, name) VALUES ('base', 'Base') RETURNING id`)).rows[0]!['id'] as string;
  });
  afterAll(async () => {
    await db?.drop();
  });

  describe('temp-table hijack of the SECURITY DEFINER functions', () => {
    it('a member shadowing users/changes with TEMP tables is still stamped as herself and audited in the real table', async () => {
      const fake = '00000000-0000-0000-0000-00000000dead';
      await b.query('CREATE TEMP TABLE users (id uuid, db_role text, deactivated_at timestamptz)');
      await b.query('INSERT INTO pg_temp.users VALUES ($1, session_user, NULL)', [fake]);
      await b.query(
        `CREATE TEMP TABLE changes (id bigint, entity text, entity_id uuid, action text, diff jsonb, actor_id uuid, client text, at timestamptz)`,
      );
      try {
        await b.query('SET search_path = pg_temp, orbitmap, pg_catalog');
        const res = await b.query(`INSERT INTO orbitmap.areas (slug, name) VALUES ('hijack', 'Hijack') RETURNING id, created_by`);
        expect(res.rows[0]!['created_by']).toBe(userB);
        expect(res.rows[0]!['created_by']).not.toBe(fake);
        const real = await owner.query(`SELECT actor_id FROM orbitmap.changes WHERE entity = 'areas' AND entity_id = $1`, [
          res.rows[0]!['id'],
        ]);
        expect(real.rows).toEqual([{ actor_id: userB }]);
        expect((await b.query('SELECT count(*)::int AS n FROM pg_temp.changes')).rows).toEqual([{ n: 0 }]);
      } finally {
        await b.query('RESET search_path');
        await b.query('DROP TABLE pg_temp.users');
        await b.query('DROP TABLE pg_temp.changes');
      }
    });

    it('every function pins search_path to pg_catalog, pg_temp', async () => {
      const res = await owner.query(
        `SELECT p.proname, p.proconfig FROM pg_proc p WHERE p.pronamespace = 'orbitmap'::regnamespace`,
      );
      expect(res.rows.length).toBeGreaterThanOrEqual(5);
      for (const row of res.rows) {
        expect(row['proconfig'], row['proname'] as string).toContain('search_path=pg_catalog, pg_temp');
      }
    });
  });

  describe('unforgeable actor and time', () => {
    interface Spec {
      table: string;
      /** non-actor columns of a valid row (values may be `$ids.<name>` lookups resolved below) */
      base: () => Record<string, unknown>;
      createdBy: string;
      createdClient?: string;
      updatedBy?: string;
      updatedClient?: string;
      updatedAt?: string;
      kind?: string;
      updatable: boolean;
    }
    const ids: Record<string, string> = {};
    let f = 0;
    const forgeCode = () => `fg${String(++f).padStart(4, '0')}`;
    const specs: Spec[] = [
      { table: 'areas', base: () => ({ slug: 'forge-area', name: 'x' }), createdBy: 'created_by', updatedAt: 'updated_at', updatable: true },
      {
        table: 'missions', kind: 'mission', base: () => ({ name: 'x' }),
        createdBy: 'created_by', createdClient: 'created_client', updatedBy: 'updated_by', updatedClient: 'updated_client', updatedAt: 'updated_at', updatable: true,
      },
      {
        table: 'intents', kind: 'intent', base: () => ({ name: 'x' }),
        createdBy: 'created_by', createdClient: 'created_client', updatedBy: 'updated_by', updatedClient: 'updated_client', updatedAt: 'updated_at', updatable: true,
      },
      {
        table: 'tasks', kind: 'task', base: () => ({ area_id: ids['areas'], title: 'x' }),
        createdBy: 'created_by', createdClient: 'created_client', updatedBy: 'updated_by', updatedClient: 'updated_client', updatedAt: 'updated_at', updatable: true,
      },
      {
        table: 'issues', kind: 'issue', base: () => ({ title: 'x' }),
        createdBy: 'reported_by', createdClient: 'reported_client', updatedBy: 'updated_by', updatedClient: 'updated_client', updatedAt: 'updated_at', updatable: true,
      },
      {
        table: 'ideas', kind: 'idea', base: () => ({ content: 'x' }),
        createdBy: 'created_by', createdClient: 'created_client', updatedBy: 'updated_by', updatedClient: 'updated_client', updatedAt: 'updated_at', updatable: true,
      },
      {
        table: 'vibes', kind: 'vibe', base: () => ({ area_id: ids['areas'], content: 'x' }),
        createdBy: 'author_id', createdClient: 'client', updatedAt: 'updated_at', updatable: true,
      },
      {
        table: 'documents', base: () => ({ slug: 'forge-doc', title: 'x', content: 'x' }),
        createdBy: 'created_by', createdClient: 'created_client', updatedBy: 'updated_by', updatedClient: 'updated_client', updatedAt: 'updated_at', updatable: true,
      },
      {
        table: 'work_logs', base: () => ({ task_id: ids['tasks'], type: 'note', content: 'x' }),
        createdBy: 'author_id', createdClient: 'client', updatable: false,
      },
      {
        table: 'document_versions', base: () => ({ document_id: ids['documents'], version: 1, title: 'x', content: 'x' }),
        createdBy: 'author_id', createdClient: 'client', updatable: false,
      },
    ];
    const LONG_AGO = '2001-01-01T00:00:00Z';

    for (const spec of specs) {
      it(`${spec.table}: INSERT values for actor and time are overwritten`, async () => {
        const row: Record<string, unknown> = { ...spec.base() };
        if (spec.kind) {
          const c = forgeCode();
          await reg(a, c, spec.kind);
          row['code'] = c;
        }
        row[spec.createdBy] = userB; // forged: Boris, while Anna is connected
        if (spec.createdClient) row[spec.createdClient] = 'forged-client';
        if (spec.updatedBy) row[spec.updatedBy] = userB;
        if (spec.updatedClient) row[spec.updatedClient] = 'forged-client';
        row['created_at'] = LONG_AGO;
        if (spec.updatedAt) row[spec.updatedAt] = LONG_AGO;
        const cols = Object.keys(row);
        const before = (await a.query('SELECT clock_timestamp() AS t')).rows[0]!['t'] as Date;
        const res = await a.query(
          `INSERT INTO orbitmap.${spec.table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
          cols.map((c) => row[c]),
        );
        const out = res.rows[0]!;
        ids[spec.table] = (out['id'] as string | number | undefined)?.toString() ?? '';
        expect(out[spec.createdBy]).toBe(userA);
        if (spec.createdClient) expect(out[spec.createdClient]).toBeNull();
        if (spec.updatedBy) expect(out[spec.updatedBy]).toBe(userA);
        if (spec.updatedClient) expect(out[spec.updatedClient]).toBeNull();
        expect((out['created_at'] as Date).getTime()).toBeGreaterThanOrEqual(before.getTime());
        if (spec.updatedAt) expect((out[spec.updatedAt] as Date).getTime()).toBeGreaterThanOrEqual(before.getTime());
      });
    }

    for (const spec of specs.filter((s) => s.updatable)) {
      it(`${spec.table}: UPDATE keeps created_*/created_at and re-stamps updated_*`, async () => {
        const id = ids[spec.table]!;
        const orig = (await owner.query(`SELECT * FROM orbitmap.${spec.table} WHERE id = $1`, [id])).rows[0]!;
        const set: Record<string, unknown> = { [spec.createdBy]: userB, created_at: LONG_AGO };
        if (spec.createdClient) set[spec.createdClient] = 'forged-client';
        if (spec.updatedBy) set[spec.updatedBy] = userA;
        if (spec.updatedClient) set[spec.updatedClient] = 'forged-client';
        if (spec.updatedAt) set[spec.updatedAt] = LONG_AGO;
        const cols = Object.keys(set);
        const before = (await b.query('SELECT clock_timestamp() AS t')).rows[0]!['t'] as Date;
        const res = await b.query(
          `UPDATE orbitmap.${spec.table} SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')} WHERE id = $${cols.length + 1} RETURNING *`,
          [...cols.map((c) => set[c]), id],
        );
        const out = res.rows[0]!;
        expect(out[spec.createdBy]).toBe(orig[spec.createdBy]);
        if (spec.createdClient) expect(out[spec.createdClient]).toBe(orig[spec.createdClient]);
        expect(out['created_at']).toEqual(orig['created_at']);
        if (spec.updatedBy) expect(out[spec.updatedBy]).toBe(userB);
        if (spec.updatedClient) expect(out[spec.updatedClient]).toBeNull();
        if (spec.updatedAt) expect((out[spec.updatedAt] as Date).getTime()).toBeGreaterThanOrEqual(before.getTime());
      });
    }

    it('issues: resolved_by/_at/_client are stamped on resolve, kept while resolved, cleared on reopen', async () => {
      const c = forgeCode();
      await reg(a, c, 'issue');
      const ins = await a.query(
        `INSERT INTO orbitmap.issues (code, title, status, resolved_by, resolved_at, resolved_client)
         VALUES ($1, 'r', 'resolved', $2, $3, 'forged') RETURNING id, resolved_by, resolved_at, resolved_client`,
        [c, userB, LONG_AGO],
      );
      const first = ins.rows[0]!;
      expect(first['resolved_by']).toBe(userA); // forged value on INSERT replaced
      expect(first['resolved_client']).toBeNull();
      expect((first['resolved_at'] as Date).getFullYear()).toBeGreaterThan(2020);
      // another member edits while it stays resolved and tries to take the credit
      const upd = await b.query(
        `UPDATE orbitmap.issues SET title = 'r2', resolved_by = $2, resolved_at = $3, resolved_client = 'forged' WHERE id = $1
         RETURNING resolved_by, resolved_at, resolved_client`,
        [first['id'], userB, LONG_AGO],
      );
      expect(upd.rows[0]).toEqual({ resolved_by: userA, resolved_at: first['resolved_at'], resolved_client: null });
      const reopened = await b.query(
        `UPDATE orbitmap.issues SET status = 'open', delivery_status = NULL WHERE id = $1 RETURNING resolved_by, resolved_at`,
        [first['id']],
      );
      expect(reopened.rows[0]).toEqual({ resolved_by: null, resolved_at: null });
    });

    it('ids of work_logs and document_versions are the database\'s: OVERRIDING SYSTEM VALUE cannot choose, reorder or pre-claim them', async () => {
      const task = await newTask('t-logs');
      const log = (id: number) =>
        a.query(
          `INSERT INTO orbitmap.work_logs (id, task_id, type, content) OVERRIDING SYSTEM VALUE VALUES ($1, $2, 'note', 'x') RETURNING id`,
          [id, task],
        );
      const neg = await log(-5);
      expect(Number(neg.rows[0]!['id'])).toBeGreaterThan(0);
      const far = await log(10_000_000);
      expect(Number(far.rows[0]!['id'])).toBeLessThan(10_000_000);
      // pre-claim the ids the sequence will hand out next
      const seq = (await owner.query('SELECT last_value, is_called FROM orbitmap.work_logs_id_seq')).rows[0]!;
      const next = Number(seq['last_value']) + (seq['is_called'] ? 1 : 0);
      for (let i = 0; i < 4; i++) await log(next + i);
      // later normal inserts still work
      for (let i = 0; i < 4; i++) {
        await a.query(`INSERT INTO orbitmap.work_logs (task_id, type, content) VALUES ($1, 'note', 'normal')`, [task]);
      }
      const ids = (await owner.query('SELECT id FROM orbitmap.work_logs ORDER BY id')).rows.map((r) => Number(r['id']));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.every((i) => i > 0 && i < 10_000_000)).toBe(true);

      const doc = await newDoc('m1-doc');
      const ver = (id: number, v: number) =>
        a.query(
          `INSERT INTO orbitmap.document_versions (id, document_id, version, title, content) OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, 't', 'c') RETURNING id`,
          [id, doc, v],
        );
      expect(Number((await ver(-9, 1)).rows[0]!['id'])).toBeGreaterThan(0);
      expect(Number((await ver(20_000_000, 2)).rows[0]!['id'])).toBeLessThan(20_000_000);
      await a.query(`INSERT INTO orbitmap.document_versions (document_id, version, title, content) VALUES ($1, 3, 't', 'c')`, [doc]);
    });

    it('entity ids are immutable: UPDATE ... SET id is silently restored', async () => {
      const id = (await a.query(`INSERT INTO orbitmap.areas (slug, name) VALUES ('fixed-id', 'Fixed') RETURNING id`)).rows[0]!['id'] as string;
      const res = await a.query(`UPDATE orbitmap.areas SET id = gen_random_uuid(), name = 'Fixed b' WHERE slug = 'fixed-id' RETURNING id, name`);
      expect(res.rows).toEqual([{ id, name: 'Fixed b' }]);
    });
  });

  describe('the agent label (orbitmap.client)', () => {
    it('puts SET LOCAL orbitmap.client into the *_client column and into changes, and not into the next transaction', async () => {
      const [first, next] = [code(), code()];
      await reg(a, first, 'mission');
      await reg(a, next, 'mission');
      await a.query('BEGIN');
      await a.query(`SET LOCAL orbitmap.client = 'claude-code'`);
      const ins = await a.query(
        `INSERT INTO orbitmap.missions (code, name) VALUES ($1, 'M2') RETURNING id, created_client, updated_client`,
        [first],
      );
      await a.query('COMMIT');
      expect(ins.rows[0]).toMatchObject({ created_client: 'claude-code', updated_client: 'claude-code' });
      const change = await owner.query(`SELECT action, actor_id, client FROM orbitmap.changes WHERE entity = 'missions' AND entity_id = $1`, [
        ins.rows[0]!['id'],
      ]);
      expect(change.rows).toEqual([{ action: 'insert', actor_id: userA, client: 'claude-code' }]);
      const after = await a.query(`INSERT INTO orbitmap.missions (code, name) VALUES ($1, 'M3') RETURNING created_client`, [next]);
      expect(after.rows[0]!['created_client']).toBeNull();
    });

    describe('is trimmed, capped and printable', () => {
      const clientOf = async (value: string): Promise<string | null> => {
        await a.query('BEGIN');
        try {
          await a.query(`SELECT set_config('orbitmap.client', $1, true)`, [value]);
          const cd = code();
          await reg(a, cd, 'mission');
          return (await a.query(`INSERT INTO orbitmap.missions (code, name) VALUES ($1, 'c') RETURNING created_client`, [cd])).rows[0]!['created_client'] as string | null;
        } finally {
          await a.query('COMMIT');
        }
      };
      it('caps a 1 MB label at 64 characters', async () => {
        const got = await clientOf('x'.repeat(1024 * 1024));
        expect(got).toBe('x'.repeat(64));
      });
      it('strips control characters and escape sequences, trims', async () => {
        const got = await clientOf('\x1b[2J\n');
        expect(got).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
        expect(await clientOf('  claude-code \t')).toBe('claude-code');
        expect(await clientOf('\x1b\n\r')).toBeNull();
      });
    });
  });

  describe('the audit trail', () => {
    it('records before/after of an update in changes, attributed to the person who made it', async () => {
      const cd = code();
      await reg(b, cd, 'mission');
      const id = (await b.query(`INSERT INTO orbitmap.missions (code, name) VALUES ($1, 'M1') RETURNING id`, [cd])).rows[0]!['id'] as string;
      await a.query('BEGIN');
      await a.query(`SET LOCAL orbitmap.client = 'codex'`);
      await a.query(`UPDATE orbitmap.missions SET name = 'Renamed', status = 'active', updated_at = clock_timestamp() WHERE id = $1`, [id]);
      await a.query('COMMIT');
      const rows = (
        await owner.query(`SELECT action, diff, actor_id, client FROM orbitmap.changes WHERE entity_id = $1 ORDER BY id`, [id])
      ).rows;
      expect(rows.map((r) => r['action'])).toEqual(['insert', 'update']);
      expect(rows[1]).toMatchObject({
        diff: { name: { old: 'M1', new: 'Renamed' }, status: { old: 'new', new: 'active' } },
        actor_id: userA,
        client: 'codex',
      });
      expect(Object.keys(rows[1]!['diff'] as object)).not.toContain('updated_at');
      // updated_by follows the login that made the update, not the creator
      const m = await owner.query('SELECT created_by, updated_by FROM orbitmap.missions WHERE id = $1', [id]);
      expect(m.rows[0]).toEqual({ created_by: userB, updated_by: userA });
    });

    it('a link insert/delete in every link table writes a changes row naming the actor', async () => {
      const intent = code();
      await reg(a, intent, 'intent');
      const intentId = (await a.query(`INSERT INTO orbitmap.intents (code, name) VALUES ($1, 'i') RETURNING id`, [intent])).rows[0]!['id'] as string;
      const idea = code();
      await reg(a, idea, 'idea');
      const ideaId = (await a.query(`INSERT INTO orbitmap.ideas (code, content) VALUES ($1, 'c') RETURNING id`, [idea])).rows[0]!['id'] as string;
      const t1 = await newTask('l1');
      const t2 = await newTask('l2');
      const doc = await newDoc('m4-doc');
      const cases: Array<[string, string, string, string, unknown[]]> = [
        ['intent_areas', intentId, 'INSERT INTO orbitmap.intent_areas (intent_id, area_id) VALUES ($1, $2)', 'DELETE FROM orbitmap.intent_areas WHERE intent_id = $1', [intentId, area]],
        ['idea_areas', ideaId, 'INSERT INTO orbitmap.idea_areas (idea_id, area_id) VALUES ($1, $2)', 'DELETE FROM orbitmap.idea_areas WHERE idea_id = $1', [ideaId, area]],
        ['task_relationships', t1, `INSERT INTO orbitmap.task_relationships (task_id, related_task_id, type) VALUES ($1, $2, 'related')`, 'DELETE FROM orbitmap.task_relationships WHERE task_id = $1', [t1, t2]],
        ['document_areas', doc, 'INSERT INTO orbitmap.document_areas (document_id, area_id) VALUES ($1, $2)', 'DELETE FROM orbitmap.document_areas WHERE document_id = $1', [doc, area]],
      ];
      for (const [table, entityId, insert, del, params] of cases) {
        await a.query('BEGIN');
        await a.query(`SET LOCAL orbitmap.client = 'codex'`);
        await a.query(insert, params);
        await a.query('COMMIT');
        await a.query(del, [entityId]);
        const rows = (await owner.query(`SELECT action, actor_id, client, diff FROM orbitmap.changes WHERE entity = $1 AND entity_id = $2 ORDER BY id`, [table, entityId])).rows;
        expect(rows.map((r) => r['action']), table).toEqual(['insert', 'delete']);
        expect(rows[0]).toMatchObject({ actor_id: userA, client: 'codex' });
        expect(rows[1]!['actor_id']).toBe(userA);
        expect(Object.values(rows[0]!['diff'] as object), table).toEqual(expect.arrayContaining([params[1]]));
      }
    });

    it('members cannot delete documents; versions keep their document (RESTRICT); an owner delete keeps the content in changes', async () => {
      const doc = await newDoc('m2-doc');
      await a.query(`INSERT INTO orbitmap.document_versions (document_id, version, title, content) VALUES ($1, 1, 't', 'secret body')`, [doc]);
      await expect(a.query('DELETE FROM orbitmap.documents WHERE id = $1', [doc])).rejects.toMatchObject({ code: '42501' });
      // RESTRICT: 23001 (restrict_violation) from PostgreSQL 18, 23503 before
      await expect(owner.query('DELETE FROM orbitmap.documents WHERE id = $1', [doc])).rejects.toMatchObject({
        code: expect.stringMatching(/^(23001|23503)$/),
      });
      // with the versions gone (owner-only) the delete goes through and loses nothing silently
      await owner.query('DELETE FROM orbitmap.document_versions WHERE document_id = $1', [doc]);
      await owner.query('DELETE FROM orbitmap.documents WHERE id = $1', [doc]);
      const row = (await owner.query(`SELECT actor_id, diff FROM orbitmap.changes WHERE entity = 'documents' AND entity_id = $1 AND action = 'delete'`, [doc])).rows[0]!;
      expect(row['actor_id']).toBe(userOwner);
      expect((row['diff'] as Record<string, unknown>)['content']).toBe('secret body');
    });

    it('append-only tables cannot be updated or deleted by members at all, and the people list is not theirs to write', async () => {
      const column = { work_logs: 'content', document_versions: 'title', changes: 'entity', entity_codes: 'kind' };
      for (const [t, col] of Object.entries(column)) {
        await expect(b.query(`UPDATE orbitmap.${t} SET ${col} = ${col}`)).rejects.toMatchObject({ code: '42501' });
        await expect(b.query(`DELETE FROM orbitmap.${t}`)).rejects.toMatchObject({ code: '42501' });
      }
      await expect(b.query(`INSERT INTO orbitmap.users (name, email, db_role) VALUES ('x','x@x.test','x')`)).rejects.toMatchObject({
        code: '42501',
      });
    });
  });

  describe('only an active person writes', () => {
    it('a member login without a person row, or one deactivated, cannot write: not entities, not link tables, not the workspace row', async () => {
      const stranger = await db.createRole();
      const s = await db.open(stranger);
      await expect(
        s.query(`INSERT INTO orbitmap.areas (slug, name, created_by) VALUES ('nope', 'Nope', $1)`, [userA]),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('not an active OrbitMap user') });

      const leaver = await db.createRole();
      await user('Leo', leaver.name);
      const l = await db.open(leaver);
      await l.query(`INSERT INTO orbitmap.areas (slug, name) VALUES ('leo-ok', 'Leo ok')`);
      const ideaCode = code();
      await reg(a, ideaCode, 'idea');
      const ideaId = (await a.query(`INSERT INTO orbitmap.ideas (code, content) VALUES ($1, 'c') RETURNING id`, [ideaCode])).rows[0]!['id'] as string;
      await owner.query('UPDATE orbitmap.users SET deactivated_at = clock_timestamp() WHERE db_role = $1', [leaver.name]);
      await expect(l.query(`INSERT INTO orbitmap.areas (slug, name) VALUES ('leo-no', 'Leo no')`)).rejects.toMatchObject({ code: '42501' });
      await expect(l.query('INSERT INTO orbitmap.idea_areas (idea_id, area_id) VALUES ($1, $2)', [ideaId, area])).rejects.toMatchObject({ code: '42501' });
      await expect(l.query(`UPDATE orbitmap.workspace SET settings = '{"x":2}'`)).rejects.toMatchObject({ code: '42501' });
      expect((await owner.query('SELECT count(*)::int AS n FROM orbitmap.idea_areas WHERE idea_id = $1', [ideaId])).rows).toEqual([{ n: 0 }]);
    });
  });

  describe('entity codes are enforced', () => {
    beforeAll(async () => {
      await reg(a, 'mis234', 'mission');
      await a.query(`INSERT INTO orbitmap.missions (code, name) VALUES ('mis234', 'M')`);
    });

    it('a task cannot take an existing mission code', async () => {
      await expect(
        a.query(`INSERT INTO orbitmap.tasks (code, area_id, title) VALUES ('mis234', $1, 't')`, [area]),
      ).rejects.toMatchObject({ code: '23503' });
    });

    it('a row without any registry row is rejected', async () => {
      await expect(
        a.query(`INSERT INTO orbitmap.tasks (code, area_id, title) VALUES ('nor234', $1, 't')`, [area]),
      ).rejects.toMatchObject({ code: '23503' });
    });

    it('a task cannot change its code to a used one, or to an unregistered one', async () => {
      await reg(a, 'tsk234', 'task');
      await a.query(`INSERT INTO orbitmap.tasks (code, area_id, title) VALUES ('tsk234', $1, 't')`, [area]);
      await expect(a.query(`UPDATE orbitmap.tasks SET code = 'mis234' WHERE code = 'tsk234'`)).rejects.toMatchObject({ code: '23503' });
      await expect(a.query(`UPDATE orbitmap.tasks SET code = 'free23' WHERE code = 'tsk234'`)).rejects.toMatchObject({ code: '23503' });
      // a registered code of its own kind is accepted
      await reg(a, 'tsk567', 'task');
      await a.query(`UPDATE orbitmap.tasks SET code = 'tsk567' WHERE code = 'tsk234'`);
    });

    it('the kind column cannot be written, and registry rows cannot be removed', async () => {
      await reg(a, 'tsk890', 'task');
      await expect(
        a.query(`INSERT INTO orbitmap.tasks (code, kind, area_id, title) VALUES ('tsk890', 'mission', $1, 't')`, [area]),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^(428C9|42601)$/) }); // 42601 on PG13
      await expect(a.query(`DELETE FROM orbitmap.entity_codes WHERE code = 'tsk890'`)).rejects.toMatchObject({ code: '42501' });
    });
  });

  describe('the workspace row', () => {
    it('members update settings and default_area_id, never schema_version, member_role or name', async () => {
      await a.query(`UPDATE orbitmap.workspace SET settings = '{"x":1}'`);
      await a.query('UPDATE orbitmap.workspace SET default_area_id = $1', [area]);
      await expect(a.query('UPDATE orbitmap.workspace SET schema_version = 99')).rejects.toMatchObject({ code: '42501' });
      await expect(a.query(`UPDATE orbitmap.workspace SET member_role = 'postgres'`)).rejects.toMatchObject({ code: '42501' });
      await expect(a.query(`UPDATE orbitmap.workspace SET name = 'mine'`)).rejects.toMatchObject({ code: '42501' });
      expect((await owner.query('SELECT schema_version FROM orbitmap.workspace')).rows).toEqual([{ schema_version: LATEST }]);
    });

    it('a workspace update by a member is recorded; retention is owner-only', async () => {
      await owner.query('UPDATE orbitmap.workspace SET default_area_id = NULL');
      await a.query(`UPDATE orbitmap.workspace SET default_area_id = $1`, [area]);
      const wsId = (await owner.query('SELECT workspace_id FROM orbitmap.workspace')).rows[0]!['workspace_id'] as string;
      const row = (await owner.query(`SELECT actor_id, action, diff FROM orbitmap.changes WHERE entity = 'workspace' AND entity_id = $1`, [wsId])).rows.at(-1)!;
      expect(row).toMatchObject({ actor_id: userA, action: 'update' });
      expect((row['diff'] as Record<string, unknown>)['default_area_id']).toEqual({ old: null, new: area });

      await expect(a.query(`UPDATE orbitmap.workspace SET settings = '{"changes_retention_days": 0}'`)).rejects.toMatchObject({ code: '42501' });
      await a.query(`UPDATE orbitmap.workspace SET settings = '{"theme": "dark"}'`); // other keys stay free
      await owner.query(`UPDATE orbitmap.workspace SET settings = '{"changes_retention_days": 365}'`);
      await expect(a.query(`UPDATE orbitmap.workspace SET settings = '{"changes_retention_days": 1}'`)).rejects.toMatchObject({ code: '42501' });
      await expect(a.query(`UPDATE orbitmap.workspace SET settings = '{}'`)).rejects.toMatchObject({ code: '42501' });
      expect((await owner.query(`SELECT settings FROM orbitmap.workspace`)).rows).toEqual([{ settings: { changes_retention_days: 365 } }]);
      await owner.query(`UPDATE orbitmap.workspace SET settings = '{}'`);
    });
  });
});
