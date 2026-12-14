/**
 * Who reaches a workspace: the per-database member role, strangers on the same server, the API
 * roles a hosted Postgres hands everything to, the CONNECT hardening OrbitMap only ever suggests,
 * and the bootstrap of the member role by a database administrator. Each case runs against a real
 * server and must be refused (or stay closed) as stated.
 */
import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  POSTGRES_ACCESS_DENIED,
  POSTGRES_MEMBER_ROLE_EXISTS,
  POSTGRES_ROLE_BOOTSTRAP_REQUIRED,
  checkSchema,
  migrate,
  schemaStatus,
} from '../../src/adapters/postgres/migrations.js';
import { connect, createTestDatabase, fakeMigrationsDir, LATEST, pgAvailable, type LoginRole, type TestDatabase, urlFor } from './support.js';
import type pg from 'pg';

const base = process.env['ORBITMAP_TEST_DATABASE_URL'];

const memberRoleOf = async (c: pg.Client): Promise<string> =>
  (await c.query('SELECT member_role FROM orbitmap.workspace')).rows[0]!['member_role'] as string;

describe.skipIf(!pgAvailable)('postgres schema: who reaches a workspace', () => {
  let db: TestDatabase;
  let owner: pg.Client;
  let roleA: LoginRole;
  let a: pg.Client;

  beforeAll(async () => {
    db = await createTestDatabase();
    owner = await db.open();
    await migrate(owner);
    roleA = await db.createRole();
    await owner.query('INSERT INTO orbitmap.users (name, email, db_role) VALUES ($1, $2, $3)', ['Anna', 'anna@example.test', roleA.name]);
    a = await db.open(roleA);
  });
  afterAll(async () => {
    await db?.drop();
  });

  describe('members and strangers', () => {
    it('a member of workspace A cannot reach workspace B on the same cluster, and both can add members', async () => {
      const other = await createTestDatabase();
      try {
        const o = await other.open();
        await migrate(o);
        const roleInB = await other.createRole(); // each database has its own member role
        expect(await memberRoleOf(o)).not.toBe(await memberRoleOf(owner));
        await o.query(`INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Zed', 'zed@example.test', $1)`, [roleInB.name]);

        // CONNECT is not touched by migrate (it could lock other apps out). She can connect to
        // B's database, but has no USAGE on B's schema, hence cannot read B's users
        const sneaky = await connect(urlFor(roleA.url, { database: other.name }));
        try {
          await expect(sneaky.query('SELECT * FROM orbitmap.users')).rejects.toMatchObject({ code: '42501' });
        } finally {
          await sneaky.end();
        }
        // and B's person cannot read A's users either
        const inB = await connect(roleInB.url);
        try {
          await expect(inB.query('SELECT 1')).resolves.toBeTruthy();
        } finally {
          await inB.end();
        }
        const inA = await connect(urlFor(roleInB.url, { database: db.name }));
        try {
          await expect(inA.query('SELECT * FROM orbitmap.users')).rejects.toMatchObject({ code: '42501' });
        } finally {
          await inA.end();
        }
      } finally {
        await other.drop();
      }
    });

    it('members have no CREATE on schema orbitmap', async () => {
      await expect(a.query('CREATE TABLE orbitmap.evil (x int)')).rejects.toMatchObject({ code: '42501' });
      await expect(a.query('CREATE FUNCTION orbitmap.evil() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$')).rejects.toMatchObject({
        code: '42501',
      });
    });

    it('a non-member who CAN connect is refused on every table, and told so with a clear, coded error', async () => {
      const fresh = await createTestDatabase();
      try {
        const c = await fresh.open();
        await migrate(c);
        const stranger = await fresh.createRole({ member: false });
        const s = await fresh.open(stranger); // CONNECT is open to PUBLIC here
        const tables = (await c.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'orbitmap'`)).rows.map((r) => r['tablename'] as string);
        expect(tables.length).toBeGreaterThan(15);
        for (const t of tables) {
          await expect(s.query(`SELECT * FROM orbitmap.${t}`), t).rejects.toMatchObject({ code: '42501' });
        }
        // the raw 42501 becomes a clear, coded error
        const err = await schemaStatus(s).catch((e) => e);
        expect(err).toMatchObject({ code: POSTGRES_ACCESS_DENIED, status: 403 });
        expect(err.message).not.toContain('permission denied');
        await expect(checkSchema(s)).rejects.toMatchObject({ code: POSTGRES_ACCESS_DENIED });
      } finally {
        await fresh.drop();
      }
    });
  });

  describe('API roles of a hosted Postgres', () => {
    it('anon / authenticated / service_role reach nothing: not the schema, not a table, not what a later migration creates', async () => {
      const fresh = await createTestDatabase();
      const dir = fakeMigrationsDir(
        `CREATE TABLE orbitmap.later (id integer);
         CREATE FUNCTION orbitmap.later_fn() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;`,
      );
      const made: string[] = [];
      try {
        const c = await fresh.open();
        for (const r of ['anon', 'authenticated', 'service_role']) {
          if (!(await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [r])).rowCount) {
            await c.query(`CREATE ROLE ${r} NOLOGIN`);
            made.push(r);
          }
        }
        // Supabase-style default privileges for everything the migrating owner creates
        for (const kind of ['SCHEMAS', 'TABLES', 'FUNCTIONS', 'SEQUENCES']) {
          await c.query(`ALTER DEFAULT PRIVILEGES GRANT ALL ON ${kind} TO anon, authenticated, service_role`);
        }
        await migrate(c);
        const schema = await c.query(
          `SELECT has_schema_privilege('anon', 'orbitmap', 'USAGE') AS anon,
                  has_schema_privilege('authenticated', 'orbitmap', 'USAGE') AS auth,
                  has_table_privilege('anon', 'orbitmap.users', 'SELECT') AS anon_users,
                  has_schema_privilege('public', 'orbitmap', 'USAGE') AS pub`,
        );
        expect(schema.rows[0]).toEqual({ anon: false, auth: false, anon_users: false, pub: false });

        await migrate(c, { migrationsDir: dir });
        const member = await memberRoleOf(c);
        const q = async (grantee: string) =>
          (
            await c.query(
              `SELECT has_table_privilege($1, 'orbitmap.later', 'SELECT') AS sel,
                      has_table_privilege($1, 'orbitmap.later', 'INSERT') AS ins,
                      has_table_privilege($1, 'orbitmap.later', 'UPDATE') AS upd,
                      has_table_privilege($1, 'orbitmap.later', 'DELETE') AS del,
                      has_function_privilege($1, 'orbitmap.later_fn()', 'EXECUTE') AS fn`,
              [grantee],
            )
          ).rows[0];
        const closed = { sel: false, ins: false, upd: false, del: false, fn: false };
        expect(await q('public')).toEqual(closed);
        for (const r of ['anon', 'authenticated', 'service_role']) expect(await q(r), r).toEqual(closed);
        expect(await q(member)).toMatchObject({ sel: true, ins: true, upd: true, del: false });
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await fresh.drop();
        const adm = await connect(base!);
        for (const r of made) await adm.query(`DROP ROLE IF EXISTS ${r}`).catch(() => {});
        await adm.end();
      }
    });
  });

  describe('CONNECT is never revoked automatically', () => {
    it('leaves PUBLIC CONNECT alone, returns the SQL as a notice every time, and goes quiet once the operator ran it', async () => {
      const fresh = await createTestDatabase();
      try {
        const c = await fresh.open();
        const first = await migrate(c);
        expect((await c.query(`SELECT has_database_privilege('public', current_database(), 'CONNECT') AS pub`)).rows).toEqual([{ pub: true }]);
        const member = await memberRoleOf(c);
        expect(first.notices).toHaveLength(1);
        expect(first.notices[0]).toContain(`REVOKE CONNECT ON DATABASE "${fresh.name}" FROM PUBLIC;`);
        expect(first.notices[0]).toContain(`GRANT CONNECT ON DATABASE "${fresh.name}" TO "${member}";`);
        // again on a no-op run, and from checkSchema
        expect((await migrate(c)).notices).toHaveLength(1);
        expect((await checkSchema(c)).notices).toHaveLength(1);

        await c.query(`REVOKE CONNECT ON DATABASE "${fresh.name}" FROM PUBLIC; GRANT CONNECT ON DATABASE "${fresh.name}" TO "${member}";`);
        expect((await migrate(c)).notices).toEqual([]);
        expect((await checkSchema(c)).notices).toEqual([]);
      } finally {
        await fresh.drop();
      }
    });
  });

  describe('the member role', () => {
    it('without CREATEROLE: fails before changing anything with the DBA SQL; a CREATEROLE non-superuser DBA runs it, then the migration works', async () => {
      const fresh = await createTestDatabase();
      let bootstrapped: string | undefined;
      try {
        const admin = await fresh.open();
        // the DBA of a hosted Postgres (RDS, Neon, Supabase): CREATEROLE, not a superuser. On
        // PostgreSQL 16+ it gets an ADMIN-only membership in the role it creates, which must not count.
        const dba = await fresh.createRole({ member: false });
        await admin.query(`ALTER ROLE ${dba.name} CREATEROLE`);
        const dev = await fresh.createRole({ member: false }); // LOGIN, no CREATEROLE
        await admin.query(`GRANT CREATE ON DATABASE ${fresh.name} TO ${dev.name}`);
        const c = await fresh.open(dev);
        expect(await schemaStatus(c)).toMatchObject({ state: 'empty', canMigrate: true });

        const err = await migrate(c).catch((e) => e);
        expect(err).toMatchObject({ code: POSTGRES_ROLE_BOOTSTRAP_REQUIRED, status: 403 });
        const memberRole = (err.details as { member_role: string }).member_role;
        bootstrapped = memberRole;
        expect(memberRole).toMatch(/^orbitmap_m_[0-9a-f]{16}$/);
        expect(err.message).toContain(`CREATE ROLE "${memberRole}" NOLOGIN;`);
        expect(err.message).toContain(`GRANT "${memberRole}" TO "${dev.name}" WITH ADMIN OPTION;`);
        expect(err.message).not.toContain('workspace owner');
        expect((await admin.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'orbitmap'`)).rows).toEqual([{ n: 0 }]);
        expect((await admin.query('SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1', [memberRole])).rows).toEqual([{ n: 0 }]);

        // the DBA runs exactly the SQL in the message, as itself
        await (await fresh.open(dba)).query((err.details as { sql: string }).sql);
        // the DBA's role name is passed back in (a random name could not be re-derived)
        const done = await migrate(c, { memberRole });
        expect(done).toMatchObject({ from: 0, to: LATEST });
        expect((await c.query('SELECT member_role FROM orbitmap.workspace')).rows).toEqual([{ member_role: memberRole }]);
        // CONNECT is never restricted automatically: the notice carries the SQL
        expect(done.notices).toHaveLength(1);
        expect(done.notices[0]).toContain(`REVOKE CONNECT ON DATABASE "${fresh.name}" FROM PUBLIC;`);
        expect(done.notices[0]).toContain(`GRANT CONNECT ON DATABASE "${fresh.name}" TO "${memberRole}";`);

        // canMigrate follows real rights: the schema's owner yes, another CREATE-on-database role no
        expect(await schemaStatus(c)).toMatchObject({ state: 'current', canMigrate: true });
        const intruder = await fresh.createRole({ member: false });
        await admin.query(`GRANT CREATE ON DATABASE ${fresh.name} TO ${intruder.name}`);
        const i = await fresh.open(intruder);
        const st = await schemaStatus(i).catch((e) => e);
        expect(st).toMatchObject({ code: POSTGRES_ACCESS_DENIED }); // not even a member
      } finally {
        // the DBA's grantor entries would keep the member role (and so the DBA) from being dropped
        if (bootstrapped) {
          const admin = await connect(fresh.url);
          try {
            if ((await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [bootstrapped])).rowCount) {
              await admin.query(`DROP OWNED BY "${bootstrapped}"`);
              await admin.query(`DROP ROLE "${bootstrapped}"`);
            }
          } finally {
            await admin.end();
          }
        }
        await fresh.drop();
      }
    });

    it('a database dropped and recreated under the same name gets a different member role', async () => {
      if (!base) throw new Error('no database');
      const name = `omt_same_${Math.random().toString(16).slice(2, 10)}`;
      const adm = await connect(base);
      const roles: string[] = [];
      try {
        const url = urlFor(base, { database: name });
        const read = async () => {
          await adm.query(`CREATE DATABASE ${name}`);
          const c = await connect(url);
          try {
            await migrate(c);
            roles.push(await memberRoleOf(c));
          } finally {
            await c.end();
          }
          await adm.query(`DROP DATABASE ${name} WITH (FORCE)`);
        };
        await read();
        await read();
        expect(roles[0]).toMatch(/^orbitmap_m_[0-9a-f]{16}$/);
        expect(roles[1]).toMatch(/^orbitmap_m_[0-9a-f]{16}$/);
        expect(roles[0]).not.toBe(roles[1]);
      } finally {
        await adm.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        for (const r of roles) await adm.query(`DROP ROLE IF EXISTS "${r}"`);
        await adm.end();
      }
    });

    it('refuses a bootstrapped member role that already has members, and one that is not NOLOGIN', async () => {
      const fresh = await createTestDatabase();
      const names: string[] = [];
      try {
        const c = await fresh.open();
        const used = `orbitmap_m_${'a'.repeat(16)}`;
        const login = `orbitmap_m_${'b'.repeat(16)}`;
        const guest = await fresh.createRole({ member: false });
        names.push(used, login);
        await c.query(`CREATE ROLE "${used}" NOLOGIN`);
        await c.query(`GRANT "${used}" TO ${guest.name}`);
        await expect(migrate(c, { memberRole: used })).rejects.toMatchObject({ code: POSTGRES_MEMBER_ROLE_EXISTS });
        await c.query(`CREATE ROLE "${login}" LOGIN`);
        await expect(migrate(c, { memberRole: login })).rejects.toMatchObject({ code: POSTGRES_MEMBER_ROLE_EXISTS });
        expect((await c.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'orbitmap'`)).rows).toEqual([{ n: 0 }]);
      } finally {
        await fresh.drop();
        const adm = await connect(base!);
        for (const r of names) await adm.query(`DROP ROLE IF EXISTS "${r}"`);
        await adm.end();
      }
    });
  });
});
