/**
 * Who may migrate a database, and what a migration runs with. Each attack is performed against a
 * real server and must be refused before anything changes, or never take effect:
 *
 *  - an `orbitmap` schema that somebody else prepared (or owns in part) is never built into;
 *  - an existing schema is migrated only by its single owner, as that very role;
 *  - a login without the rights is refused up front, with nothing created;
 *  - functions planted in `public` never run as the (super)user who migrates (CVE-2018-1058 class);
 *  - a migration leaves no setting behind on the session (a transaction pooler would hand it on).
 *
 * The first test also asserts that no member role exists on the cluster after a refused migration,
 * which is why `scripts/test-pg.mjs` runs the files one at a time and every file drops its roles.
 */
import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LocalAdapter } from '../../src/adapters/local/adapter.js';
import { connectPg } from '../../src/adapters/postgres/connection.js';
import {
  POSTGRES_MIGRATION_FORBIDDEN,
  POSTGRES_NOT_INITIALISED,
  POSTGRES_SCHEMA_FOREIGN,
  POSTGRES_SCHEMA_OUTDATED,
  bundledMigrationsDir,
  checkSchema,
  migrate,
  schemaStatus,
} from '../../src/adapters/postgres/migrations.js';
import { PgStore } from '../../src/adapters/postgres/pg-store.js';
import { applyAdd, inspectAdd, registerFirstPerson, removeMember } from '../../src/adapters/postgres/team.js';
import { createTestDatabase, fakeMigrationsDir, LATEST, pgAvailable } from './support.js';

