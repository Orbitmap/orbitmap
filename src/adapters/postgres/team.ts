/**
 * The people of a Postgres workspace, from the workspace owner's side (ADR 0005 decisions 4, 6):
 * registering the first person, adding and removing members, listing them.
 *
 * Everything here runs on ONE connection (`PgConnection`), as the connecting login — there is no
 * server in between. What the login may not do (create a role, grant the member role, write
 * `orbitmap.users`) is never worked around: the transaction is rolled back and the exact SQL for
 * a database administrator is returned in the error (`POSTGRES_ADMIN_REQUIRED`, `details.sql`).
 * Passwords never appear in a message, in that SQL (a placeholder stands in) or in the result.
 */

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

import { OrbitMapAPIError } from '../../errors.js';
import { VALIDATION_ERROR, VALIDATION_STATUS } from '../../errors.js';
import { PIN_SEARCH_PATH, TRANSACTION_TIMEOUTS, pinnedQuery, pinnedRead, type PgConnection, type PgQueryable } from './connection.js';
import { LOCK_TIMEOUT } from '../local/store.js';
import { ADVISORY_NAMESPACE, WORKSPACE_LOCK_KEY } from './locks.js';
import { POSTGRES_ADMIN_REQUIRED, ORBITMAP_SCHEMA, grantMembership, memberRemovalStatements, quoteIdent, quoteLiteral } from './migrations.js';

export { POSTGRES_ADMIN_REQUIRED };
/** The member role recorded in the workspace does not exist on this server (a restored backup). */
export const POSTGRES_MEMBER_ROLE_MISSING = 'POSTGRES_MEMBER_ROLE_MISSING';
export const POSTGRES_MEMBER_ROLE_SHARED = 'POSTGRES_MEMBER_ROLE_SHARED';
/** `init` on an existing workspace: this login is not a registered, active person. */
export const POSTGRES_NOT_REGISTERED = 'POSTGRES_NOT_REGISTERED';
/** `team add` needs a password for a new login and has no safe way to get or show one. */
export const POSTGRES_PASSWORD_REQUIRED = 'POSTGRES_PASSWORD_REQUIRED';
export const POSTGRES_MEMBER_EXISTS = 'POSTGRES_MEMBER_EXISTS';
export const POSTGRES_MEMBER_DEACTIVATED = 'POSTGRES_MEMBER_DEACTIVATED';
export const POSTGRES_MEMBER_NOT_FOUND = 'POSTGRES_MEMBER_NOT_FOUND';
export const POSTGRES_MEMBER_REMOVE_SELF = 'POSTGRES_MEMBER_REMOVE_SELF';
/** `team remove` on the login that owns the `orbitmap` schema: it must stay a registered person. */
export const POSTGRES_MEMBER_REMOVE_OWNER = 'POSTGRES_MEMBER_REMOVE_OWNER';

/** A role name this CLI is willing to create/register: plain, no `pg_` (reserved) or member-role prefix. */
const LOGIN_PATTERN = /^[A-Za-z_][A-Za-z0-9_.$-]{0,62}$/;

export function validateLogin(login: string): string {
  if (!LOGIN_PATTERN.test(login) || /^pg_/i.test(login) || /^orbitmap_m_/.test(login)) {
    throw validation(
      `"${login}" is not a usable login name: start with a letter or underscore, then letters, digits, ` +
        '_ . $ or - (at most 63 characters; `pg_` and `orbitmap_m_` prefixes are reserved).',
    );
  }
  return login;
}

export function validateEmail(email: string): string {
  const trimmed = email.trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(trimmed)) throw validation(`"${email}" is not an e-mail address.`);
  return trimmed;
}

export function validateName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw validation('A name is required.');
  return trimmed;
}

function validation(message: string): OrbitMapAPIError {
  return new OrbitMapAPIError(message, VALIDATION_ERROR, VALIDATION_STATUS);
}

export interface Person {
  number: number;
  name: string;
  email: string;
  login: string;
  active: boolean;
  /** This is the connected login. */
  you: boolean;
}

