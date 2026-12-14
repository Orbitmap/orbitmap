/**
 * The access of the workspace's people, checked and repaired.
 *
 * Roles live in the server, not in the database: `pg_dump` carries neither the member role nor its
 * memberships, and a restore on another server fails every `GRANT ... TO orbitmap_m_…`. The data is
 * then complete, but nobody except the schema owner can open it. `orbitmap db migrate` repairs that
 * from what the database itself records (`workspace.member_role`, the active `users`).
 *
 * A copy on the SAME server has the opposite problem: it shares the role with the original.
 * `orbitmap db own-role` gives the database it runs in a role of its own.
 */
import { OrbitMapAPIError, VALIDATION_ERROR, VALIDATION_STATUS } from '../../errors.js';
import { PIN_SEARCH_PATH, TRANSACTION_TIMEOUTS, type PgConnection, type PgQueryable } from './connection.js';
import { ADVISORY_NAMESPACE, MIGRATION_LOCK_KEY, WORKSPACE_LOCK_KEY } from './locks.js';
import { databasesSharingRole, isInsufficientPrivilege, lockTimeout, remainingAccess } from './team.js';
import {
  LOCKDOWN_SQL,
  MEMBER_ROLE_PATTERN,
  ORBITMAP_SCHEMA,
  POSTGRES_ADMIN_REQUIRED,
  POSTGRES_ROLE_BOOTSTRAP_REQUIRED,
  assertSchemaOwnedByMe,
  grantMembership,
  newMemberRoleName,
  prepareMemberRole,
  quoteIdent,
} from './migrations.js';

/**
 * What members may do, at the schema level this CLI ships — the sum of the grants in the
 * migrations. A migration that changes a member right changes this table too
 * (tests/pg/member-access.test.ts compares it with a freshly migrated database).
 */
const ALL_TABLES = ['SELECT'] as const;
const TABLE_RIGHTS: ReadonlyArray<{ rights: readonly string[]; tables: readonly string[] }> = [
  { rights: ['INSERT', 'UPDATE'], tables: ['documents'] },
  {
    rights: ['INSERT', 'UPDATE', 'DELETE'],
    tables: [
      'areas', 'missions', 'intents', 'intent_areas', 'tasks', 'task_relationships', 'issues', 'ideas',
      'idea_areas', 'vibes', 'document_areas',
    ],
  },
  { rights: ['INSERT'], tables: ['work_logs', 'document_versions', 'entity_codes'] },
];
const WORKSPACE_COLUMNS = ['settings', 'default_area_id'] as const;
const FUNCTIONS = ['current_actor()', 'current_client()', 'stamp_actor()', 'stamp_resolver()', 'guard_workspace()'] as const;

function grantStatements(role: string): string[] {
  const to = `TO ${quoteIdent(role)};`;
  const name = (object: string): string => `${ORBITMAP_SCHEMA}.${object}`;
  return [
    `GRANT USAGE ON SCHEMA ${ORBITMAP_SCHEMA} ${to}`,
    `GRANT ${ALL_TABLES.join(', ')} ON ALL TABLES IN SCHEMA ${ORBITMAP_SCHEMA} ${to}`,
    ...TABLE_RIGHTS.map(({ rights, tables }) => `GRANT ${rights.join(', ')} ON ${tables.map(name).join(', ')} ${to}`),
    `GRANT UPDATE (${WORKSPACE_COLUMNS.join(', ')}) ON ${name('workspace')} ${to}`,
    `GRANT EXECUTE ON FUNCTION ${FUNCTIONS.map(name).join(', ')} ${to}`,
  ];
}

export interface MemberAccess {
  memberRole: string;
  roleExists: boolean;
  /** Every right of {@link TABLE_RIGHTS} (and the schema, workspace and function ones) is in place. */
  rightsComplete: boolean;
  /** Active people whose login exists but is no member (the schema owner needs no membership). */
  notMembers: string[];
  /** Active people without a login on this server: only an administrator can create it. */
  noLogin: string[];
  /** Those of `notMembers` who cannot even reach the data with SET ROLE (16+: a membership without INHERIT). */
  shutOut: string[];
  /** Logins that reach the workspace through the member role but are no active person of it, with the SQL that ends it. */
  strangers: Array<{ login: string; revoke: string[] }>;
  /** Other databases on this server whose workspace uses the same member role (one is a copy of the other). */
  sharedWith: string[];
}

