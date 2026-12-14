/**
 * A copy of a workspace on the same server shares the member role with the original:
 * team changes are refused in both until `db own-role` gives one of them a role of its own.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { inspectMemberAccess, memberAccessNotices, needsRepair, repairMemberAccess, takeOwnMemberRole } from '../../src/adapters/postgres/member-access.js';
import { checkSchema, migrate } from '../../src/adapters/postgres/migrations.js';
import { inspectAdd, removeMember } from '../../src/adapters/postgres/team.js';
import { connect, createTestDatabase, pgAvailable, urlFor } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

const baseUrl = process.env['ORBITMAP_TEST_DATABASE_URL']!;

describe.skipIf(!pgAvailable)('a copied database and its member role', () => {
  let ws: TeamWorkspace;
  let original: pg.Client;
  let copy: pg.Client;
  let copyName: string;
  let admin: pg.Client;
  let sharedRole: string;
  let anna: TeamWorkspace['people'][number]['role'];
  let boris: TeamWorkspace['people'][number]['role'];
  const roles: string[] = [];

  beforeEach(async () => {
    ws = await createTeamWorkspace(['Anna', 'Boris']);
    [anna, boris] = ws.people.map((p) => p.role) as [typeof anna, typeof boris];
    admin = await connect(baseUrl);
    copyName = `${ws.db.name}_copy`;
    // A template must have no open connection.
    await ws.owner.end();
    await admin.query(`CREATE DATABASE ${copyName} TEMPLATE ${ws.db.name}`);
    original = await ws.db.open();
    copy = await connect(urlFor(baseUrl, { database: copyName }));
    sharedRole = await roleOf(original);
    roles.push(sharedRole);
  });
  afterEach(async () => {
    // Both: either database may have a new role by now, and a leftover one fails security-migration.
    roles.push(await roleOf(copy), await roleOf(original));
    await copy.end();
    // Databases, then member roles, then logins: an owner that granted memberships cannot go first (PG 16).
    for (const name of [copyName, ws.db.name]) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    for (const role of roles.splice(0)) await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    await ws.drop();
    await admin.end();
  });

  const roleOf = async (client: pg.Client): Promise<string> =>
    (await client.query('SELECT member_role FROM orbitmap.workspace')).rows[0]!['member_role'];

  /** Whether `login` gets into the workspace of `database`. */
  async function opens(login: typeof anna, database: string): Promise<boolean> {
    const client = await connect(urlFor(login.url, { database }));
    try {
      await checkSchema(client);
      return true;
    } catch (err) {
      expect(err).toMatchObject({ code: 'POSTGRES_ACCESS_DENIED' });
      return false;
    } finally {
      await client.end();
    }
  }

  it('refuses team changes while shared; after own-role a removal in the copy leaves the original alone', async () => {
    for (const [client, other] of [[original, copyName], [copy, ws.db.name]] as const) {
      const access = await inspectMemberAccess(client);
      expect(access.sharedWith).toEqual([other]);
      expect(memberAccessNotices(access).join()).toContain('orbitmap db own-role');
      const refusal = { code: 'POSTGRES_MEMBER_ROLE_SHARED', details: { databases: [other] } };
      await expect(inspectAdd(client, 'newcomer')).rejects.toMatchObject(refusal);
      await expect(removeMember(client as never, boris.name)).rejects.toMatchObject(refusal);
    }
    expect(await opens(boris, ws.db.name)).toBe(true);

    const done = await takeOwnMemberRole(copy as never);
    expect(done).toMatchObject({ changed: true, previousRole: sharedRole, sharedWith: [ws.db.name], people: [anna.name, boris.name], notices: [] });
    expect(await roleOf(copy)).toBe(done.memberRole);
    for (const client of [original, copy]) {
      const access = await inspectMemberAccess(client);
      expect(access.sharedWith).toEqual([]);
      expect(needsRepair(access)).toBe(false);
    }
    // the old role opens nothing here any more, whoever is still in it
    const left = await copy.query(
      `SELECT has_schema_privilege($1, 'orbitmap', 'USAGE') AS usage,
              (SELECT count(*)::int FROM pg_default_acl d, aclexplode(d.defaclacl) a, pg_roles r WHERE r.oid = a.grantee AND r.rolname = $1) AS defaults`,
      [sharedRole],
    );
    expect(left.rows[0]).toEqual({ usage: false, defaults: 0 });

    await removeMember(copy as never, boris.name);
    expect([await opens(boris, copyName), await opens(boris, ws.db.name)]).toEqual([false, true]);
    expect([await opens(anna, copyName), await opens(anna, ws.db.name)]).toEqual([true, true]);

    expect(await takeOwnMemberRole(copy as never)).toMatchObject({ changed: false, memberRole: done.memberRole });
  });

  it('a person removed from the original after the backup gets in nowhere: not by repair, not by own-role', async () => {
    await original.query(`REVOKE "${sharedRole}" FROM ${boris.name}`);
    expect(needsRepair(await inspectMemberAccess(copy))).toBe(false);
    await repairMemberAccess(copy as never);
    expect(await opens(boris, ws.db.name)).toBe(false);

    // a dump restored without privileges: repair must not open the copy to everybody of the original
    await copy.query(`REVOKE SELECT ON ALL TABLES IN SCHEMA orbitmap FROM "${sharedRole}"`);
    await repairMemberAccess(copy as never);
    expect(await opens(anna, copyName)).toBe(false);

    const done = await takeOwnMemberRole(copy as never);
    expect(done.people).toEqual([anna.name]);
    expect(done.notices.join()).toContain(boris.name);
    expect(await opens(boris, copyName)).toBe(false);
  });

  it('refuses a role that is in use, and rolls back when rights another login granted would stay', async () => {
    await expect(takeOwnMemberRole(copy as never, { memberRole: sharedRole })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await copy.query(`GRANT SELECT ON orbitmap.users TO ${anna.name} WITH GRANT OPTION`);
    await copy.query(`SET ROLE ${anna.name}; GRANT SELECT ON orbitmap.users TO "${sharedRole}"; RESET ROLE`);
    const refused = await takeOwnMemberRole(copy as never).catch((e) => e);
    expect(refused).toMatchObject({ code: 'POSTGRES_ADMIN_REQUIRED', details: { database: copyName } });
    expect(refused.message).toContain('users');
    expect(await roleOf(copy)).toBe(sharedRole);
  });

  it('run in the original, it leaves later joiners in the copy: the copy reports them', async () => {
    await copy.query(`DELETE FROM orbitmap.users WHERE db_role = $1`, [boris.name]);
    // in through a group role, where revoking the member role itself would change nothing
    const group = `${boris.name}_group`;
    roles.push(group);
    await admin.query(`CREATE ROLE ${group}; GRANT "${sharedRole}" TO ${group}; REVOKE "${sharedRole}" FROM ${boris.name}; GRANT ${group} TO ${boris.name}`);
    await takeOwnMemberRole(original as never);
    const access = await inspectMemberAccess(copy);
    expect(access.strangers.map((s) => s.login)).toEqual([boris.name]);
    expect(memberAccessNotices(access).join()).toContain(access.strangers[0]!.revoke[0]!);
    await admin.query(access.strangers[0]!.revoke.join('\n'));
    expect((await inspectMemberAccess(copy)).strangers).toEqual([]);
    expect(await opens(boris, copyName)).toBe(false);
  });

  it('a login that may not create roles gets the SQL, CONNECT included, and finishes with --member-role', async () => {
    // An owner without CREATEROLE, in the original, where CONNECT is restricted to the member role.
    const own = anna.name;
    await admin.query(`REVOKE CONNECT ON DATABASE ${ws.db.name} FROM PUBLIC; GRANT CONNECT ON DATABASE ${ws.db.name} TO "${sharedRole}"; GRANT CONNECT ON DATABASE ${ws.db.name} TO ${own}`);
    await original.query(`DO $$ DECLARE o record; BEGIN
      ALTER SCHEMA orbitmap OWNER TO ${own}; ALTER DOMAIN orbitmap.entity_code OWNER TO ${own};
      FOR o IN SELECT c.oid::regclass AS n FROM pg_class c WHERE relnamespace = 'orbitmap'::regnamespace AND relkind = 'r' LOOP
        EXECUTE format('ALTER TABLE %s OWNER TO ${own}', o.n); END LOOP;
      FOR o IN SELECT p.oid::regprocedure AS n FROM pg_proc p WHERE pronamespace = 'orbitmap'::regnamespace LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO ${own}', o.n); END LOOP;
    END $$`);
    const client = await ws.db.open(anna);

    const refused = await takeOwnMemberRole(client as never).catch((e) => e);
    expect(refused).toMatchObject({ code: 'POSTGRES_ADMIN_REQUIRED' });
    expect(refused.details.sql).toContain('GRANT CONNECT ON DATABASE');
    expect(refused.message).toContain(`orbitmap db own-role --member-role ${refused.details.member_role}`);
    expect(await roleOf(original)).toBe(sharedRole);

    roles.push(refused.details.member_role);
    await admin.query(refused.details.sql);
    // The default privileges belong to the login that migrated, not to the present owner.
    const again = await takeOwnMemberRole(client as never, { memberRole: refused.details.member_role }).catch((e) => e);
    expect(again).toMatchObject({ code: 'POSTGRES_ADMIN_REQUIRED', details: { database: ws.db.name } });
    expect(again.message).toContain(`--member-role ${refused.details.member_role}`);
    await original.query(again.details.sql);

    const done = await takeOwnMemberRole(client as never, { memberRole: refused.details.member_role });
    expect(done).toMatchObject({ changed: true, people: [boris.name] });
    const sql = done.notices.join('\n').split('\n').filter((line) => line.startsWith('SET ROLE'));
    expect(sql).toHaveLength(1);
    await admin.query(sql[0]!);
    const connects = await admin.query(`SELECT has_database_privilege($1, $2, 'CONNECT') AS ok`, [sharedRole, ws.db.name]);
    expect(connects.rows[0]!['ok']).toBe(false);
    expect([await opens(boris, ws.db.name), await opens(boris, copyName)]).toEqual([true, true]);
  });
});

