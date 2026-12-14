/**
 * The team proof: ADR 0005 outcomes 3, 4 and 6, in one place.
 *
 *   - several people, one workspace — parallel claims, document patches, work logs and
 *              status changes against one database never lose or double a write;
 *   - every change names the person (database login) and the agent tool label;
 *   - the team database holds no payment, subscription or organisation data.
 *
 * People are real database logins. The team experience goes through the BUILT CLI as subprocesses
 * (fake HOME + ORBITMAP_CONFIG_HOME, never the real `~/.orbitmap`); where a race needs exact
 * control (many connections at once, a pool of free tasks) it goes through adapters, each over
 * its own connection. The scale and latency budget lives in `scale-budget.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocalAdapter } from '../../src/adapters/local/adapter.js';
import type { PgStore } from '../../src/adapters/postgres/pg-store.js';
import { buildCli, createProject, jsonOf, runCli, type CliProject, type CliRun, type CliWho } from './cli-support.js';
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

const ok = (r: CliRun): CliRun => {
  expect(r.status, r.all).toBe(0);
  return r;
};

describe.skipIf(!pgAvailable)('postgres team proof (ADR 0005 outcomes 3, 4, 6)', () => {
  let ws: TeamWorkspace;
  let project: CliProject;
  let anna: CliWho;
  let boris: CliWho;

  const create = async (who: Who, title: string, extra: object = {}): Promise<string> =>
    ((await who.adapter.createTask({ title, ...extra })) as any).data.display_number;

  /** A todo task nobody holds (every create assigns its creator, so write the record directly). */
  async function createFree(who: Who, title: string, intent: string | null = null): Promise<string> {
    return who.store.transaction('write', async () => {
      const created = await who.store.createEntity(
        'task',
        (number) => ({
          frontmatter: {
            id: crypto.randomUUID(), task_number: number, title, area: 'web', status: 'todo', priority: 'medium',
            parent_task: null, intent, mission: null, mission_position: null, orbit: null,
            assigned_agent: null, assigned_user: null, branch_name: null, delivery_status: null,
            estimated_effort: null, sort_order: 0, depends_on: [], related: [], agent_instructions: null,
            created_by: '', created_at: '', updated_at: '',
          } as never,
          content: { description: null },
        }),
        { area: 'web' },
      );
      return (created.frontmatter as unknown as { task_number: string }).task_number;
    });
  }

  /** Adapters over their own connections: `n` per person, opened up front. */
  async function crowd(perPerson: number): Promise<Array<Who & { person: number }>> {
    const out: Array<Who & { person: number }> = [];
    for (const person of [0, 1]) {
      for (let i = 0; i < perPerson; i++) {
        const who = ws.adapter(person, { store: { client: person === 0 ? 'claude-code' : 'codex' } });
        await who.store.open();
        out.push({ ...who, person });
      }
    }
    return out;
  }

  const changesAfter = async (id: number) =>
    (await ws.owner.query(`SELECT id, entity, entity_id, action, actor_id, client, diff FROM orbitmap.changes WHERE id > $1 ORDER BY id`, [id]))
      .rows as Array<{ id: string; entity: string; entity_id: string; action: string; actor_id: string; client: string | null; diff: any }>;
  const lastChangeId = async (): Promise<number> =>
    Number((await ws.owner.query(`SELECT coalesce(max(id), 0) AS id FROM orbitmap.changes`)).rows[0]!['id']);

  beforeAll(async () => {
    buildCli();
    ws = await createTeamWorkspace(['Anna', 'Boris']);
    await ws.adapter(0).adapter.createArea({ name: 'Web' });
    project = createProject('web');
    anna = { url: ws.people[0]!.url, home: project.home('anna'), agent: 'claude-code' };
    boris = { url: ws.people[1]!.url, home: project.home('boris'), agent: 'codex' };
  }, 180_000);

  afterAll(async () => {
    project?.cleanup();
    await ws?.drop();
  });

  // ── Outcome 3: several people, one workspace ────────────────────────────────────────────────

  describe('parallel work on one workspace', () => {
    it('concurrent `start` (auto-pick) from two people through the CLI never double-claims', async () => {
      const seeder = ws.adapter(0);
      await seeder.store.open();
      for (let round = 0; round < 2; round++) {
        const pool: string[] = [];
        for (let i = 0; i < 8; i++) pool.push(await createFree(seeder, `cli claim r${round} #${i}`));
        const people = [anna, boris, anna, boris, anna, boris];
        const runs = await Promise.all(people.map((who) => runCli(project, who, ['start', '--json'])));
        // The CLI plans (reads) and then starts by id, so two processes may pick the same free
        // task: the database must then let exactly one PERSON have it and refuse the other
        // cleanly (403 TASK_NOT_OWNED), never hand it to both.
        const holders = new Map<string, Set<number>>();
        let succeeded = 0;
        runs.forEach((r, i) => {
          if (r.status === 0) {
            const t = jsonOf(r).data.task;
            succeeded++;
            expect(t.status).toBe('in_progress');
            expect(t.assigned_user_id).toBe(ws.people[i % 2]!.number);
            holders.set(t.display_number, (holders.get(t.display_number) ?? new Set()).add(t.assigned_user_id));
          } else {
            expect(r.all, r.all).toContain('TASK_NOT_OWNED');
          }
        });
        expect(succeeded).toBeGreaterThanOrEqual(2);
        for (const [number, who] of holders) expect(who.size, `${number} claimed by two people`).toBe(1);
        // the trail agrees: a task went todo -> in_progress by one person only
        const moves = (
          await ws.owner.query(
            `SELECT entity_id, count(DISTINCT actor_id)::int AS people FROM orbitmap.changes
              WHERE entity = 'tasks' AND diff->'status'->>'new' = 'in_progress' GROUP BY entity_id`,
          )
        ).rows;
        for (const m of moves) expect(m['people']).toBe(1);
      }
    }, 120_000);

    it('many concurrent adapter-level auto-picks: every task claimed once, none twice', async () => {
      const seeder = ws.adapter(0);
      await seeder.store.open();
      for (let round = 0; round < 4; round++) {
        const people = await crowd(5); // 10 connections, two people
        const pool = new Set<string>();
        for (let i = 0; i < 12; i++) pool.add(await createFree(seeder, `claim race r${round} #${i}`));
        const results = await Promise.allSettled(people.map((p) => p.adapter.startTask()));
        const claimed: string[] = [];
        for (const r of results) {
          expect(r.status, r.status === 'rejected' ? String((r as any).reason?.message) : '').toBe('fulfilled');
          const data = (r as PromiseFulfilledResult<any>).value.data;
          if (data) claimed.push(data.task.display_number);
        }
        // older free tasks of previous rounds may be picked first: only uniqueness is the claim
        expect(new Set(claimed).size, claimed.join(',')).toBe(claimed.length);
        expect(claimed).toHaveLength(10);
        // the trail agrees: a todo -> in_progress change per claimed task, exactly one
        const ids = (
          await ws.owner.query(`SELECT id FROM orbitmap.tasks WHERE code = ANY($1)`, [claimed.map((n) => n.replace(/^TS-/, ''))])
        ).rows.map((row) => row['id']);
        for (const id of ids) {
          const moves = (
            await ws.owner.query(
              `SELECT count(*)::int AS n FROM orbitmap.changes WHERE entity = 'tasks' AND entity_id = $1 AND diff->'status'->>'new' = 'in_progress'`,
              [id],
            )
          ).rows[0]!['n'];
          expect(moves).toBe(1);
        }
        await Promise.all(people.map((p) => p.store.close?.()));
      }
    }, 180_000);

    it('concurrent `doc-patch` on one document: exactly one VERSION_CONFLICT, no content lost', async () => {
      const file = `${project.dir}/doc.md`;
      const { writeFileSync } = await import('node:fs');
      writeFileSync(file, '# Guide\n\nIntro.\n\n## Alpha\n\nalpha v1\n\n## Beta\n\nbeta v1\n');
      const imported = jsonOf(ok(await runCli(project, anna, ['doc-import', 'Team guide', '--type', 'guide', '--file', file, '--json'])));
      const slug: string = imported.data.slug;
      let base = 1;
      for (let round = 1; round <= 3; round++) {
        const [ra, rb] = await Promise.all([
          runCli(project, anna, ['doc-patch', slug, '--base-version', String(base), '--replace-section', '## Alpha', '--content', `alpha by anna r${round}`, '--json']),
          runCli(project, boris, ['doc-patch', slug, '--base-version', String(base), '--replace-section', '## Beta', '--content', `beta by boris r${round}`, '--json']),
        ]);
        const losers = [ra, rb].filter((r) => r.status !== 0);
        expect([ra, rb].filter((r) => r.status === 0), `${ra.all}\n${rb.all}`).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0]!.all).toContain('VERSION_CONFLICT');
        // the loser re-applies on the new version: both edits are in, nothing is lost
        const loserIsAnna = losers[0] === ra;
        ok(
          await runCli(project, loserIsAnna ? anna : boris, [
            'doc-patch', slug, '--base-version', String(base + 1),
            '--replace-section', loserIsAnna ? '## Alpha' : '## Beta',
            '--content', loserIsAnna ? `alpha by anna r${round}` : `beta by boris r${round}`, '--json',
          ]),
        );
        base += 2;
        const row = (await ws.owner.query(`SELECT version, content FROM orbitmap.documents WHERE slug = $1`, [slug])).rows[0]!;
        expect(row['version']).toBe(base);
        expect(row['content']).toContain(`alpha by anna r${round}`);
        expect(row['content']).toContain(`beta by boris r${round}`);
        expect(row['content']).toContain('Intro.');
      }
      const versions = (await ws.owner.query(`SELECT v.version FROM orbitmap.document_versions v JOIN orbitmap.documents d ON d.id = v.document_id WHERE d.slug = $1 AND v.kind = 'content' ORDER BY v.version`, [slug])).rows.map((r) => r['version']);
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7]);
    }, 120_000);

    it('concurrent `log` from both people: every entry lands, in one order by id', async () => {
      const TS = await create(ws.adapter(0), 'Busy shared task');
      const batches: Promise<CliRun>[] = [];
      for (let i = 0; i < 5; i++) {
        batches.push(runCli(project, anna, ['log', TS, `Anna ${['drafted the parser', 'wired the router', 'fixed the cache', 'tuned the query', 'wrote the docs'][i]} (step ${i})`, '--json']));
        batches.push(runCli(project, boris, ['log', TS, `Boris ${['reviewed the schema', 'checked the pager', 'profiled startup', 'audited access', 'tested rollback'][i]} (step ${i})`, '--json']));
      }
      for (const r of await Promise.all(batches)) ok(r);
      const rows = (
        await ws.owner.query(
          `SELECT l.id, l.content, l.author_id, l.client, l.created_at FROM orbitmap.work_logs l JOIN orbitmap.tasks t ON t.id = l.task_id
            WHERE t.code = $1 AND l.type = 'note' ORDER BY l.id`,
          [TS.replace(/^TS-/, '')],
        )
      ).rows;
      expect(rows).toHaveLength(10);
      for (let i = 0; i < 5; i++) {
        expect(rows.some((r) => r['content'] === `Anna ${['drafted the parser', 'wired the router', 'fixed the cache', 'tuned the query', 'wrote the docs'][i]} (step ${i})`)).toBe(true);
        expect(rows.some((r) => r['content'] === `Boris ${['reviewed the schema', 'checked the pager', 'profiled startup', 'audited access', 'tested rollback'][i]} (step ${i})`)).toBe(true);
      }
      for (const r of rows) {
        const annas = r['author_id'] === ws.people[0]!.userId;
        expect(String(r['content']).startsWith(annas ? 'Anna' : 'Boris')).toBe(true);
        expect(r['client']).toBe(annas ? 'claude-code' : 'codex');
      }
      // the database clock is read under the lock, so time never runs against the id order
      for (let i = 1; i < rows.length; i++) {
        expect(BigInt(rows[i]!['id'])).toBeGreaterThan(BigInt(rows[i - 1]!['id']));
        expect(rows[i]!['created_at'].getTime()).toBeGreaterThanOrEqual(rows[i - 1]!['created_at'].getTime());
      }
      // and what the API shows is the same order
      const shown = jsonOf(ok(await runCli(project, anna, ['task', TS, '--json'])));
      const contents = (shown.data.logs as any[]).filter((l) => l.type === 'note').map((l) => l.content);
      expect(contents).toEqual(rows.map((r) => r['content']));
    }, 120_000);

    it('status changes on different tasks of one intent while the intent is being closed: the gate holds', async () => {
      const a = ws.adapter(0, { store: { client: 'claude-code' } });
      const b = ws.adapter(1, { store: { client: 'codex' } });
      await a.store.open();
      await b.store.open();
      for (let round = 0; round < 4; round++) {
        const intent = ((await a.adapter.createIntent({ name: `Gate race ${round}`, outcome: 'ship' })) as any).data;
        const number: string = intent.display_number ?? intent.intent_number;
        // Anna holds half of the tasks, Boris the other half; every task is open
        const tasks: Array<{ ref: string; owner: Who }> = [];
        for (let i = 0; i < 6; i++) {
          const owner = i % 2 === 0 ? a : b;
          const ref = await create(owner, `gate r${round} #${i}`, { intent_id: number });
          tasks.push({ ref, owner });
        }
        const closer = ws.adapter(0, { store: { client: 'claude-code' } });
        await closer.store.open();
        const closeAttempts: Array<{ ok: boolean; code?: string }> = [];
        let closed = false;
        let finished = false;
        const closing = (async () => {
          // Keep trying until the status writes are all done, then once more: never a fixed
          // attempt count, which a slow runner could exhaust before the last task is terminal.
          for (let attempt = 0; !closed; attempt++) {
            const last = finished;
            try {
              await closer.adapter.updateIntent(number, {
                status: 'cancelled',
                logs: [{ type: 'decision', content: `Closing attempt ${attempt}: the work is moving to other plans.` }],
              });
              closed = true;
              closeAttempts.push({ ok: true });
            } catch (err) {
              closeAttempts.push({ ok: false, code: (err as any).code });
              if (last) break;
              await new Promise((r) => setTimeout(r, 5));
            }
          }
        })();
        const finishing = Promise.all(
          tasks.map(async ({ ref, owner }) => {
            await owner.adapter.updateTaskStatus(ref, 'cancelled');
          }),
        ).finally(() => {
          finished = true;
        });
        await Promise.all([closing, finishing]);

        // every refused attempt was the gate talking, never something else
        for (const attempt of closeAttempts.filter((x) => !x.ok)) expect(attempt.code).toBe('INTENT_CLOSE_OPEN_ITEMS');
        expect(closed).toBe(true);
        // and the close came AFTER the last item became terminal: no close with open items
        const closeRow = (
          await ws.owner.query(
            `SELECT c.id FROM orbitmap.changes c JOIN orbitmap.intents i ON i.id = c.entity_id
              WHERE c.entity = 'intents' AND i.code = $1 AND c.diff->'status'->>'new' = 'cancelled'`,
            [number.replace(/^IN-/, '')],
          )
        ).rows;
        expect(closeRow).toHaveLength(1);
        const lastTask = (
          await ws.owner.query(
            `SELECT max(c.id) AS id FROM orbitmap.changes c JOIN orbitmap.tasks t ON t.id = c.entity_id
              WHERE c.entity = 'tasks' AND t.intent_id = (SELECT id FROM orbitmap.intents WHERE code = $1)
                AND c.diff->'status'->>'new' = 'cancelled'`,
            [number.replace(/^IN-/, '')],
          )
        ).rows[0]!['id'];
        expect(BigInt(closeRow[0]!['id'])).toBeGreaterThan(BigInt(lastTask));
        const open = (
          await ws.owner.query(
            `SELECT count(*)::int AS n FROM orbitmap.tasks t JOIN orbitmap.intents i ON i.id = t.intent_id
              WHERE i.code = $1 AND t.status NOT IN ('done','cancelled')`,
            [number.replace(/^IN-/, '')],
          )
        ).rows[0]!['n'];
        expect(open).toBe(0);
      }
    }, 120_000);

    it('creating a task into an intent while it is closed: the close is never granted over an open item', async () => {
      const a = ws.adapter(0);
      const b = ws.adapter(1);
      await a.store.open();
      await b.store.open();
      const intent = ((await a.adapter.createIntent({ name: 'Close vs create', outcome: 'x' })) as any).data;
      const number: string = intent.display_number ?? intent.intent_number;
      const [closeResult, createResult] = await Promise.allSettled([
        a.adapter.updateIntent(number, {
          status: 'cancelled',
          logs: [{ type: 'decision', content: 'Closing: not needed any more, nothing is open.' }],
        }),
        b.adapter.createTask({ title: 'Late arrival', intent_id: number }),
      ]);
      const taskCreated = createResult.status === 'fulfilled';
      const intentClosed = closeResult.status === 'fulfilled';
      if (!intentClosed) expect((closeResult as PromiseRejectedResult).reason.code).toBe('INTENT_CLOSE_OPEN_ITEMS');
      // Whoever ran first wins: an open task refuses the close, a closed intent refuses the task.
      expect(taskCreated && intentClosed).toBe(false);
      if (!taskCreated) expect((createResult as PromiseRejectedResult).reason.code).toBe('INTENT_CLOSED');
    });
  });

  // ── Outcome 4: attribution ──────────────────────────────────────────────────────────────────

  describe('every change names the person and the agent tool', () => {
    it('create, status, log, document, intent and link changes carry the actor and the label of whoever made them', async () => {
      const seen = new Set<string>();
      /** Run `act` as `who` and demand that every changes row it produced is theirs. */
      async function attributed(index: 0 | 1, label: string, act: () => Promise<unknown>, minRows = 1): Promise<void> {
        const before = await lastChangeId();
        await act();
        const rows = await changesAfter(before);
        expect(rows.length).toBeGreaterThanOrEqual(minRows);
        for (const row of rows) {
          expect({ actor: row.actor_id, client: row.client, entity: row.entity }).toEqual({
            actor: ws.people[index]!.userId, client: label, entity: row.entity,
          });
          seen.add(`${row.entity}:${row.action}`);
        }
      }
      const annaAd = ws.adapter(0, { store: { client: 'claude-code' } });
      const borisAd = ws.adapter(1, { store: { client: 'codex' } });
      await annaAd.store.open();
      await borisAd.store.open();

      let ts = '';
      await attributed(0, 'claude-code', async () => {
        ts = jsonOf(ok(await runCli(project, anna, ['create', 'Attributed task', '--json']))).data.display_number;
      });
      await attributed(0, 'claude-code', async () => ok(await runCli(project, anna, ['start', ts, '--json'])));
      // a log line is not a `changes` row (it is its own trail, checked below): 0 rows is right
      await attributed(0, 'claude-code', async () =>
        ok(await runCli(project, anna, ['log', ts, 'Anna wrote the first version of this.', '--json'])),
      0);
      await attributed(1, 'codex', async () =>
        ok(await runCli(project, boris, ['log', ts, 'Boris reviewed that first version.', '--json'])),
      0);
      await attributed(0, 'claude-code', async () =>
        ok(await runCli(project, anna, ['task', 'update', ts, '--title', 'Attributed task, renamed', '--json'])),
      );
      await attributed(0, 'claude-code', async () =>
        ok(await runCli(project, anna, ['status', ts, 'in_review', '--json'])),
      );
      // work logs are not in `changes` (they ARE the trail): author and label sit on the row
      const logs = (
        await ws.owner.query(
          `SELECT author_id, client, content FROM orbitmap.work_logs l JOIN orbitmap.tasks t ON t.id = l.task_id WHERE t.code = $1`,
          [ts.replace(/^TS-/, '')],
        )
      ).rows;
      expect(logs.length).toBeGreaterThanOrEqual(4);
      for (const l of logs) {
        const byBoris = String(l['content']).startsWith('Boris');
        expect(l['author_id']).toBe(ws.people[byBoris ? 1 : 0]!.userId);
        expect(l['client']).toBe(byBoris ? 'codex' : 'claude-code');
      }

      // documents: import, patch (a new version), metadata
      const { writeFileSync } = await import('node:fs');
      const file = `${project.dir}/attrib.md`;
      writeFileSync(file, '# Notes\n\n## One\n\nfirst\n');
      let slug = '';
      await attributed(1, 'codex', async () => {
        slug = jsonOf(ok(await runCli(project, boris, ['doc-import', 'Attribution notes', '--type', 'guide', '--file', file, '--json']))).data.slug;
      });
      await attributed(0, 'claude-code', async () =>
        ok(await runCli(project, anna, ['doc-patch', slug, '--base-version', '1', '--replace-section', '## One', '--content', 'second', '--json'])),
      );
      const versions = (
        await ws.owner.query(`SELECT v.version, v.author_id, v.client FROM orbitmap.document_versions v JOIN orbitmap.documents d ON d.id = v.document_id WHERE d.slug = $1 ORDER BY v.id`, [slug])
      ).rows;
      expect(versions).toEqual([
        { version: 1, author_id: ws.people[1]!.userId, client: 'codex' },
        { version: 2, author_id: ws.people[0]!.userId, client: 'claude-code' },
      ]);

      // intents (+ their area links), and links between tasks
      let intent = '';
      await attributed(0, 'claude-code', async () => {
        intent = ((await annaAd.adapter.createIntent({ name: 'Attributed intent', outcome: 'x', area_ids: ['web'] })) as any).data
          .display_number;
      });
      await attributed(1, 'codex', async () => ok(await runCli(project, boris, ['intent', 'link', intent, '--type', 'task', '--id', ts, '--json'])));
      const other = await create(borisAd, 'Dependency target');
      await attributed(0, 'claude-code', async () => {
        await annaAd.adapter.addTaskDependency(ts, { target_task_id: other, type: 'depends_on' });
      });
      await attributed(1, 'codex', async () => {
        await borisAd.adapter.removeTaskDependency(ts, other, 'depends_on');
      });

      // the families of change the brief names are all present
      for (const key of [
        'tasks:insert', 'tasks:update', 'documents:insert', 'documents:update', 'intents:insert',
        'intent_areas:insert', 'task_relationships:insert', 'task_relationships:delete',
      ]) {
        expect([...seen], key).toContain(key);
      }
    }, 180_000);

    it('team add / remove are recorded with the login that ran them and the agent tool', async () => {
      // The owner login is no registered person in this fixture (an administrator running SQL):
      // there is no actor to name, so the trail keeps the login.
      const before = await lastChangeId();
      const ownerWho: CliWho = { url: ws.db.url, home: project.home('owner'), agent: 'codex' };
      const login = `omr_team_${Math.random().toString(36).slice(2, 8)}`;
      const add = ['team', 'add', login, '--name', 'Cleo', '--email', 'cleo@example.test', '--password-prompt', '--json'];
      ok(await runCli(project, ownerWho, add, {}, 'Cleo-test-password-1\n'));
      try {
        expect(JSON.stringify(jsonOf(ok(await runCli(project, ownerWho, ['team', 'list', '--json']))))).toContain('Cleo');
        ok(await runCli(project, ownerWho, ['team', 'remove', login, '--json']));
        const person = (await ws.owner.query(`SELECT name, deactivated_at FROM orbitmap.users WHERE db_role = $1`, [login])).rows[0]!;
        expect(person['name']).toBe('Cleo');
        expect(person['deactivated_at']).not.toBeNull();
        const recorded = (
          await ws.owner.query(
            `SELECT action, actor_id, client, diff ->> 'by_login' = session_user AS by_owner, diff ? 'deactivated_at' AS removed
               FROM orbitmap.changes WHERE id > $1 AND entity = 'users' ORDER BY id`,
            [before],
          )
        ).rows;
        expect(recorded).toEqual([
          { action: 'insert', actor_id: null, client: 'codex', by_owner: true, removed: false },
          { action: 'update', actor_id: null, client: 'codex', by_owner: true, removed: true },
        ]);
      } finally {
        await ws.owner.query(`DROP ROLE IF EXISTS "${login}"`).catch(() => {});
      }
    }, 60_000);
  });

  // ── Outcome 6: nothing commercial in a team database ───────────────────────────────────────

  describe('no payment, subscription or organisation data', () => {
    /** Names that would mean billing or tenancy. */
    const FORBIDDEN = /billing|subscription|payment|invoice|plan|organisation|organization|account|stripe/i;
    /**
     * Allow-list: `plan` is the intent's planning notes (the cloud's intent `plan` field, the
     * Markdown plan of the work — not a pricing plan). Nothing else is allowed.
     */
    const ALLOWED = new Set(['intents.plan']);

    it('no table or column of the orbitmap schema is named after billing, subscriptions or organisations', async () => {
      const columns = (
        await ws.owner.query(
          `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'orbitmap' ORDER BY 1, 2`,
        )
      ).rows as Array<{ table_name: string; column_name: string }>;
      const tables = (
        await ws.owner.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'orbitmap'`)
      ).rows as Array<{ table_name: string }>;
      expect(tables.length).toBeGreaterThan(10);
      const hits = [
        ...tables.filter((t) => FORBIDDEN.test(t.table_name)).map((t) => t.table_name),
        ...columns.filter((c) => FORBIDDEN.test(c.table_name) || FORBIDDEN.test(c.column_name)).map((c) => `${c.table_name}.${c.column_name}`),
      ].filter((name) => !ALLOWED.has(name));
      expect(hits).toEqual([]);
      // the allow-list is not stale: its entry really exists
      expect(columns.some((c) => `${c.table_name}.${c.column_name}` === 'intents.plan')).toBe(true);
    });

    it('nothing outside the orbitmap schema is created either, and no function or enum is named that way', async () => {
      const objects = (
        await ws.owner.query(
          `SELECT n.nspname AS schema, c.relname AS name
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind IN ('r','v','m','f','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'`,
        )
      ).rows as Array<{ schema: string; name: string }>;
      expect(objects.filter((o) => o.schema !== 'orbitmap')).toEqual([]);
      const functions = (
        await ws.owner.query(
          `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'orbitmap'`,
        )
      ).rows as Array<{ proname: string }>;
      expect(functions.filter((f) => FORBIDDEN.test(f.proname))).toEqual([]);
    });
  });
});