/** `login` can read what the role `role` can (oids); an ADMIN-only membership of 16+ does not count. */
const reaches = (login: string, role: string): string =>
  `CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 160000
        THEN pg_catalog.pg_has_role(${login}, ${role}, 'USAGE') OR pg_catalog.pg_has_role(${login}, ${role}, 'SET')
        ELSE pg_catalog.pg_has_role(${login}, ${role}, 'MEMBER') END`;

/** Read-only: what is missing for the people of the workspace to work. Needs read access to it. */
export async function inspectMemberAccess(client: PgQueryable): Promise<MemberAccess> {
  const head = (
    await client.query(
      `SELECT w.member_role, EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = w.member_role) AS present
         FROM ${ORBITMAP_SCHEMA}.workspace w`,
    )
  ).rows[0]!;
  const memberRole = String(head['member_role']);
  const roleExists = head['present'] === true;
  const people = await client.query(
    `SELECT u.db_role, r.oid IS NOT NULL AS has_login,
            CASE WHEN r.oid IS NULL THEN false
                 WHEN r.oid = (SELECT nspowner FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}') THEN true
                 WHEN m.oid IS NULL THEN false
                 -- 16+: an ADMIN-only membership (the role's creator) gives no access
                 ELSE pg_catalog.pg_has_role(r.oid, m.oid,
                        CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 160000 THEN 'USAGE' ELSE 'MEMBER' END)
            END AS has_access,
            COALESCE(r.oid IS NOT NULL AND m.oid IS NOT NULL AND ${reaches('r.oid', 'm.oid')}, false) AS reaches
       FROM ${ORBITMAP_SCHEMA}.users u
       LEFT JOIN pg_roles r ON r.rolname = u.db_role
       LEFT JOIN pg_roles m ON m.rolname = $1
      WHERE u.deactivated_at IS NULL ORDER BY u.number`,
    [memberRole],
  );
  const unregistered = await client.query(
    `SELECT l.rolname FROM pg_roles l JOIN pg_roles m ON m.rolname = $1
      WHERE l.rolcanlogin AND NOT l.rolsuper
        AND l.oid <> (SELECT nspowner FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
        AND ${reaches('l.oid', 'm.oid')}
        AND NOT EXISTS (SELECT 1 FROM ${ORBITMAP_SCHEMA}.users u WHERE u.db_role = l.rolname AND u.deactivated_at IS NULL)
      ORDER BY 1`,
    [memberRole],
  );
  const strangers: MemberAccess['strangers'] = [];
  for (const row of unregistered.rows) {
    const login = String(row['rolname']);
    strangers.push({ login, revoke: await remainingAccess(client, login, memberRole) });
  }
  const notMembers = people.rows.filter((p) => p['has_login'] === true && p['has_access'] !== true);
  return {
    memberRole,
    roleExists,
    rightsComplete: roleExists && (await hasAllRights(client, memberRole)),
    notMembers: notMembers.map((p) => String(p['db_role'])),
    shutOut: notMembers.filter((p) => p['reaches'] !== true).map((p) => String(p['db_role'])),
    noLogin: people.rows.filter((p) => p['has_login'] !== true).map((p) => String(p['db_role'])),
    strangers,
    sharedWith: await databasesSharingRole(client, memberRole),
  };
}

async function hasAllRights(client: PgQueryable, role: string): Promise<boolean> {
  // The catalog's table list, so a table a newer CLI added is looked at too (read access only).
  const res = await client.query(
    `SELECT pg_catalog.has_schema_privilege($1::text, '${ORBITMAP_SCHEMA}'::text, 'USAGE'::text)
        AND NOT EXISTS (SELECT 1 FROM pg_class c
                         WHERE c.relnamespace = '${ORBITMAP_SCHEMA}'::regnamespace AND c.relkind = 'r'
                           AND NOT pg_catalog.has_table_privilege($1::text, c.oid, 'SELECT'::text))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_to_recordset($2::jsonb) AS x("table" text, "right" text)
                         WHERE NOT pg_catalog.has_table_privilege($1::text, '${ORBITMAP_SCHEMA}.' || x."table", x."right"))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest($3::text[]) AS col
                         WHERE NOT pg_catalog.has_column_privilege($1::text, '${ORBITMAP_SCHEMA}.workspace'::text, col, 'UPDATE'::text))
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest($4::text[]) AS fn
                         WHERE NOT pg_catalog.has_function_privilege($1::text, '${ORBITMAP_SCHEMA}.' || fn, 'EXECUTE'::text))
        AS complete`,
    [
      role,
      JSON.stringify(TABLE_RIGHTS.flatMap(({ rights, tables }) => tables.flatMap((table) => rights.map((right) => ({ table, right }))))),
      [...WORKSPACE_COLUMNS],
      [...FUNCTIONS],
    ],
  );
  return res.rows[0]?.['complete'] === true;
}

