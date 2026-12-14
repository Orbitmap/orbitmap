/**
 * `team add` / `team remove` against hostile input and lingering access: bound parameters for the
 * people row, SQL shown to an administrator that is safe whatever `standard_conforming_strings`
 * says, no clear passwords, the workspace owner can never be removed, and a removal is never
 * reported while access remains.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/adapters/postgres/migrations.js';
import {
  applyAdd,
  findPerson,
  inspectAdd,
  removeMember,
} from '../../src/adapters/postgres/team.js';
import { connect, createTestDatabase, pgAvailable, urlFor, type TestDatabase } from './support.js';
import type pg from 'pg';

const rand = () => randomBytes(4).toString('hex');
const failure = (call: Promise<unknown>): Promise<Record<string, any>> =>
  call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (err: unknown) => err as Record<string, any>,
  );

describe.skipIf(!pgAvailable)('team add / remove: injection, passwords, owner and lingering access', () => {
  let db: TestDatabase;
  let owner: pg.Client;
  let ownerLogin: string;
  const extraRoles: string[] = [];
  const baseUrl = process.env['ORBITMAP_TEST_DATABASE_URL']!;

  beforeAll(async () => {
    db = await createTestDatabase();
    // Every new session of this database parses string literals the old way. PostgreSQL 19 removed
    // the setting (always on): there the SQL is checked under the only parsing that exists.
    const admin = await connect(baseUrl);
    const version = Number((await admin.query(`SELECT current_setting('server_version_num') AS n`)).rows[0]!['n']);
    const legacyStrings = version < 190000;
    if (legacyStrings) await admin.query(`ALTER DATABASE ${db.name} SET standard_conforming_strings = off`);
    await admin.end();
    owner = await db.open();
    expect((await owner.query('SHOW standard_conforming_strings')).rows[0]!['standard_conforming_strings']).toBe(legacyStrings ? 'off' : 'on');
    await migrate(owner);
    ownerLogin = (await owner.query('SELECT session_user::text AS u')).rows[0]!['u'];
    await owner.query("INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Owner', 'owner@example.test', session_user::text)");
  });
  afterAll(async () => {
    await db?.drop();
    const admin = await connect(baseUrl);
    for (const r of extraRoles) await admin.query(`DROP ROLE IF EXISTS ${r}`);
    await admin.end();
  });

  it('registers a person whose name is an injection attempt, even with standard_conforming_strings=off', async () => {
    const login = `tr_inj_${rand()}`;
    extraRoles.push(login);
    const name = "x\\'); SELECT 1; --";
    const state = await inspectAdd(owner, login);
    await applyAdd(owner, state, { login, name, email: `${login}@example.test`, password: `pw-${rand()}` });
    const row = (await owner.query('SELECT name FROM orbitmap.users WHERE db_role = $1', [login])).rows[0]!;
    expect(row['name']).toBe(name);
  });

  it('prints admin SQL whose literals survive standard_conforming_strings=off', async () => {
    const member = await db.createRole(); // a member: may not create roles or write people
    const memberConn = await db.open(member);
    const login = `tr_adm_${rand()}`;
    const name = "x\\'); SELECT 1; --";
    const state = await inspectAdd(memberConn, login);
    const err = await failure(applyAdd(memberConn, state, { login, name, email: `${login}@example.test`, password: 'pw-secret-1' }));
    expect(err.code).toBe('POSTGRES_ADMIN_REQUIRED');
    const sql = String(err.details.sql);
    expect(sql).not.toContain('pw-secret-1');
    const insert = sql.split('\n').find((line) => line.startsWith('INSERT INTO'))!;
    // run exactly what the administrator would, in a session that has the setting off
    await owner.query(insert);
    expect((await owner.query('SELECT name FROM orbitmap.users WHERE db_role = $1', [login])).rows[0]!['name']).toBe(name);
  });

  it('never sends a clear password: non-ASCII is refused before anything changes', async () => {
    const login = `tr_pw_${rand()}`;
    extraRoles.push(login);
    const state = await inspectAdd(owner, login);
    const err = await failure(applyAdd(owner, state, { login, name: 'Pw', email: `${login}@example.test`, password: 'pässwörd' }));
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(String(err.message)).not.toContain('pässwörd');
    expect((await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [login])).rowCount).toBe(0);
  });

  it('refuses to remove the workspace owner, and tells an ordinary member who removes themselves something else', async () => {
    const superLogin = `tr_su_${rand()}`;
    const superPw = `pw${rand()}`;
    extraRoles.push(superLogin);
    const admin = await connect(baseUrl);
    await admin.query(`CREATE ROLE ${superLogin} SUPERUSER LOGIN PASSWORD '${superPw}'`);
    await admin.end();
    await owner.query("INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Super', 'super@example.test', $1)", [superLogin]);
    const superConn = await connect(urlFor(db.url, { user: superLogin, password: superPw }));
    try {
      const err = await failure(removeMember(superConn, ownerLogin));
      expect(err.code).toBe('POSTGRES_MEMBER_REMOVE_OWNER');
      const still = (await owner.query('SELECT rolcanlogin FROM pg_roles WHERE rolname = $1', [ownerLogin])).rows[0]!;
      expect(still['rolcanlogin']).toBe(true);
      expect((await owner.query('SELECT deactivated_at FROM orbitmap.users WHERE db_role = $1', [ownerLogin])).rows[0]!['deactivated_at']).toBeNull();
    } finally {
      await superConn.end();
    }

    // a plain member removing themselves: generic wording, not the owner's
    const member = await db.createRole();
    await owner.query("INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Mia', 'mia@example.test', $1)", [member.name]);
    const memberConn = await db.open(member);
    const self = await failure(removeMember(memberConn, member.name));
    expect(self.code).toBe('POSTGRES_MEMBER_REMOVE_SELF');
    expect(String(self.message)).not.toContain('owns the workspace');
    expect(String(self.message)).toContain('Ask another person');
  });

  async function addedPerson(prefix: string): Promise<{ login: string; password: string }> {
    const login = `${prefix}_${rand()}`;
    const password = `pw-${rand()}`;
    extraRoles.push(login);
    await applyAdd(owner, await inspectAdd(owner, login), { login, name: login, email: `${login}@example.test`, password });
    return { login, password };
  }

  it('removal closes this workspace only; --disable-login is the server-wide choice', async () => {
    const kept = await addedPerson('tr_keep');
    const elsewhere = await connect(urlFor(baseUrl, { user: kept.login, password: kept.password }));
    const here = await connect(urlFor(db.url, { user: kept.login, password: kept.password }));
    try {
      expect(await removeMember(owner, kept.login)).toMatchObject({ login_disabled: false, sessions_terminated: 1 });
      await expect(here.query('SELECT 1')).rejects.toBeTruthy();
      expect((await elsewhere.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
      const again = await connect(urlFor(db.url, { user: kept.login, password: kept.password }));
      await expect(again.query('SELECT 1 FROM orbitmap.tasks')).rejects.toMatchObject({ code: '42501' });
      await again.end();
    } finally {
      await elsewhere.end();
      await here.end().catch(() => undefined);
    }
    const off = await addedPerson('tr_off');
    expect(await removeMember(owner, off.login, { disableLogin: true })).toMatchObject({ login_disabled: true });
    await expect(connect(urlFor(baseUrl, { user: off.login, password: off.password }))).rejects.toBeTruthy();
  });

  it('never reports a removal while access remains: another grantor (PG 16+), or a group role', async () => {
    const memberRole = (await owner.query('SELECT member_role FROM orbitmap.workspace')).rows[0]!['member_role'] as string;
    const num = Number((await owner.query(`SELECT current_setting('server_version_num') AS n`)).rows[0]!['n']);
    const active = async (login: string) =>
      (await owner.query('SELECT deactivated_at IS NULL AS active FROM orbitmap.users WHERE db_role = $1', [login])).rows[0]!['active'];

    if (num >= 160000) {
      const dba = `tr_dba_${rand()}`;
      const leaver = await addedPerson('tr_two');
      await owner.query(`CREATE ROLE ${dba} NOLOGIN; GRANT "${memberRole}" TO ${dba} WITH ADMIN OPTION`);
      await owner.query(`GRANT "${memberRole}" TO ${leaver.login} GRANTED BY ${dba}`);
      const err = await failure(removeMember(owner, leaver.login));
      expect(err.code).toBe('POSTGRES_ADMIN_REQUIRED');
      expect(await active(leaver.login)).toBe(true); // nothing half-done
      await owner.query(String(err.details.sql));
      await removeMember(owner, leaver.login);
      expect(await active(leaver.login)).toBe(false);
      await owner.query(`DROP ROLE ${dba}`);
    }

    // a member of the role that owns the workspace reaches everything without the member role
    const app = await createTestDatabase();
    try {
      const appOwner = await app.createRole({ member: false });
      const admin = await app.open();
      await admin.query(`ALTER ROLE ${appOwner.name} CREATEROLE; GRANT CREATE ON DATABASE ${app.name} TO ${appOwner.name}`);
      const asOwner = await app.open(appOwner);
      await migrate(asOwner);
      await asOwner.query("INSERT INTO orbitmap.users (name, email, db_role) VALUES ('App', 'app@example.test', session_user::text)");
      const anna = await app.createRole({ member: false });
      await admin.query(`GRANT ${appOwner.name} TO ${anna.name}`);
      await asOwner.query("INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Anna', 'anna@example.test', $1)", [anna.name]);
      const kept = await failure(removeMember(asOwner, anna.name));
      expect(kept.code).toBe('POSTGRES_ADMIN_REQUIRED');
      expect(String(kept.details.sql)).toContain(`REVOKE "${appOwner.name}" FROM "${anna.name}"`);
    } finally {
      await app.drop();
    }

    const group = `tr_grp_${rand()}`;
    const viaGroup = await addedPerson('tr_via');
    await owner.query(`CREATE ROLE ${group} NOLOGIN; GRANT "${memberRole}" TO ${group}; GRANT ${group} TO ${viaGroup.login}`);
    const err = await failure(removeMember(owner, viaGroup.login));
    expect(err.code).toBe('POSTGRES_ADMIN_REQUIRED');
    expect(String(err.details.sql)).toContain(`REVOKE "${group}" FROM "${viaGroup.login}"`);
    await owner.query(String(err.details.sql));
    await removeMember(owner, viaGroup.login);
    await owner.query(`DROP ROLE ${group}`);
  });

  it('an all-digit reference is a person number before it is a login', async () => {
    const first = (await owner.query('SELECT number FROM orbitmap.users ORDER BY number LIMIT 1')).rows[0]!['number'];
    await owner.query("INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Digits', 'digits@example.test', $1)", [String(first)]);
    const person = await findPerson(owner, String(first));
    expect(person.number).toBe(Number(first));
    expect(person.login).not.toBe(String(first));
  });
});