export async function listPeople(client: PgQueryable): Promise<Person[]> {
  const res = await client.query(
    `SELECT number, name, email, db_role, deactivated_at IS NULL AS active, db_role = session_user::text AS you
       FROM ${ORBITMAP_SCHEMA}.users ORDER BY number`,
  );
  return res.rows.map((row) => ({
    number: Number(row['number']),
    name: String(row['name']),
    email: String(row['email']),
    login: String(row['db_role']),
    active: row['active'] === true,
    you: row['you'] === true,
  }));
}

export async function readMemberRole(client: PgQueryable): Promise<string> {
  const res = await client.query(`SELECT member_role FROM ${ORBITMAP_SCHEMA}.workspace`);
  const role = res.rows[0]?.['member_role'];
  if (typeof role !== 'string' || !role) {
    throw new OrbitMapAPIError('The database has no OrbitMap workspace row.', 'POSTGRES_MIGRATION_FAILED', 409);
  }
  return role;
}

/**
 * Other databases of this server in which the member role holds rights: a copy of this workspace, or
 * the workspace this one was copied from. Roles are server-wide, so a membership change for one of
 * them is a change for all. The shared dependency catalog is readable by every login and
 * covers all databases; rights on a database itself (CONNECT) are not counted.
 */
export async function databasesSharingRole(client: PgQueryable, memberRole: string): Promise<string[]> {
  const res = await client.query(
    `SELECT DISTINCT d.datname::text AS name
       FROM pg_shdepend s
       JOIN pg_database d ON d.oid = s.dbid AND d.datname <> pg_catalog.current_database()
       JOIN pg_roles r ON r.oid = s.refobjid
      WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass AND r.rolname = $1
      ORDER BY 1`,
    [memberRole],
  );
  return res.rows.map((row) => String(row['name']));
}

/** Refuse to change memberships of a role that is not, or no longer, this database's own. */
async function assertOwnMemberRole(client: PgQueryable, memberRole: string): Promise<void> {
  if ((await readMemberRole(client)) !== memberRole) {
    throw new OrbitMapAPIError('The member role of this workspace was just replaced. Run the command again.', LOCK_TIMEOUT, 409);
  }
  const others = await databasesSharingRole(client, memberRole);
  if (others.length === 0) return;
  throw new OrbitMapAPIError(
    `This workspace shares its member role with another database on this server (${others.join(', ')}): one is a copy of the ` +
      'other, and adding or removing a person here would change their access there too. Nothing was changed. The workspace ' +
      'owner runs `orbitmap db own-role` once, best in the copy; then run this command again.',
    POSTGRES_MEMBER_ROLE_SHARED,
    409,
    { member_role: memberRole, databases: others },
  );
}

/** The agent-tool label of this transaction, so `changes` names the tool for people changes too. */
async function beginAs(client: PgConnection, agentLabel?: string): Promise<void> {
  await client.query('BEGIN');
  await client.query(PIN_SEARCH_PATH);
  await client.query(TRANSACTION_TIMEOUTS);
  // The workspace write lock: people changes, member-access repairs and commands take turns.
  await client.query('SELECT pg_catalog.pg_advisory_xact_lock($1, $2)', [ADVISORY_NAMESPACE, WORKSPACE_LOCK_KEY]);
  if (agentLabel) await client.query(`SELECT pg_catalog.set_config('orbitmap.client', $1, true)`, [agentLabel]);
}

/** The workspace lock was not free in time: the same refusal a command gives. */
export function lockTimeout(err: unknown): OrbitMapAPIError | undefined {
  if ((err as { code?: unknown } | null)?.code !== '55P03') return undefined;
  return new OrbitMapAPIError('Another OrbitMap command is changing this workspace. Run the command again.', LOCK_TIMEOUT, 409);
}

export function isInsufficientPrivilege(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === '42501';
}

async function rollback(client: PgQueryable): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // the connection is gone; the original error is the useful one
  }
}

// ── First person and workspace name (init, new workspace) ───────────────────

/**
 * Right after the first migration: register the connecting login as the first person and name
 * the workspace (the migration inserted a placeholder). One transaction; the person goes first
 * because the audit trigger of the workspace UPDATE needs a registered actor.
 */