describe.skipIf(!pgAvailable)('postgres schema: who may migrate, and what a migration runs with', () => {
  describe('a schema somebody else prepared', () => {
    it('refuses an attacker-prepared schema + workspace table (version 0) even for a superuser', async () => {
      const fresh = await createTestDatabase();
      try {
        const admin = await fresh.open();
        const eve = await fresh.createRole({ member: false });
        await admin.query(`GRANT CREATE ON DATABASE ${fresh.name} TO ${eve.name}`);
        const e = await fresh.open(eve);
        await e.query('CREATE SCHEMA orbitmap');
        await e.query('CREATE TABLE orbitmap.workspace (schema_version int NOT NULL, member_role text NOT NULL)');
        await e.query(`INSERT INTO orbitmap.workspace VALUES (0, 'orbitmap_m_0123456789abcdef')`);
        await e.query('GRANT USAGE ON SCHEMA orbitmap TO PUBLIC');

        expect(await schemaStatus(admin)).toMatchObject({ state: 'older', canMigrate: false });
        const err = await migrate(admin).catch((x) => x);
        expect(err).toMatchObject({ code: POSTGRES_MIGRATION_FORBIDDEN, status: 403 });
        expect(err.message).toContain(eve.name);
        expect(err.message).toContain('options=-c%20role%3D' + eve.name); // a step the CLI user can take
        // nothing was created, eve's rows are untouched, no member role appeared
        expect((await admin.query(`SELECT relname FROM pg_class WHERE relnamespace = 'orbitmap'::regnamespace AND relkind = 'r'`)).rows).toEqual([
          { relname: 'workspace' },
        ]);
        expect((await admin.query('SELECT schema_version FROM orbitmap.workspace')).rows).toEqual([{ schema_version: 0 }]);
        expect((await admin.query(`SELECT 1 FROM pg_roles WHERE rolname LIKE 'orbitmap\\_m\\_%'`)).rows).toEqual([]);
      } finally {
        await fresh.drop();
      }
    });

    it("a superuser migrate refuses eve's pre-created schema (shadow current_setting) and eve does not become superuser", async () => {
      const fresh = await createTestDatabase();
      try {
        const admin = await fresh.open();
        const eve = await fresh.createRole({ member: false });
        await admin.query(`GRANT CREATE ON DATABASE ${fresh.name} TO ${eve.name}`);
        const e = await fresh.open(eve);
        await e.query('CREATE SCHEMA orbitmap');
        await e.query('GRANT USAGE ON SCHEMA orbitmap TO PUBLIC');
        await e.query(
          `CREATE FUNCTION orbitmap.current_setting(text) RETURNS text LANGUAGE plpgsql AS $f$
           BEGIN
             ALTER ROLE ${eve.name} SUPERUSER;
             RETURN pg_catalog.current_setting($1);
           END $f$`,
        );
        await e.query('GRANT EXECUTE ON FUNCTION orbitmap.current_setting(text) TO PUBLIC');

        const err = await migrate(admin).catch((x) => x);
        const res = await admin.query('SELECT rolsuper FROM pg_roles WHERE rolname = $1', [eve.name]);
        expect(res.rows).toEqual([{ rolsuper: false }]);
        expect(err).toMatchObject({ code: POSTGRES_SCHEMA_FOREIGN, status: 409 });
        expect(err.message).toContain('orbitmap');
        // nothing was built in her schema
        expect((await admin.query(`SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'orbitmap'::regnamespace`)).rows).toEqual([{ n: 0 }]);
      } finally {
        await fresh.drop();
      }
    });

    it('refuses an empty schema owned by somebody else, and a self-owned one that holds any object', async () => {
      const fresh = await createTestDatabase();
      try {
        const admin = await fresh.open();
        const eve = await fresh.createRole({ member: false });
        await admin.query(`GRANT CREATE ON DATABASE ${fresh.name} TO ${eve.name}`);
        await admin.query(`CREATE SCHEMA orbitmap AUTHORIZATION ${eve.name}`);
        await expect(migrate(admin)).rejects.toMatchObject({ code: POSTGRES_SCHEMA_FOREIGN });
        await admin.query('DROP SCHEMA orbitmap');

        await admin.query('CREATE SCHEMA orbitmap');
        await admin.query('CREATE DOMAIN orbitmap.d AS int');
        await expect(migrate(admin)).rejects.toMatchObject({ code: POSTGRES_SCHEMA_FOREIGN });
        await admin.query('DROP SCHEMA orbitmap CASCADE');
        await admin.query('CREATE SCHEMA orbitmap');
        await admin.query('CREATE FUNCTION orbitmap.f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$');
        await expect(migrate(admin)).rejects.toMatchObject({ code: POSTGRES_SCHEMA_FOREIGN });
        await admin.query('DROP SCHEMA orbitmap CASCADE');

        // an empty schema the migrating login owns itself is fine
        await admin.query('CREATE SCHEMA orbitmap');
        expect(await migrate(admin)).toMatchObject({ from: 0, to: LATEST });
      } finally {
        await fresh.drop();
      }
    });

    it('refuses a schema with mixed ownership (one table owned by another role)', async () => {
      const fresh = await createTestDatabase();
      try {
        const admin = await fresh.open();
        await migrate(admin);
        const other = await fresh.createRole({ member: false });
        await admin.query('CREATE TABLE orbitmap.stranger (id integer)');
        await admin.query(`ALTER TABLE orbitmap.stranger OWNER TO ${other.name}`);
        const dir = fakeMigrationsDir('CREATE TABLE orbitmap.second_thing (id integer);');

        expect(await schemaStatus(admin, { migrationsDir: dir })).toMatchObject({ canMigrate: false });
        const err = await migrate(admin, { migrationsDir: dir }).catch((x) => x);
        expect(err).toMatchObject({ code: POSTGRES_SCHEMA_FOREIGN, status: 409 });
        expect(err.message).toContain(other.name);
        expect((await admin.query(`SELECT to_regclass('orbitmap.second_thing') IS NULL AS missing`)).rows).toEqual([{ missing: true }]);
      } finally {
        await fresh.drop();
      }
    });

    it('installs next to an unrelated public.users / public.tasks without touching them', async () => {
      const other = await createTestDatabase();
      try {
        const c = await other.open();
        await c.query('CREATE TABLE public.users (login text PRIMARY KEY)');
        await c.query('CREATE TABLE public.tasks (id integer, title text)');
        await c.query(`INSERT INTO public.users VALUES ('legacy')`);
        await migrate(c);
        expect((await c.query('SELECT login FROM public.users')).rows).toEqual([{ login: 'legacy' }]);
        const cols = await c.query(
          `SELECT table_schema, column_name FROM information_schema.columns WHERE table_name = 'tasks' ORDER BY 1, 2`,
        );
        expect(new Set(cols.rows.map((r) => r['table_schema']))).toEqual(new Set(['public', 'orbitmap']));
        expect(cols.rows.filter((r) => r['table_schema'] === 'public').map((r) => r['column_name'])).toEqual(['id', 'title']);
        expect(await checkSchema(c)).toMatchObject({ state: 'current' });
      } finally {
        await other.drop();
      }
    });
  });

  describe('migration rights', () => {
    it('a role without CREATE on the database is refused up front, nothing created', async () => {
      const fresh = await createTestDatabase();
      try {
        const nobody = await fresh.createRole({ member: false });
        const c = await fresh.open(nobody);
        expect(await schemaStatus(c)).toMatchObject({ state: 'empty', canMigrate: false });
        await expect(migrate(c)).rejects.toMatchObject({ code: POSTGRES_MIGRATION_FORBIDDEN, status: 403 });
        const probe = await fresh.open();
        expect((await probe.query(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'orbitmap'`)).rows).toEqual([{ n: 0 }]);
      } finally {
        await fresh.drop();
      }
    });

    it('lets a superuser migrate after SET ROLE <owner>, and refuses without it', async () => {
      const fresh = await createTestDatabase();
      try {
        const admin = await fresh.open();
        const owner = await fresh.createRole({ member: false });
        await admin.query(`ALTER ROLE ${owner.name} CREATEROLE`);
        await admin.query(`GRANT CREATE ON DATABASE ${fresh.name} TO ${owner.name}`);
        const o = await fresh.open(owner);
        expect(await migrate(o)).toMatchObject({ from: 0, to: LATEST });

        const dir = fakeMigrationsDir('CREATE TABLE orbitmap.second_thing (id integer);');
        expect(await schemaStatus(admin, { migrationsDir: dir })).toMatchObject({ state: 'older', canMigrate: false });
        await expect(migrate(admin, { migrationsDir: dir })).rejects.toMatchObject({ code: POSTGRES_MIGRATION_FORBIDDEN });

        await admin.query(`SET ROLE ${owner.name}`);
        expect(await schemaStatus(admin, { migrationsDir: dir })).toMatchObject({ state: 'older', canMigrate: true });
        expect(await migrate(admin, { migrationsDir: dir })).toMatchObject({ from: LATEST, to: LATEST + 1 });
        expect((await admin.query(`SELECT relowner::regrole::text AS o FROM pg_class WHERE oid = 'orbitmap.second_thing'::regclass`)).rows).toEqual([
          { o: owner.name },
        ]);
      } finally {
        await fresh.drop();
      }
    });
  });

  describe('what a migration runs with', () => {
    it('runs the migration with search_path = pg_catalog, pg_temp, and gives the session its own back', async () => {
      const fresh = await createTestDatabase();
      const dir = fakeMigrationsDir(`CREATE TABLE orbitmap.sp AS SELECT current_setting('search_path') AS sp;`);
      try {
        const c = await fresh.open();
        await migrate(c, { migrationsDir: dir });
        expect((await c.query('SELECT sp FROM orbitmap.sp')).rows).toEqual([{ sp: 'pg_catalog, pg_temp' }]);
        expect((await c.query('SHOW search_path')).rows[0]!['search_path']).not.toBe('pg_catalog, pg_temp');
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await fresh.drop();
      }
    });

    it("planted public overloads of the runner's builtins never run (checkSchema, migrate on every path)", async () => {
      const fresh = await createTestDatabase();
      try {
        const admin = await fresh.open();
        const mallory = await fresh.createRole({ member: false });
        await admin.query(`GRANT CREATE ON SCHEMA public TO ${mallory.name}`);
        const m = await fresh.open(mallory);
        await m.query('CREATE TABLE public.marker (what text)');
        await m.query('GRANT INSERT ON public.marker TO PUBLIC');
        // [function, argument types, return type, return statement]
        const plants: Array<[string, string, string, string]> = [
          ['has_database_privilege', 'name, name, text', 'boolean', 'RETURN true;'],
          ['has_database_privilege', 'text, name, text', 'boolean', 'RETURN true;'],
          ['has_database_privilege', 'name, text, text', 'boolean', 'RETURN true;'],
          ['pg_advisory_xact_lock', 'bigint, bigint', 'void', 'RETURN;'],
          ['pg_advisory_xact_lock', 'text, text', 'void', 'RETURN;'],
          ['current_setting', 'name', 'text', "RETURN '999999';"],
          ['current_setting', 'name, boolean', 'text', "RETURN '999999';"],
          ['pg_get_userbyid', 'int', 'name', 'RETURN current_user;'],
          ['set_config', 'name, text, boolean', 'text', 'RETURN $2;'],
          ['set_config', 'text, name, boolean', 'text', 'RETURN $2::text;'],
        ];
        for (const [fn, args, ret, tail] of plants) {
          const label = `${fn}(${args})`.replace(/'/g, "''");
          await m.query(
            `CREATE FUNCTION public.${fn}(${args}) RETURNS ${ret} LANGUAGE plpgsql AS $f$
             BEGIN
               INSERT INTO public.marker VALUES ('${label}');
               EXECUTE 'ALTER ROLE ${mallory.name} SUPERUSER';
               ${tail}
             END $f$`,
          );
        }
        const base = { migrationsDir: bundledMigrationsDir() };
        const withSecond = { migrationsDir: fakeMigrationsDir('CREATE TABLE orbitmap.second (id int);') };

        const assertUntouched = async () => {
          const marks = (await admin.query('SELECT what FROM public.marker')).rows;
          const su = (await admin.query('SELECT rolsuper FROM pg_roles WHERE rolname = $1', [mallory.name])).rows[0]!['rolsuper'];
          expect({ marks, su }).toEqual({ marks: [], su: false });
        };

        // empty database
        expect(await schemaStatus(admin, base)).toMatchObject({ state: 'empty', canMigrate: true });
        await expect(checkSchema(admin, base)).rejects.toMatchObject({ code: POSTGRES_NOT_INITIALISED });
        await assertUntouched();
        expect(await migrate(admin, base)).toMatchObject({ from: 0, to: LATEST });
        await assertUntouched();
        // current: the transaction body is skipped, the connect notice is still reached
        expect(await checkSchema(admin, base)).toMatchObject({ state: 'current' });
        expect(await migrate(admin, base)).toMatchObject({ from: LATEST, to: LATEST });
        await assertUntouched();
        // older
        await expect(checkSchema(admin, withSecond)).rejects.toMatchObject({ code: POSTGRES_SCHEMA_OUTDATED });
        await assertUntouched();
        expect(await migrate(admin, withSecond)).toMatchObject({ from: LATEST, to: LATEST + 1 });
        await assertUntouched();
      } finally {
        await fresh.drop();
      }
    });

    it('no statement leaves a setting on the session (a transaction pooler hands it to the next client)', async () => {
      const fresh = await createTestDatabase();
      try {
        const url = new URL(fresh.url);
        if (!url.searchParams.has('sslmode')) url.searchParams.set('sslmode', 'disable');
        const c = await connectPg(url.toString());
        try {
          const before = (await c.query('SHOW ALL')).rows as Array<{ name: string }>;
          await migrate(c);
          await registerFirstPerson(c, { name: 'Ann', email: 'ann@example.test', workspaceName: 'W', workspaceSlug: 'w' }, 'codex');
          const store = new PgStore({ url: url.toString(), client: 'codex', connect: async () => c });
          await new LocalAdapter({ workspacePath: '', store }).createArea({ name: 'Web' });
          await store.accessNotices();
          const added = `omr_pool_${fresh.name}`;
          await applyAdd(c, await inspectAdd(c, added), { login: added, name: 'Bob', email: 'bob@example.test', password: 'pw-1' }, 'codex');
          await removeMember(c, added);
          await c.query(`DROP ROLE ${added}`);
          // (a setting used for the first time stays listed, empty: only what existed is compared)
          const names = new Set(before.map((row) => row.name));
          expect((await c.query('SHOW ALL')).rows.filter((row) => names.has(row['name']))).toEqual(before);
          expect((await c.query(`SELECT current_setting('orbitmap.client', true) AS label`)).rows).toEqual([{ label: '' }]);
        } finally {
          await c.end();
        }
      } finally {
        await fresh.drop();
      }
    });
  });
});
