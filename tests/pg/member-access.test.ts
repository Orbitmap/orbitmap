/**
 * A workspace restored on another server: roles are not part of pg_dump, so the member
 * role, its grants and memberships are gone. `repairMemberAccess` must bring back exactly what a
 * fresh migration grants — that comparison is what keeps its table in step with the migrations.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkSchema } from '../../src/adapters/postgres/migrations.js';
import { inspectMemberAccess, memberAccessNotices, needsRepair, repairMemberAccess } from '../../src/adapters/postgres/member-access.js';
import { inspectAdd } from '../../src/adapters/postgres/team.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

describe.skipIf(!pgAvailable)('member access after a restore', () => {
  let ws: TeamWorkspace;
  let role: string;
  beforeEach(async () => {
    ws = await createTeamWorkspace(['Anna', 'Boris']);
    role = (await ws.owner.query('SELECT member_role FROM orbitmap.workspace')).rows[0]!['member_role'];
  });
  afterEach(() => ws?.drop());

  const rights = async (): Promise<unknown> =>
    (
      await ws.owner.query(
        `SELECT (SELECT json_agg(x ORDER BY x.relname, x.p) FROM (
                   SELECT c.relname, a.privilege_type AS p FROM pg_class c, aclexplode(c.relacl) a, pg_roles r
                    WHERE c.relnamespace = 'orbitmap'::regnamespace AND r.oid = a.grantee AND r.rolname = $1) x) AS tables,
                (SELECT json_agg(x ORDER BY x.relname, x.attname) FROM (
                   SELECT c.relname, t.attname, a.privilege_type FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid,
                          aclexplode(t.attacl) a, pg_roles r
                    WHERE c.relnamespace = 'orbitmap'::regnamespace AND r.oid = a.grantee AND r.rolname = $1) x) AS columns,
                (SELECT json_agg(x ORDER BY x.proname) FROM (
                   SELECT p.proname FROM pg_proc p, aclexplode(p.proacl) a, pg_roles r
                    WHERE p.pronamespace = 'orbitmap'::regnamespace AND r.oid = a.grantee AND r.rolname = $1) x) AS functions,
                (SELECT json_agg(a.privilege_type ORDER BY a.privilege_type) FROM pg_default_acl d, aclexplode(d.defaclacl) a, pg_roles r
                  WHERE d.defaclnamespace = 'orbitmap'::regnamespace AND r.oid = a.grantee AND r.rolname = $1) AS defaults,
                has_schema_privilege($1, 'orbitmap', 'USAGE') AS usage, has_schema_privilege($1, 'orbitmap', 'CREATE') AS may_create`,
        [role],
      )
    ).rows[0];

  it('finds the lost role, restores the same rights a migration grants, and the people work again', async () => {
    const before = await rights();
    expect(needsRepair(await inspectMemberAccess(ws.owner))).toBe(false);
    await ws.owner.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);

    const locked = await checkSchema(await ws.db.open(ws.people[0]!.role)).catch((e) => e);
    expect(locked).toMatchObject({ code: 'POSTGRES_ACCESS_DENIED' });
    expect(locked.message).toContain('orbitmap db migrate');
    await expect(inspectAdd(ws.owner, 'newcomer')).rejects.toMatchObject({ code: 'POSTGRES_MEMBER_ROLE_MISSING' });

    const lost = await inspectMemberAccess(ws.owner);
    expect(lost).toMatchObject({ roleExists: false, notMembers: ws.people.map((p) => p.role.name), noLogin: [] });
    expect(memberAccessNotices(lost)[0]).toContain('orbitmap db migrate');
    expect(await repairMemberAccess(ws.owner as never)).toEqual(lost);

    expect(await rights()).toEqual(before);
    expect(needsRepair(await inspectMemberAccess(ws.owner))).toBe(false);
    await ws.adapter(1).adapter.createArea({ name: 'Back again' });
  });

  it('sees a single missing right, a person without membership and a person without a login; leaves the removed alone', async () => {
    await ws.owner.query(`REVOKE DELETE ON orbitmap.vibes FROM "${role}"`);
    expect((await inspectMemberAccess(ws.owner)).rightsComplete).toBe(false);
    await ws.owner.query(`GRANT DELETE ON orbitmap.vibes TO "${role}"`);

    await ws.owner.query(`REVOKE "${role}" FROM ${ws.people[0]!.role.name}`);
    await ws.owner.query(`INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Gone', 'gone@example.test', 'no_such_login')`);
    expect(await inspectMemberAccess(ws.owner)).toMatchObject({
      rightsComplete: true,
      notMembers: [ws.people[0]!.role.name],
      noLogin: ['no_such_login'],
    });
    await ws.owner.query('UPDATE orbitmap.users SET deactivated_at = now() WHERE db_role = ANY($1)', [
      [ws.people[0]!.role.name, 'no_such_login'],
    ]);
    expect(await inspectMemberAccess(ws.owner)).toMatchObject({ notMembers: [], noLogin: [] });
  });

  it('an ADMIN-only membership (PG 16+, the creator of the role) is no access: found, and repaired', async (ctx) => {
    const num = Number((await ws.owner.query(`SELECT current_setting('server_version_num') AS n`)).rows[0]!['n']);
    if (num < 160000) ctx.skip();
    const person = ws.people[0]!.role;
    await ws.owner.query(`REVOKE "${role}" FROM ${person.name}`);
    await ws.owner.query(`GRANT "${role}" TO ${person.name} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
    expect((await inspectMemberAccess(ws.owner)).notMembers).toEqual([person.name]);
    await repairMemberAccess(ws.owner as never);
    expect((await inspectMemberAccess(ws.owner)).notMembers).toEqual([]);
    await ws.adapter(0).adapter.createArea({ name: 'Open again' });
  });

  it('refuses anyone but the schema owner', async () => {
    await expect(repairMemberAccess((await ws.db.open(ws.people[0]!.role)) as never)).rejects.toMatchObject({ code: 'POSTGRES_MIGRATION_FORBIDDEN' });
  });
});