export async function registerFirstPerson(
  client: PgConnection,
  params: { name: string; email: string; workspaceName: string; workspaceSlug: string },
  agentLabel?: string,
): Promise<{ number: number }> {
  try {
    await beginAs(client, agentLabel);
    const inserted = await client.query(
      `INSERT INTO ${ORBITMAP_SCHEMA}.users (name, email, db_role) VALUES ($1, $2, session_user::text) RETURNING number`,
      [params.name, params.email],
    );
    await client.query(`UPDATE ${ORBITMAP_SCHEMA}.workspace SET name = $1, slug = $2`, [
      params.workspaceName,
      params.workspaceSlug,
    ]);
    await client.query('COMMIT');
    return { number: Number(inserted.rows[0]?.['number']) };
  } catch (err) {
    await rollback(client);
    throw lockTimeout(err) ?? err;
  }
}

/** The connecting login's registration: `undefined` when it is not a person of the workspace. */
export async function whoAmI(client: PgQueryable): Promise<{ number: number; name: string; active: boolean } | undefined> {
  const res = await client.query(
    `SELECT number, name, deactivated_at IS NULL AS active FROM ${ORBITMAP_SCHEMA}.users WHERE db_role = session_user::text`,
  );
  const row = res.rows[0];
  return row ? { number: Number(row['number']), name: String(row['name']), active: row['active'] === true } : undefined;
}

export async function countPeople(client: PgQueryable): Promise<number> {
  const res = await client.query(`SELECT pg_catalog.count(*)::int AS n FROM ${ORBITMAP_SCHEMA}.users`);
  return Number(res.rows[0]?.['n']);
}

// ── Passwords ───────────────────────────────────────────────────────────────

/** A random password that is safe in a URL's userinfo without escaping (base64url, 144 bits). */
export function generatePassword(): string {
  return randomBytes(18).toString('base64url');
}

/**
 * The value for `PASSWORD '…'`: a SCRAM-SHA-256 verifier built here, so the clear password never
 * travels in a statement the server could log (`log_statement`). Only printable ASCII is
 * accepted: the server runs SASLprep (RFC 4013) on anything else before deriving the key, there is
 * no SASLprep in Node's standard library, and a verifier built from different bytes would lock the
 * person out. The alternative (sending the password in clear) is never taken.
 */
export function passwordClause(password: string, iterations = 4096): string {
  if (!/^[\x20-\x7e]+$/.test(password)) {
    throw validation(
      'The password may only contain printable ASCII characters (letters, digits, punctuation, space). ' +
        'Other characters would need server-side normalisation (SASLprep), and this CLI never sends a clear password.',
    );
  }
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (key: Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();
  const storedKey = createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const serverKey = hmac(salted, 'Server Key');
  return quoteLiteral(
    `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`,
  );
}

// ── team add ────────────────────────────────────────────────────────────────

export interface AddState {
  memberRole: string;
  roleExists: boolean;
  /** The role exists and may log in (a NOLOGIN role is refused). */
  isMember: boolean;
  /** The statement that makes `login` a member on this server version. */
  grant: string;
}

function memberRoleMissing(memberRole: string): OrbitMapAPIError {
  return new OrbitMapAPIError(
    `The member role ${memberRole} of this workspace does not exist on this server (roles are not part of a pg_dump ` +
      'backup). The workspace owner brings it back with `orbitmap db migrate`; then run this command again.',
    POSTGRES_MEMBER_ROLE_MISSING,
    409,
    { member_role: memberRole },
  );
}

/** Read-only look at what `team add` has to do for `login`; refuses the cases that are not an add. */
export async function inspectAdd(client: PgQueryable, login: string): Promise<AddState> {
  validateLogin(login);
  const memberRole = await readMemberRole(client);
  await assertOwnMemberRole(client, memberRole);
  const person = await client.query(
    `SELECT deactivated_at IS NOT NULL AS deactivated FROM ${ORBITMAP_SCHEMA}.users WHERE db_role = $1`,
    [login],
  );
  if (person.rows[0]) {
    if (person.rows[0]['deactivated'] === true) {
      throw new OrbitMapAPIError(
        `${login} was removed from this workspace earlier. Adding a person back is not supported yet; ` +
          `as the workspace owner (with the rights to grant roles) run: ` +
          `ALTER ROLE ${quoteIdent(login)} LOGIN; (only if the login was disabled) ` +
          `GRANT ${quoteIdent(memberRole)} TO ${quoteIdent(login)}; ` +
          `UPDATE ${ORBITMAP_SCHEMA}.users SET deactivated_at = NULL WHERE db_role = ${quoteLiteral(login)};`,
        POSTGRES_MEMBER_DEACTIVATED,
        409,
        { login },
      );
    }
    throw new OrbitMapAPIError(`${login} is already a person of this workspace.`, POSTGRES_MEMBER_EXISTS, 409, { login });
  }
  const recorded = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [memberRole]);
  if (!recorded.rows[0]) throw memberRoleMissing(memberRole);
  const role = await client.query('SELECT rolcanlogin FROM pg_roles WHERE rolname = $1', [login]);
  if (role.rows[0] && role.rows[0]['rolcanlogin'] !== true) {
    throw validation(`The role ${login} exists but cannot log in, so it cannot be a person of the workspace.`);
  }
  const member = role.rows[0]
    ? await client.query(
        // PostgreSQL 16+: the role's creator holds an ADMIN-only membership, which gives no access.
        `SELECT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                         WHERE r.rolname = $2 AND u.rolname = $1
                           AND COALESCE((pg_catalog.to_jsonb(m) ->> 'inherit_option')::boolean, true)) AS present`,
        [login, memberRole],
      )
    : undefined;
  return {
    memberRole,
    roleExists: Boolean(role.rows[0]),
    isMember: member?.rows[0]?.['present'] === true,
    grant: await grantMembership(client, memberRole, login),
  };
}