/**
 * Never while the role is shared: a membership would open the other database too, and rights would
 * open this one to everybody of the other. `db own-role` sets both right for the new role.
 */
export const needsRepair = (access: MemberAccess): boolean =>
  access.sharedWith.length === 0 && (!access.rightsComplete || access.notMembers.length > 0);

/** Findings for `doctor`, `db status` and `db migrate`; empty when everybody can work. */
export function memberAccessNotices(access: MemberAccess): string[] {
  const notices: string[] = [];
  if (needsRepair(access)) {
    const what = !access.roleExists
      ? `The member role ${access.memberRole} does not exist on this server, so only the workspace owner can open the workspace.`
      : !access.rightsComplete
        ? `The member role ${access.memberRole} lacks rights on the workspace, so its people cannot work.`
        : `These people are registered but have no access: ${access.notMembers.join(', ')}.`;
    notices.push(
      `${what} This is what a database restored from a backup looks like (roles are not part of pg_dump). ` +
        'The workspace owner repairs it with `orbitmap db migrate`' +
        (access.notMembers.length > 0 ? '; somebody who should stay out is removed first: `orbitmap team remove <login>`.' : '.'),
    );
  }
  if (access.noLogin.length > 0) {
    notices.push(
      `These people have no login on this server: ${access.noLogin.join(', ')}. A database administrator creates it ` +
        "(CREATE ROLE <login> LOGIN PASSWORD '<password>';), then the workspace owner runs `orbitmap db migrate`; " +
        'or remove them with `orbitmap team remove <login>`.',
    );
  }
  if (access.sharedWith.length > 0) {
    notices.push(
      `The member role ${access.memberRole} is shared with another database on this server (${access.sharedWith.join(', ')}): ` +
        'one is a copy of the other. `team add` and `team remove` are refused until the workspace owner runs ' +
        '`orbitmap db own-role`, best in the copy.',
    );
  } else if (access.strangers.length > 0) {
    notices.push(
      `These logins can read the workspace but are no active people of it: ${access.strangers.map((s) => s.login).join(', ')}. If ` +
        'they should not, an administrator runs (a role other than the member role is a group: leaving it ends what else it gives):\n' +
        access.strangers.flatMap((s) => s.revoke).join('\n'),
    );
  }
  return notices;
}

/** Start of every owner transaction here: pins, both locks, and the owner rule of migrating. */
async function lockAsOwner(client: PgQueryable): Promise<void> {
  await client.query(PIN_SEARCH_PATH);
  await client.query(TRANSACTION_TIMEOUTS);
  await client.query('SELECT pg_catalog.pg_advisory_xact_lock($1, $2)', [ADVISORY_NAMESPACE, MIGRATION_LOCK_KEY]);
  await client.query('SELECT pg_catalog.pg_advisory_xact_lock($1, $2)', [ADVISORY_NAMESPACE, WORKSPACE_LOCK_KEY]);
  await assertSchemaOwnedByMe(client);
}

/** Everything a migration grants to the member role, then the memberships. */
async function openTo(client: PgQueryable, role: string, memberships: readonly string[]): Promise<void> {
  await client.query(`SELECT pg_catalog.set_config('orbitmap.member_role', $1, true)`, [role]);
  await client.query(LOCKDOWN_SQL);
  for (const sql of [...grantStatements(role), ...memberships]) await client.query(sql);
}

/**
 * Bring back the member role, its rights and the memberships of the active people, in one
 * transaction; returns what was missing. Idempotent. Only the owner of the schema may do it (same
 * rule as migrating). What is missing is read under the workspace lock, so a person removed
 * meanwhile does not get their access back. A role shared with another database is left
 * alone (see {@link needsRepair}).
 */
