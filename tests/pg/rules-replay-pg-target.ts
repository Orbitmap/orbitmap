/**
 * The Postgres replay target: a fresh migrated database per case, a LocalAdapter over a PgStore
 * logged in as one registered person (ADR 0005 §9).
 *
 * Speed: the schema is migrated ONCE into a template database (with the actor person and the
 * golden area); each case is `CREATE DATABASE … TEMPLATE`, which copies the files instead of
 * replaying the migration. Logins are cluster-global, so the one login role is shared by every
 * copy (and so is the per-workspace member role the migration created).
 *
 * Seeding with chosen log timestamps/authors is TEST-ONLY and lives here: the DB triggers
 * stamp both (attribution cannot be forged), so the schema OWNER disables `work_logs_actor` for
 * the duration of the insert in that throwaway database. Nothing in src/ knows about it.
 */
import { randomBytes } from 'node:crypto';

import { LocalAdapter } from '../../src/adapters/local/adapter.js';
import { migrate } from '../../src/adapters/postgres/migrations.js';
import { PgStore } from '../../src/adapters/postgres/pg-store.js';
import {
  GOLDEN_AREA_DESCRIPTION,
  GOLDEN_AREA_NAME,
  GOLDEN_AREA_SLUG,
} from '../contract/local-harness.js';
import type { ReplayTarget, ReplayWorkspace } from '../contract/rules-replay-store.js';
import { connect, createTestDatabase, urlFor, type TestDatabase } from './support.js';
import { plainUrl } from './team-support.js';

export const PG_ACTOR_NAME = 'Anna';

const TABLE = { task: 'tasks', intent: 'intents', mission: 'missions', issue: 'issues' } as const;
const COLUMN = { task: 'task_id', intent: 'intent_id', mission: 'mission_id', issue: 'issue_id' } as const;

export interface PgReplayTarget {
  target: ReplayTarget;
  /** Drop the template database and the roles. */
  dispose(): Promise<void>;
}

export async function createPgReplayTarget(adminUrl: string): Promise<PgReplayTarget> {
  const template: TestDatabase = await createTestDatabase();
  const owner = await template.open();
  await migrate(owner);
  const login = await template.createRole();
  await owner.query('INSERT INTO orbitmap.users (name, email, db_role) VALUES ($1, $2, $3)', [
    PG_ACTOR_NAME,
    'anna@example.test',
    login.name,
  ]);
  // The golden area, created through the adapter as the person (the store stamps the creator).
  {
    const store = new PgStore({ url: plainUrl(login.url) });
    const adapter = new LocalAdapter({ workspacePath: '', store });
    await adapter.createArea({ name: GOLDEN_AREA_NAME, slug: GOLDEN_AREA_SLUG, description: GOLDEN_AREA_DESCRIPTION });
  }
  // A template must have no sessions; the PgStore's idle socket is dropped by this.
  await owner.end();
  const admin = await connect(adminUrl);
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${template.name}' AND pid <> pg_backend_pid()`,
  );
  const cases = new Set<string>();

  const target: ReplayTarget = {
    name: 'postgres',
    async open(): Promise<ReplayWorkspace> {
      const name = `omt_${randomBytes(5).toString('hex')}`;
      await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template.name}`);
      cases.add(name);
      const ownerClient = await connect(urlFor(adminUrl, { database: name }));
      const store = new PgStore({ url: plainUrl(urlFor(adminUrl, { database: name, user: login.name, password: login.password })) });
      const adapter = new LocalAdapter({ workspacePath: '', store, area: GOLDEN_AREA_SLUG });
      await store.open();
      const identity = store.identity;

      const ws: ReplayWorkspace = {
        adapter,
        store,
        identity,
        async now() {
          return (await ownerClient.query('SELECT clock_timestamp() AS now')).rows[0]!['now'] as Date;
        },
        async appendSeedLogs(target, entries) {
          const id = (
            await ownerClient.query(`SELECT id FROM orbitmap.${TABLE[target.kind]} WHERE code = $1`, [
              target.ref.slice(target.ref.indexOf('-') + 1).toLowerCase(),
            ])
          ).rows[0]?.['id'] as string | undefined;
          if (!id) throw new Error(`Replay seed: ${target.kind} ${target.ref} not found`);
          await ownerClient.query('ALTER TABLE orbitmap.work_logs DISABLE TRIGGER work_logs_actor');
          let failed = false;
          try {
            for (const e of entries) {
              const authorNumber = Number(e.author.replace('user:', ''));
              await ownerClient.query(
                `INSERT INTO orbitmap.work_logs (${COLUMN[target.kind]}, type, content, metadata, author_id, created_at)
                 VALUES ($1, $2, $3, $4::jsonb, (SELECT id FROM orbitmap.users WHERE number = $5), $6)`,
                [id, e.type, e.content, e.metadata ? JSON.stringify(e.metadata) : null, authorNumber, e.created_at],
              );
            }
          } catch (err) {
            failed = true;
            throw err;
          } finally {
            // a failed re-enable must not mask the original error
            await ownerClient.query('ALTER TABLE orbitmap.work_logs ENABLE TRIGGER work_logs_actor').catch((err) => {
              if (!failed) throw err;
            });
          }
        },
        async close() {
          cases.delete(name);
          await ownerClient.end().catch(() => {});
          await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        },
      };
      return ws;
    },
  };

  return {
    target,
    async dispose() {
      for (const name of cases) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
      await template.drop();
    },
  };
}