export interface AddParams {
  login: string;
  name: string;
  email: string;
  /** Needed when the role does not exist yet. */
  password?: string;
}

interface AddStep {
  kind: 'role' | 'grant' | 'person';
  /** What this CLI runs: the person row binds its values (`$1…`), never text literals. */
  sql: string;
  values?: string[];
  /** What a database administrator is shown (literals safe for any `standard_conforming_strings`). */
  shown: string;
}

/** The statements `team add` still has to run; `password` is the verifier, or a placeholder for the admin text. */
function addSteps(state: AddState, params: AddParams, password: string): AddStep[] {
  const create = `CREATE ROLE ${quoteIdent(params.login)} LOGIN PASSWORD ${password};`;
  const grant = state.grant;
  return [
    ...(state.roleExists ? [] : [{ kind: 'role' as const, sql: create, shown: create }]),
    ...(state.isMember ? [] : [{ kind: 'grant' as const, sql: grant, shown: grant }]),
    {
      kind: 'person' as const,
      sql: `INSERT INTO ${ORBITMAP_SCHEMA}.users (name, email, db_role) VALUES ($1, $2, $3);`,
      values: [params.name, params.email, params.login],
      shown: `INSERT INTO ${ORBITMAP_SCHEMA}.users (name, email, db_role) VALUES (${quoteLiteral(params.name)}, ${quoteLiteral(params.email)}, ${quoteLiteral(params.login)});`,
    },
  ];
}

export interface AddResult {
  login: string;
  number: number;
  role_created: boolean;
  member_role_granted: boolean;
}

/**
 * Create the login (when it does not exist), grant the member role, register the person — one
 * transaction, so a refusal half-way changes nothing. A missing right (`42501`) becomes
 * `POSTGRES_ADMIN_REQUIRED` with the statements still to run.
 */