export async function repairMemberAccess(client: PgConnection): Promise<MemberAccess> {
  let memberRole = '';
  const memberships: string[] = [];
  await client.query('BEGIN');
  try {
    await lockAsOwner(client);
    const access = await inspectMemberAccess(client);
    if (access.sharedWith.length > 0) {
      await client.query('ROLLBACK');
      return { ...access, notMembers: [] };
    }
    memberRole = access.memberRole;
    for (const login of access.notMembers) memberships.push(await grantMembership(client, memberRole, login));
    await prepareMemberRole(client, memberRole, 'recorded', true);
    await openTo(client, memberRole, memberships);
    await client.query('COMMIT');
    return access;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if ((err as { code?: unknown } | null)?.code === '42501' && memberships.length > 0) {
      const sql = memberships.join('\n');
      throw new OrbitMapAPIError(
        `This login may not grant the member role ${memberRole}. Nothing was changed. A database administrator can run:\n` +
          `${sql}\nThen run \`orbitmap db migrate\` again.`,
        POSTGRES_ADMIN_REQUIRED,
        403,
        { member_role: memberRole, sql },
      );
    }
    throw lockTimeout(err) ?? err;
  }
}

export interface OwnRoleResult {
  /** False: the role was this database's own already, nothing was changed. */
  changed: boolean;
  memberRole: string;
  previousRole: string;
  /** The databases that shared the previous role. */
  sharedWith: string[];
  /** Active people who are members of the new role now. */
  people: string[];
  notices: string[];
}

/**
 * Give this database a member role of its own when it shares one with a copy (or with the original),
 * in one transaction: the new role gets the rights and the active people who had access, the previous
 * one loses its rights HERE. Its memberships stay as they are, they belong to the other database.
 * `memberRole`: a role an administrator created for a login
 * that cannot create roles.
 */
export async function takeOwnMemberRole(client: PgConnection, options: { memberRole?: string } = {}): Promise<OwnRoleResult> {
  const newRole = options.memberRole ?? newMemberRoleName();
  if (!MEMBER_ROLE_PATTERN.test(newRole)) {
    throw new OrbitMapAPIError(
      `The member role must be named orbitmap_m_ followed by 16 lower-case hex characters (got ${newRole}).`,
      VALIDATION_ERROR,
      VALIDATION_STATUS,
    );
  }
  // Read at the start, for the SQL an administrator gets when a right is missing.
  let me = '';
  let connectSql = '';
  await client.query('BEGIN');
  try {
    await lockAsOwner(client);
    const before = await inspectMemberAccess(client);
    const oldRole = before.memberRole;
    if (before.sharedWith.length === 0) {
      await client.query('ROLLBACK');
      return { changed: false, memberRole: oldRole, previousRole: oldRole, sharedWith: [], people: [], notices: [] };
    }
    const head = (
      await client.query(
        `SELECT current_user::text AS me, pg_catalog.current_database()::text AS db,
                EXISTS (SELECT 1 FROM pg_database d, pg_catalog.aclexplode(d.datacl) a, pg_roles r
                         WHERE d.datname = pg_catalog.current_database() AND r.oid = a.grantee AND r.rolname = $1
                           AND a.privilege_type = 'CONNECT') AS connects`,
        [oldRole],
      )
    ).rows[0]!;
    me = String(head['me']);
    const db = String(head['db']);
    // The operator restricted CONNECT to the member role (the SQL of our notice): it must move along.
    if (head['connects'] === true) connectSql = `GRANT CONNECT ON DATABASE ${quoteIdent(db)} TO ${quoteIdent(newRole)};`;

    if (newRole === oldRole || (await databasesSharingRole(client, newRole)).length > 0) {
      throw new OrbitMapAPIError(
        `${newRole} is already the member role of a workspace on this server. Run \`orbitmap db own-role\` without ` +
          '--member-role, or name a role made for this database.',
        VALIDATION_ERROR,
        VALIDATION_STATUS,
      );
    }
    await prepareMemberRole(client, newRole, options.memberRole ? 'bootstrapped' : 'generated', true);
    const notices = connectSql ? await moveConnect(client, db, oldRole, newRole, connectSql) : [];
    await client.query(`UPDATE ${ORBITMAP_SCHEMA}.workspace SET member_role = $1`, [newRole]);
    await closeTo(client, oldRole, db, `orbitmap db own-role${options.memberRole ? ` --member-role ${newRole}` : ''}`);
    // Only who had access keeps it: a backup may list a person removed from the original since.
    const without = new Set(before.shutOut);
    const people = (await inspectMemberAccess(client)).notMembers.filter((login) => !without.has(login));
    const memberships: string[] = [];
    for (const login of people) memberships.push(await grantMembership(client, newRole, login));
    await openTo(client, newRole, memberships);
    const outside = (await rightsLeft(client, oldRole)).map((right) => right.object);
    if (outside.length > 0) {
      notices.push(
        `Objects of this database outside OrbitMap still grant rights to ${oldRole}: ${outside.join(', ')}. ` +
          `Until you REVOKE them, ${before.sharedWith.join(', ')} keeps reporting the role as shared.`,
      );
    }
    if (before.strangers.length > 0) {
      notices.push(
        `Members of ${oldRole} who are not registered here, so they have no access here now: ${before.strangers.map((s) => s.login).join(', ')}.`,
      );
    }
    if (without.size > 0) {
      notices.push(
        `Registered here, but without access before and now: ${[...without].join(', ')}. ` +
          'Run `orbitmap team remove <login>` for whoever should stay out: the next `orbitmap db migrate` gives the others access.',
      );
    }
    await client.query('COMMIT');
    return {
      changed: true,
      memberRole: newRole,
      previousRole: oldRole,
      sharedWith: before.sharedWith,
      people,
      notices,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    const bootstrap = err instanceof OrbitMapAPIError && err.code === POSTGRES_ROLE_BOOTSTRAP_REQUIRED;
    if (bootstrap || isInsufficientPrivilege(err)) {
      // After the rollback: a role this run created is gone again.
      const exists = (await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [newRole])).rows.length > 0;
      const sql = [
        ...(exists ? [] : [`CREATE ROLE ${quoteIdent(newRole)} NOLOGIN;`]),
        `GRANT ${quoteIdent(newRole)} TO ${quoteIdent(me)} WITH ADMIN OPTION;`,
        ...(connectSql ? [connectSql] : []),
      ].join('\n');
      throw new OrbitMapAPIError(
        `${me} cannot set up the new member role ${newRole} by itself. Nothing was changed. A database administrator ` +
          `(superuser, or CREATEROLE and the owner of the database) runs this once:\n${sql}\n` +
          `Then run \`orbitmap db own-role --member-role ${newRole}\`.`,
        POSTGRES_ADMIN_REQUIRED,
        403,
        { member_role: newRole, sql },
      );
    }
    throw lockTimeout(err) ?? err;
  }
}