describe.skipIf(!pgAvailable)('a template copy and the CONNECT hardening', () => {
  it('keeps the member_role from the table and gets the PUBLIC-connect notice: the database ACL is not copied', async () => {
    const orig = await createTestDatabase();
    const copy = `omt_copy_${Math.random().toString(16).slice(2, 10)}`;
    const adm = await connect(baseUrl);
    try {
      const c = await connect(orig.url);
      await migrate(c);
      const role = (await c.query('SELECT member_role FROM orbitmap.workspace')).rows[0]!['member_role'] as string;
      // the operator hardened the original ...
      await c.query(`REVOKE CONNECT ON DATABASE "${orig.name}" FROM PUBLIC; GRANT CONNECT ON DATABASE "${orig.name}" TO "${role}";`);
      expect((await checkSchema(c)).notices).toEqual([]);
      await c.end();
      // ... but a new database does not inherit the database ACL
      await adm.query(`CREATE DATABASE ${copy} TEMPLATE ${orig.name}`);
      const cc = await connect(urlFor(baseUrl, { database: copy }));
      try {
        expect((await cc.query('SELECT member_role FROM orbitmap.workspace')).rows[0]!['member_role']).toBe(role);
        const status = await checkSchema(cc);
        expect(status.notices).toHaveLength(1);
        expect(status.notices[0]).toContain('FROM PUBLIC');
        expect(status.notices[0]).toContain(`TO "${role}"`);
      } finally {
        await cc.end();
      }
    } finally {
      await adm.query(`DROP DATABASE IF EXISTS ${copy} WITH (FORCE)`);
      await adm.end();
      await orig.drop();
    }
  });
});