export async function applyAdd(
  client: PgConnection,
  state: AddState,
  params: AddParams,
  agentLabel?: string,
): Promise<AddResult> {
  validateName(params.name);
  validateEmail(params.email);
  if (!state.roleExists && !params.password) {
    throw new OrbitMapAPIError(
      `${params.login} has no database login yet and no password was given.`,
      POSTGRES_PASSWORD_REQUIRED,
      400,
    );
  }
  const steps = addSteps(state, params, state.roleExists ? "''" : passwordClause(params.password!));
  let current: AddStep | undefined;
  try {
    await beginAs(client, agentLabel);
    await assertOwnMemberRole(client, state.memberRole);
    for (const step of steps) {
      current = step;
      await client.query(step.sql, step.values);
    }
    const number = (await personNumber(client, params.login)) ?? 0;
    await client.query('COMMIT');
    return {
      login: params.login,
      number,
      role_created: !state.roleExists,
      member_role_granted: !state.isMember,
    };
  } catch (err) {
    await rollback(client);
    if (isInsufficientPrivilege(err)) {
      throw adminRequired(
        `This login cannot add ${params.login} by itself (${current?.kind !== 'person' ? 'it lacks rights on roles' : 'only the workspace owner may register people'}). Nothing was changed.`,
        addSteps(state, { ...params }, "'<password>'").map((step) => step.shown),
        { login: params.login },
      );
    }
    if (current?.kind === 'role' && refusesHashedPassword(err)) {
      throw adminRequired(
        `This server does not accept a hashed password in CREATE ROLE, and OrbitMap never sends one in clear. Create the login ` +
          `${params.login} in your provider's console or SQL editor, then run the same \`orbitmap team add\` again. Nothing was changed.`,
        [steps[0]!.shown.replace(/PASSWORD .*;$/, "PASSWORD '<password>';")],
        { login: params.login },
      );
    }
    if ((err as { code?: unknown } | null)?.code === '23505') {
      throw validation(`The e-mail address ${params.email} is already used by another person of this workspace.`);
    }
    throw lockTimeout(err) ?? err;
  }
}

/** A managed server that takes plain-text passwords only (Neon): feature_not_supported on our SCRAM verifier. */
function refusesHashedPassword(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown; detail?: unknown } | null;
  return e?.code === '0A000' || /plaintext password|encrypted password/i.test(`${String(e?.message)} ${String(e?.detail)}`);
}

async function personNumber(client: PgQueryable, login: string): Promise<number | undefined> {
  const res = await client.query(`SELECT number FROM ${ORBITMAP_SCHEMA}.users WHERE db_role = $1`, [login]);
  return res.rows[0] ? Number(res.rows[0]['number']) : undefined;
}

export function adminRequired(message: string, statements: readonly string[], details: Record<string, unknown> = {}): OrbitMapAPIError {
  const sql = statements.join('\n');
  return new OrbitMapAPIError(
    `${message}\nA database administrator (a login with CREATEROLE, and the workspace owner for the OrbitMap tables) can run:\n${sql}`,
    POSTGRES_ADMIN_REQUIRED,
    403,
    { ...details, sql },
  );
}

// ── team remove ─────────────────────────────────────────────────────────────

export async function findPerson(client: PgQueryable, ref: string): Promise<Person> {
  const people = await listPeople(client);
  // All digits is a person number first (a login that is a bare number is reachable only when no person has it).
  const byNumber = /^\d+$/.test(ref) ? people.find((p) => p.number === Number(ref)) : undefined;
  const person = byNumber ?? people.find((p) => p.login === ref);
  if (!person) {
    throw new OrbitMapAPIError(
      `No person "${ref}" in this workspace (use a login or the number from \`orbitmap team list\`).`,
      POSTGRES_MEMBER_NOT_FOUND,
      404,
      { person: ref },
    );
  }
  return person;
}

export interface RemoveResult {
  login: string;
  number: number;
  /** The login itself was set to NOLOGIN (`--disable-login`); otherwise it still works elsewhere on the server. */
  login_disabled: boolean;
  /** Open sessions ended; `null` when this login may not terminate them (they end on their own). */
  sessions_terminated: number | null;
  /** SQL to end the sessions, when this login could not. */
  terminate_sql?: string;
}

/**
 * What still lets `login` act as the member role after the plain REVOKE, as the statements that
 * end it. From PostgreSQL 16 a REVOKE removes only the grant its own role made: a grant by a
 * database administrator survives with a mere warning. A membership through another role survives
 * on every version, and so does one in the role that owns the schema.
 */