/**
 * Move the explicit CONNECT right to the new role. Throws 42501 when the new role would end up
 * without it (the people would be locked out); returns what keeps the old role's, as a notice.
 */
async function moveConnect(client: PgQueryable, db: string, oldRole: string, newRole: string, grant: string): Promise<string[]> {
  const has = async (role: string): Promise<boolean> =>
    (
      await client.query(
        `SELECT EXISTS (SELECT 1 FROM pg_database d, pg_catalog.aclexplode(d.datacl) a, pg_roles r
                         WHERE d.datname = $1 AND r.oid = a.grantee AND r.rolname = $2 AND a.privilege_type = 'CONNECT') AS ok`,
        [db, role],
      )
    ).rows[0]?.['ok'] === true;
  if (!(await has(newRole))) {
    await client.query(grant);
    // Without the right, GRANT may only warn.
    if (!(await has(newRole))) throw Object.assign(new Error('CONNECT was not granted'), { code: '42501' });
  }
  const revoke = `REVOKE CONNECT ON DATABASE ${quoteIdent(db)} FROM ${quoteIdent(oldRole)};`;
  await client.query('SAVEPOINT old_connect');
  try {
    await client.query(revoke);
  } catch (err) {
    if (!isInsufficientPrivilege(err)) throw err;
    await client.query('ROLLBACK TO SAVEPOINT old_connect');
  }
  // A REVOKE ends only the grants of its own role, so the SQL names the one that granted.
  const left = await client.query(
    `SELECT DISTINCT pg_catalog.pg_get_userbyid(a.grantor)::text AS grantor
       FROM pg_database d, pg_catalog.aclexplode(d.datacl) a, pg_roles r
      WHERE d.datname = $1 AND r.oid = a.grantee AND r.rolname = $2 AND a.privilege_type = 'CONNECT'`,
    [db, oldRole],
  );
  if (left.rows.length === 0) return [];
  return [
    `Members of ${oldRole} may still connect to this database (its data is closed to them). An administrator can run:\n` +
      left.rows.map((row) => `SET ROLE ${quoteIdent(String(row['grantor']))}; ${revoke} RESET ROLE;`).join('\n'),
  ];
}