export async function remainingAccess(client: PgQueryable, login: string, memberRole: string): Promise<string[]> {
  const res = await client.query(
    `SELECT r.rolname AS role,
            CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 160000 THEN g.rolname END AS grantor
       FROM pg_auth_members m
       JOIN pg_roles r ON r.oid = m.roleid
       JOIN pg_roles u ON u.oid = m.member AND NOT u.rolsuper
       LEFT JOIN pg_roles g ON g.oid = m.grantor
      WHERE u.rolname = $1
        AND (pg_catalog.pg_has_role(r.oid, (SELECT oid FROM pg_roles WHERE rolname = $2), 'MEMBER')
             OR pg_catalog.pg_has_role(r.oid, (SELECT nspowner FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}'), 'MEMBER'))
      ORDER BY r.rolname, g.rolname`,
    [login, memberRole],
  );
  return res.rows.map(
    (row) =>
      `REVOKE ${quoteIdent(String(row['role']))} FROM ${quoteIdent(login)}` +
      (row['grantor'] ? ` GRANTED BY ${quoteIdent(String(row['grantor']))};` : ';'),
  );
}

async function schemaOwner(client: PgQueryable): Promise<string | undefined> {
  const res = await client.query(
    `SELECT r.rolname FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner WHERE n.nspname = $1`,
    [ORBITMAP_SCHEMA],
  );
  return res.rows[0] ? String(res.rows[0]['rolname']) : undefined;
}

/** Remove a person: the statements of {@link memberRemovalStatements}; sessions last, best effort. */
export async function removeMember(
  client: PgConnection,
  ref: string,
  options: { disableLogin?: boolean; agentLabel?: string } = {},
): Promise<RemoveResult> {
  const { person, owner, memberRole } = await pinnedRead(client, async () => {
    const found = await findPerson(client, ref);
    const role = await readMemberRole(client);
    return {
      person: found,
      owner: await schemaOwner(client),
      memberRole: role,
    };
  });
  if (person.you) {
    throw new OrbitMapAPIError(
      owner === person.login
        ? 'You cannot remove yourself: the login that owns the workspace must stay registered so its changes remain attributed.'
        : 'You cannot remove yourself. Ask another person of the workspace to remove you.',
      POSTGRES_MEMBER_REMOVE_SELF,
      400,
    );
  }
  if (owner === person.login) {
    throw new OrbitMapAPIError(
      `${person.login} owns the workspace (the ${ORBITMAP_SCHEMA} schema) and must stay registered so its changes ` +
        'remain attributed and the workspace keeps an owner. Nothing was changed.',
      POSTGRES_MEMBER_REMOVE_OWNER,
      400,
      { login: person.login },
    );
  }
  let disableLogin = options.disableLogin === true;
  let statements = memberRemovalStatements(person.login, memberRole, { disableLogin });
  try {
    await beginAs(client, options.agentLabel);
    await assertOwnMemberRole(client, memberRole);
    // On a restored server the login or the member role may be gone: then there is nothing to
    // revoke. Read under the lock, so a repair running next to us cannot bring the role back unseen.
    const present = await client.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])', [[person.login, memberRole]]);
    const roles = new Set(present.rows.map((row) => String(row['rolname'])));
    disableLogin &&= roles.has(person.login);
    statements = memberRemovalStatements(person.login, memberRole, { disableLogin });
    const revocable = roles.has(person.login) && roles.has(memberRole);
    for (const sql of statements.slice(0, -1)) {
      if (revocable || !sql.startsWith('REVOKE ')) await client.query(sql);
    }
    if (roles.has(person.login)) {
      const left = await remainingAccess(client, person.login, memberRole);
      if (left.length > 0) {
        throw adminRequired(
          `${person.login} would keep access to the workspace: it was granted by another role, or comes through one, and this ` +
            'login cannot take it back. Nothing was changed. After the SQL below, run `orbitmap team remove` again.',
          left,
          { login: person.login },
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await rollback(client);
    if (isInsufficientPrivilege(err)) {
      throw adminRequired(
        `This login cannot remove ${person.login} by itself. Nothing was changed.`,
        statements,
        { login: person.login },
      );
    }
    throw lockTimeout(err) ?? err;
  }
  const terminate = statements[statements.length - 1]!;
  try {
    const ended = { rows: await pinnedQuery(client, terminate) };
    return { login: person.login, number: person.number, login_disabled: disableLogin, sessions_terminated: ended.rows.length };
  } catch {
    return {
      login: person.login,
      number: person.number,
      login_disabled: disableLogin,
      sessions_terminated: null,
      terminate_sql: terminate,
    };
  }
}