/**
 * Take every right in the schema away from `role`. Throws when something stays: rights another
 * login granted survive the owner's REVOKE, and with them the members of `role` could still read.
 */
async function closeTo(client: PgQueryable, role: string, db: string, rerun: string): Promise<void> {
  const from = `FROM ${quoteIdent(role)};`;
  for (const what of ['ALL TABLES IN SCHEMA', 'ALL SEQUENCES IN SCHEMA', 'ALL FUNCTIONS IN SCHEMA', 'SCHEMA']) {
    await client.query(`REVOKE ALL ON ${what} ${ORBITMAP_SCHEMA} ${from}`);
  }
  const defaults = await client.query(
    `SELECT DISTINCT pg_catalog.pg_get_userbyid(d.defaclrole)::text AS grantor,
            pg_catalog.pg_has_role(current_user::text, d.defaclrole, 'USAGE') AS mine
       FROM pg_default_acl d, pg_catalog.aclexplode(d.defaclacl) a, pg_roles r
      WHERE d.defaclnamespace = '${ORBITMAP_SCHEMA}'::regnamespace AND d.defaclobjtype = 'r' AND r.oid = a.grantee AND r.rolname = $1`,
    [role],
  );
  const foreign: string[] = [];
  for (const row of defaults.rows) {
    const sql = `ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdent(String(row['grantor']))} IN SCHEMA ${ORBITMAP_SCHEMA} REVOKE ALL ON TABLES ${from}`;
    if (row['mine'] === true) await client.query(sql);
    else foreign.push(sql);
  }
  if (foreign.length > 0) {
    const sql = foreign.join('\n');
    throw new OrbitMapAPIError(
      `Default privileges of another login still name the shared member role, and this login cannot change them. Nothing was ` +
        `changed. A database administrator runs this in the database ${db} (not in the other one):\n${sql}\nThen run \`${rerun}\`.`,
      POSTGRES_ADMIN_REQUIRED,
      403,
      { member_role: role, database: db, sql },
    );
  }
  const left = (await rightsLeft(client, role)).filter((right) => right.inside).map((right) => right.object);
  if (left.length > 0) {
    throw new OrbitMapAPIError(
      `${role} keeps rights another login granted in the database ${db}: ${left.join(', ')}. The login that granted them (or an ` +
        `administrator after SET ROLE to it) must REVOKE them there. Nothing was changed. Then run \`${rerun}\`.`,
      POSTGRES_ADMIN_REQUIRED,
      403,
      { member_role: role, database: db, objects: left },
    );
  }
}

/** What in this database still depends on `role`, as the server describes it; `inside`: in the OrbitMap schema. */
async function rightsLeft(client: PgQueryable, role: string): Promise<Array<{ object: string; inside: boolean }>> {
  const res = await client.query(
    `SELECT DISTINCT pg_catalog.pg_describe_object(s.classid, s.objid, s.objsubid) AS object,
            n.oid IN (
              CASE WHEN s.classid = 'pg_catalog.pg_namespace'::regclass THEN s.objid END,
              (SELECT relnamespace FROM pg_class WHERE s.classid = 'pg_catalog.pg_class'::regclass AND oid = s.objid),
              (SELECT pronamespace FROM pg_proc WHERE s.classid = 'pg_catalog.pg_proc'::regclass AND oid = s.objid),
              (SELECT typnamespace FROM pg_type WHERE s.classid = 'pg_catalog.pg_type'::regclass AND oid = s.objid),
              (SELECT defaclnamespace FROM pg_default_acl WHERE s.classid = 'pg_catalog.pg_default_acl'::regclass AND oid = s.objid)
            ) IS TRUE AS inside
       FROM pg_shdepend s JOIN pg_roles r ON r.oid = s.refobjid
       JOIN pg_namespace n ON n.nspname = '${ORBITMAP_SCHEMA}'
      WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass AND r.rolname = $1
        AND s.dbid = (SELECT oid FROM pg_database WHERE datname = pg_catalog.current_database())
      ORDER BY 1`,
    [role],
  );
  return res.rows.map((row) => ({ object: String(row['object']), inside: row['inside'] === true }));
}
