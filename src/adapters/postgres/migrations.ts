import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrbitMapAPIError } from '../../errors.js';
import { LOCK_TIMEOUT } from '../local/store.js';
import { pinnedQuery, pinnedRead, type PgConnection, type PgQueryable } from './connection.js';
import { ADVISORY_NAMESPACE, MIGRATION_LOCK_KEY, WORKSPACE_LOCK_KEY } from './locks.js';

/**
 * Postgres schema migrations (ADR 0005 §6). The CLI owns the schema: SQL files ship in the npm
 * package under `migrations/NNNN_name.sql`; `workspace.schema_version` records the applied
 * level. Migrating is explicit (`migrate`, run by `orbitmap db migrate` / `init`) — connecting
 * never migrates; `checkSchema` only inspects and refuses.
 */

/** The database was written by a newer CLI. */
export const POSTGRES_SCHEMA_TOO_NEW = 'POSTGRES_SCHEMA_TOO_NEW';
/** The database is older than this CLI and must be migrated first. */
export const POSTGRES_SCHEMA_OUTDATED = 'POSTGRES_SCHEMA_OUTDATED';
/** The database is empty: `init` may migrate it, nothing else may use it. */
export const POSTGRES_NOT_INITIALISED = 'POSTGRES_NOT_INITIALISED';
/** A migration failed (the whole run was rolled back). */
export const POSTGRES_MIGRATION_FAILED = 'POSTGRES_MIGRATION_FAILED';
/** The connected role cannot migrate this database (nothing was attempted). */
export const POSTGRES_MIGRATION_FORBIDDEN = 'POSTGRES_MIGRATION_FORBIDDEN';
/** The member role does not exist and the migrating role cannot create it: a DBA must. */
export const POSTGRES_ROLE_BOOTSTRAP_REQUIRED = 'POSTGRES_ROLE_BOOTSTRAP_REQUIRED';
/** The `orbitmap` schema exists but is not an empty schema of the migrating login (possible takeover). */
export const POSTGRES_SCHEMA_FOREIGN = 'POSTGRES_SCHEMA_FOREIGN';
/** The member role name is taken by a role that is not a fresh, unused OrbitMap member role. */
export const POSTGRES_MEMBER_ROLE_EXISTS = 'POSTGRES_MEMBER_ROLE_EXISTS';
/** The server is older than PostgreSQL 13. */
export const POSTGRES_VERSION_UNSUPPORTED = 'POSTGRES_VERSION_UNSUPPORTED';
/** The login is not a member of this workspace (cannot read it). */
export const POSTGRES_ACCESS_DENIED = 'POSTGRES_ACCESS_DENIED';

/** The login lacks a right the operation needs: the error carries the SQL for an administrator. */
export const POSTGRES_ADMIN_REQUIRED = 'POSTGRES_ADMIN_REQUIRED';

/** The schema every OrbitMap object lives in (never `public`). */
export const ORBITMAP_SCHEMA = 'orbitmap';
/** PostgreSQL 13: `gen_random_uuid()` is built in (no pgcrypto). */
export const MIN_SERVER_VERSION_NUM = 130000;

const DEFAULT_LOCK_TIMEOUT_MS = 30_000;

export interface Migration {
  /** The schema level this migration brings the database to (from the file's `NNNN` prefix). */
  version: number;
  name: string;
  sql: string;
  /** `-- @older-cli-ok`: a CLI that does not know this migration may keep using the database. */
  olderCliOk: boolean;
  /** `-- @older-database-ok`: a CLI that ships this migration still works on a database without it. */
  olderDatabaseOk: boolean;
}

export interface MigrationOptions {
  /** Override the bundled migrations directory (tests). */
  migrationsDir?: string;
}

export interface MigrateOptions extends MigrationOptions {
  lockTimeoutMs?: number;
  /**
   * New workspace only: use this member role (a DBA created it, see POSTGRES_ROLE_BOOTSTRAP_REQUIRED)
   * instead of a freshly generated name. It must be `orbitmap_m_` + 16 hex, NOLOGIN, privilege-free
   * and have no members besides the migrating login.
   */
  memberRole?: string;
}

/**
 * The bundled migrations directory: `<package root>/migrations`. This module sits at
 * `src/adapters/postgres/` (vitest) or `dist/adapters/postgres/` (published) — both three
 * levels below the package root.
 */
export function bundledMigrationsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'migrations');
}

/** Read the migrations in order; they must be numbered 1..N without gaps. */
export function loadMigrations(dir: string = bundledMigrationsDir()): Migration[] {
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
  const migrations = files.map((file) => {
    const sql = readFileSync(join(dir, file), 'utf8');
    return {
      version: Number(file.slice(0, 4)),
      name: file.slice(5, -4),
      sql,
      olderCliOk: /^-- @older-cli-ok\b/m.test(sql),
      olderDatabaseOk: /^-- @older-database-ok\b/m.test(sql),
    };
  });
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new Error(`Migrations in ${dir} must be numbered 0001.. without gaps (found ${files[i]} at position ${i + 1}).`);
    }
  });
  return migrations;
}

/** The newest schema level this CLI knows. */
export function latestSchemaVersion(options: MigrationOptions = {}): number {
  return loadMigrations(options.migrationsDir).length;
}

export type SchemaState = 'empty' | 'current' | 'older' | 'newer';

export interface SchemaStatus {
  state: SchemaState;
  /** Applied level in the database (0 = empty). */
  current: number;
  /** Level this CLI brings a database to. */
  latest: number;
  /**
   * This CLI may work on the database: it is at this CLI's level, or the migrations in between
   * are declared compatible (ADR 0005 decision 6).
   */
  usable: boolean;
  /** Whether the connected role has the rights to run DDL here (own the schema objects). */
  canMigrate: boolean;
}

export const MEMBER_ROLE_PATTERN = /^orbitmap_m_[0-9a-f]{16}$/;

/**
 * Member role of a NEW workspace: `orbitmap_m_` + 16 random hex chars (27 characters, valid
 * unquoted; we quote anyway). Random, not derived from the database name: a database dropped
 * and recreated under the same name must not inherit the old role (and its members). Per
 * workspace, so people of one workspace are no members of another on the same cluster. The name
 * is persisted in workspace.member_role; a copy on the same server starts out with the same one,
 * until `orbitmap db own-role` gives it its own.
 */
export function newMemberRoleName(): string {
  return `orbitmap_m_${randomBytes(8).toString('hex')}`;
}

/**
 * A string literal for SQL text a person may read or run: safe whatever `standard_conforming_strings`
 * says (a value with a backslash becomes `E'...'` with the backslashes doubled). Statements this CLI
 * runs itself bind values as parameters; this is for the SQL it prints and for utility statements.
 */
export function quoteLiteral(value: string): string {
  const body = value.replace(/\0/g, '').replace(/'/g, "''");
  return value.includes('\\') ? `E'${body.replace(/\\/g, '\\\\')}'` : `'${body}'`;
}

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** Refuse a server older than PostgreSQL 13. */
async function assertSupportedServer(client: PgQueryable): Promise<void> {
  const res = await client.query(`SELECT pg_catalog.current_setting('server_version_num')::int AS server_version_num`);
  const num = Number(res.rows[0]?.['server_version_num']);
  if (!(num >= MIN_SERVER_VERSION_NUM)) {
    throw new OrbitMapAPIError(
      `OrbitMap needs PostgreSQL 13 or newer; this server reports version number ${Number.isFinite(num) ? num : 'unknown'}. ` +
        'Use a newer server.',
      POSTGRES_VERSION_UNSUPPORTED,
      409,
      { server_version_num: Number.isFinite(num) ? num : null, minimum: MIN_SERVER_VERSION_NUM },
    );
  }
}

/**
 * One row (`owner` oid) per owner of the `orbitmap` schema itself and of every object in it.
 * (Inlined as a subquery; no row at all when the schema does not exist.)
 */
const SCHEMA_OWNERS_SQL = `
  SELECT nspowner AS owner FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}'
  UNION SELECT relowner FROM pg_class WHERE relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
  UNION SELECT proowner FROM pg_proc WHERE pronamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
  UNION SELECT typowner FROM pg_type WHERE typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
  UNION SELECT oprowner FROM pg_operator WHERE oprnamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
  UNION SELECT collowner FROM pg_collation WHERE collnamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
  UNION SELECT conowner FROM pg_conversion WHERE connamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
  UNION SELECT cfgowner FROM pg_ts_config WHERE cfgnamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
  UNION SELECT dictowner FROM pg_ts_dict WHERE dictnamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
  UNION SELECT extowner FROM pg_extension WHERE extnamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')
  UNION SELECT stxowner FROM pg_statistic_ext WHERE stxnamespace = (SELECT oid FROM pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}')`;

/**
 * Existing-schema rule for migrating (ADR 0005): the schema, `workspace` and every other object
 * share ONE owner and current_user IS that owner. Anything else — a schema an attacker with
 * CREATE on the database prepared, a mixed-ownership one — would let the migration (run as a
 * possibly super-) user build on, and leave ownership of, objects somebody else controls.
 * Throws; returns quietly when the schema is absent or satisfies the rule.
 */
export async function assertSchemaOwnedByMe(client: PgQueryable): Promise<void> {
  const res = await client.query(
    `SELECT current_user AS me,
            (SELECT pg_catalog.array_agg(pg_catalog.pg_get_userbyid(o.owner)::text ORDER BY pg_catalog.pg_get_userbyid(o.owner)::text) FROM (${SCHEMA_OWNERS_SQL}) o) AS owners,
            (SELECT pg_catalog.bool_and(o.owner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) FROM (${SCHEMA_OWNERS_SQL}) o) AS all_mine`,
  );
  const row = res.rows[0];
  const owners = (row?.['owners'] ?? null) as string[] | null;
  if (!owners || owners.length === 0 || row?.['all_mine'] === true) return;
  const me = String(row?.['me']);
  if (owners.length > 1) {
    throw new OrbitMapAPIError(
      `The objects in schema ${ORBITMAP_SCHEMA} have more than one owner (${owners.join(', ')}). OrbitMap migrates only a schema ` +
        'whose schema, workspace table and every other object belong to ONE role — a second owner could replace or drop them. ' +
        'Inspect the objects, give them back to the workspace owner (ALTER ... OWNER TO) or remove the stranger ones, then run the command again.',
      POSTGRES_SCHEMA_FOREIGN,
      409,
      { schema: ORBITMAP_SCHEMA, owners },
    );
  }
  const owner = owners[0]!;
  throw new OrbitMapAPIError(
    `The schema ${ORBITMAP_SCHEMA} and everything in it is owned by ${owner}, but you are connected as ${me}. ` +
      `Migrations run only as the owner itself (not as a superuser or other member of its role): if ${owner} is the owner ` +
      `you trust, connect as ${owner}, or add \`options=-c%20role%3D${encodeURIComponent(owner)}\` to the query part of the connection ` +
      'URL (ORBITMAP_DATABASE_URL) so this login acts as the owner, then migrate again.',
    POSTGRES_MIGRATION_FORBIDDEN,
    403,
    { can_migrate: false, schema: ORBITMAP_SCHEMA, owner },
  );
}

/**
 * Inspect the database without changing anything. Safe for any connected role, DDL rights or
 * not: it reads the catalogs (never `to_regclass`, which raises on a schema the login cannot
 * use) and, for the version, `orbitmap.workspace` — which only members may select.
 * `canMigrate` is computed from real rights: when the `orbitmap` schema exists, current_user must
 * BE the single owner of the schema and of every object in it (oid equality, not role
 * membership — a superuser must `SET ROLE` the owner first); otherwise CREATE on the database.
 */
export async function schemaStatus(client: PgQueryable, options: MigrationOptions = {}): Promise<SchemaStatus> {
  const migrations = loadMigrations(options.migrationsDir);
  const latest = migrations.length;
  const probe = await client.query(
    `SELECT t.oid IS NOT NULL AS has_workspace,
            CASE WHEN n.oid IS NOT NULL THEN COALESCE(own.all_mine, false)
                 ELSE pg_catalog.has_database_privilege(current_user::text, pg_catalog.current_database()::text, 'CREATE') END AS can_migrate
       FROM (SELECT 1) one
       LEFT JOIN pg_namespace n ON n.nspname = '${ORBITMAP_SCHEMA}'
       LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'workspace' AND t.relkind = 'r'
       LEFT JOIN LATERAL (
         SELECT pg_catalog.bool_and(o.owner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) AS all_mine
           FROM (${SCHEMA_OWNERS_SQL}) o
       ) own ON n.oid IS NOT NULL`,
  );
  const canMigrate = probe.rows[0]?.['can_migrate'] === true;
  if (probe.rows[0]?.['has_workspace'] !== true) {
    return { state: 'empty', current: 0, latest, usable: false, canMigrate };
  }
  const { version, minCliSchema } = await readWorkspaceRow(client);
  return { ...compareLevels(version, minCliSchema, migrations), canMigrate };
}

/** Where the database stands against the migrations this CLI ships, and whether that is workable. */
function compareLevels(
  current: number,
  minCliSchema: number | undefined,
  migrations: readonly Migration[],
): Omit<SchemaStatus, 'canMigrate'> {
  const latest = migrations.length;
  if (current === latest) return { state: 'current', current, latest, usable: true };
  if (current > latest) {
    // The database says which older CLIs it still accepts; without that word, none.
    return { state: 'newer', current, latest, usable: minCliSchema !== undefined && minCliSchema <= latest };
  }
  return { state: 'older', current, latest, usable: migrations.slice(current).every((m) => m.olderDatabaseOk) };
}

/**
 * The level, the member role and the compatibility mark in one trip (one pinned statement batch,
 * see `pinnedQuery`). A login without access gets the clear refusal.
 */
async function readWorkspaceRow(
  client: PgQueryable,
): Promise<{ version: number; memberRole: string | undefined; minCliSchema: number | undefined }> {
  let row;
  try {
    // Through to_jsonb: a schema of another level that lacks or renamed a column must still reach
    // the clean level refusal, not a raw 42703.
    row = (
      await pinnedQuery(
        client,
        `SELECT w.schema_version, pg_catalog.to_jsonb(w) ->> 'member_role' AS member_role,
                (pg_catalog.to_jsonb(w) ->> 'min_cli_schema')::int AS min_cli_schema
           FROM ${ORBITMAP_SCHEMA}.workspace w`,
      )
    )[0];
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === '42501') {
      throw new OrbitMapAPIError(
        'This login is not a member of the OrbitMap workspace in this database, so it cannot read it. ' +
          'Ask a workspace admin to add you as a team member. If everybody lost access (a database restored ' +
          'from a backup has no member role), the workspace owner runs `orbitmap db migrate` to bring it back.',
        POSTGRES_ACCESS_DENIED,
        403,
      );
    }
    throw err;
  }
  const version = row?.['schema_version'];
  if (typeof version !== 'number') {
    throw new OrbitMapAPIError(
      `The database has an ${ORBITMAP_SCHEMA}.workspace table but no schema version: it is not an intact OrbitMap workspace.`,
      POSTGRES_MIGRATION_FAILED,
      409,
    );
  }
  const role = row?.['member_role'];
  const min = row?.['min_cli_schema'];
  return {
    version,
    memberRole: typeof role === 'string' && role !== '' ? role : undefined,
    minCliSchema: typeof min === 'number' ? min : undefined,
  };
}

const readVersion = async (client: PgQueryable): Promise<number> => (await readWorkspaceRow(client)).version;

export interface CheckedSchema extends SchemaStatus {
  /** Non-fatal findings for the operator (exact SQL included). */
  notices: string[];
}

const compact = (items: Array<string | null>): string[] => items.filter((x): x is string => x !== null);

/**
 * On connect: verify that this CLI can work on the schema — the same level, or a level apart by
 * compatible migrations only — otherwise refuse. Never migrates. Returns the status plus notices.
 */
export async function checkSchema(client: PgQueryable, options: MigrationOptions = {}): Promise<CheckedSchema> {
  // Two round trips on the way to `current` (one probe, one read of the workspace row): the
  // check runs in every CLI invocation, so each trip costs a full network latency.
  const migrations = loadMigrations(options.migrationsDir);
  const probe = await pinnedQuery(
    client,
    `SELECT pg_catalog.current_setting('server_version_num')::int AS server_version_num,
            t.oid IS NOT NULL AS has_workspace,
            CASE WHEN n.oid IS NOT NULL THEN COALESCE(own.all_mine, false)
                 ELSE pg_catalog.has_database_privilege(current_user::text, pg_catalog.current_database()::text, 'CREATE') END AS can_migrate,
            pg_catalog.current_database()::text AS db,
            pg_catalog.has_database_privilege('public'::text, pg_catalog.current_database()::text, 'CONNECT') AS pub
       FROM (SELECT 1) one
       LEFT JOIN pg_namespace n ON n.nspname = '${ORBITMAP_SCHEMA}'
       LEFT JOIN pg_class t ON t.relnamespace = n.oid AND t.relname = 'workspace' AND t.relkind = 'r'
       LEFT JOIN LATERAL (
         SELECT pg_catalog.bool_and(o.owner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) AS all_mine
           FROM (${SCHEMA_OWNERS_SQL}) o
       ) own ON n.oid IS NOT NULL`,
  );
  const row = probe[0] ?? {};
  const num = Number(row['server_version_num']);
  if (!(num >= MIN_SERVER_VERSION_NUM)) {
    throw new OrbitMapAPIError(
      `OrbitMap needs PostgreSQL 13 or newer; this server reports version number ${Number.isFinite(num) ? num : 'unknown'}. ` +
        'Use a newer server.',
      POSTGRES_VERSION_UNSUPPORTED,
      409,
      { server_version_num: Number.isFinite(num) ? num : null, minimum: MIN_SERVER_VERSION_NUM },
    );
  }
  const canMigrate = row['can_migrate'] === true;
  let status: SchemaStatus;
  let memberRole: string | undefined;
  if (row['has_workspace'] !== true) {
    status = { state: 'empty', current: 0, latest: migrations.length, usable: false, canMigrate };
  } else {
    const workspace = await readWorkspaceRow(client);
    status = { ...compareLevels(workspace.version, workspace.minCliSchema, migrations), canMigrate };
    memberRole = workspace.memberRole;
  }
  if (status.usable) {
    // every time, not only when migrating: a template copy or renamed database starts with a
    // fresh ACL (PUBLIC may connect) while keeping the old workspace.member_role
    return {
      ...status,
      notices: compact([
        levelNotice(status),
        connectNoticeText(String(row['db']), row['pub'] === true, memberRole ?? (await readMemberRole(client))),
      ]),
    };
  }
  switch (status.state) {
    case 'newer':
      throw new OrbitMapAPIError(
        `This database was migrated by a newer OrbitMap CLI (schema ${status.current}, this CLI knows ${status.latest}). ` +
          'Update the CLI: npm i -g orbitmap@latest',
        POSTGRES_SCHEMA_TOO_NEW,
        409,
        { schema_version: status.current, supported_version: status.latest },
      );
    case 'older':
      throw new OrbitMapAPIError(
        `This database is on schema ${status.current}, this CLI needs ${status.latest}. ` +
          (status.canMigrate
            ? 'Run `orbitmap db migrate`.'
            : 'This login cannot change the schema: run `orbitmap db migrate` with a login that owns the `orbitmap` schema.'),
        POSTGRES_SCHEMA_OUTDATED,
        409,
        { schema_version: status.current, required_version: status.latest, can_migrate: status.canMigrate },
      );
    default:
      throw new OrbitMapAPIError(
        'This database has no OrbitMap workspace yet. ' +
          (status.canMigrate
            ? 'Run `orbitmap init` to create it.'
            : 'This login cannot create it (it needs CREATE on the database): run `orbitmap init` with a login that has it.'),
        POSTGRES_NOT_INITIALISED,
        409,
        { can_migrate: status.canMigrate },
      );
  }
}

/** A usable database at another level than this CLI: nothing is blocked, somebody should catch up. */
function levelNotice(status: SchemaStatus): string | null {
  if (status.state === 'newer') {
    return (
      `The database is on schema ${status.current}, this CLI knows ${status.latest}. It keeps working; ` +
      'update when convenient: npm i -g orbitmap@latest'
    );
  }
  if (status.state === 'older') {
    return (
      `The database is on schema ${status.current}, this CLI ships ${status.latest}. Everything keeps working; ` +
      (status.canMigrate ? 'run `orbitmap db migrate`.' : 'the workspace owner should run `orbitmap db migrate`.')
    );
  }
  return null;
}

export interface MigrateResult {
  from: number;
  to: number;
  /** Things the migrating role could not do itself and an admin should (exact SQL included). */
  notices: string[];
}

/**
 * Apply every pending migration in ONE transaction that holds the migration advisory lock and
 * the workspace lock (transaction-level only, `SET LOCAL lock_timeout` — pooler-safe). DDL is
 * transactional in Postgres, so a failure leaves the database untouched. Idempotent;
 * concurrent runs serialise on the locks (the later one finds nothing to do). Refuses up front
 * — before changing anything — a server older than PostgreSQL 13, a database newer than this
 * CLI, a login without the rights to migrate, and a missing member role it cannot create.
 *
 * `client` must be ONE connection (a `pg.Client`), never a `pg.Pool`: BEGIN, the locks and the
 * migration must share a session.
 */
export async function migrate(client: PgConnection, options: MigrateOptions = {}): Promise<MigrateResult> {
  const migrations = loadMigrations(options.migrationsDir);
  const lockTimeoutMs = Math.max(1, Math.floor(options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS));
  if (options.memberRole !== undefined && !MEMBER_ROLE_PATTERN.test(options.memberRole)) {
    throw new OrbitMapAPIError(
      `The member role must be named orbitmap_m_ followed by 16 lower-case hex characters (got ${options.memberRole}).`,
      POSTGRES_MIGRATION_FAILED,
      400,
    );
  }
  // The name a NEW workspace gets (decided once, so the preflight and the transaction agree).
  const newRole = options.memberRole ?? newMemberRoleName();
  const newRoleKind: RoleKind = options.memberRole ? 'bootstrapped' : 'generated';

  // Preflight (read-only): refuse before changing anything.
  await pinnedRead(client, async () => {
    await assertSupportedServer(client);
    const status = await schemaStatus(client, options);
    if (status.state === 'newer') throw schemaTooNew(status.current, migrations.length);
    if (status.state !== 'current') {
      // precise refusals first (they name the owner / the foreign objects), then the generic one
      if (status.state === 'empty') await inspectSchema(client);
      else await assertSchemaOwnedByMe(client);
      if (!status.canMigrate) {
        throw new OrbitMapAPIError(
          'This login cannot migrate the database: it must be the owner of the `orbitmap` schema (or, for a new workspace, have CREATE on the database). ' +
            'Run `orbitmap db migrate` / `orbitmap init` with such a login.',
          POSTGRES_MIGRATION_FORBIDDEN,
          403,
          { can_migrate: false },
        );
      }
      if (status.state === 'empty') await prepareMemberRole(client, newRole, newRoleKind, false);
      else await prepareMemberRole(client, await readMemberRole(client), 'recorded', false);
    }
  });

  await client.query('BEGIN');
  let applying: string | null = null;
  try {
    // pooler-safe pin; every call below is also schema-qualified (CVE-2018-1058 class)
    await client.query('SET LOCAL search_path = pg_catalog, pg_temp');
    await client.query(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
    await client.query('SELECT pg_catalog.pg_advisory_xact_lock($1, $2)', [ADVISORY_NAMESPACE, MIGRATION_LOCK_KEY]);
    await client.query('SELECT pg_catalog.pg_advisory_xact_lock($1, $2)', [ADVISORY_NAMESPACE, WORKSPACE_LOCK_KEY]);

    // Re-read under the lock: a concurrent migration may have finished while we waited.
    const exists = await client.query(
      `SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                       WHERE n.nspname = '${ORBITMAP_SCHEMA}' AND c.relname = 'workspace') AS has_workspace`,
    );
    const hasWorkspace = exists.rows[0]?.['has_workspace'] === true;
    const from = hasWorkspace ? await readVersion(client) : 0;
    if (from > migrations.length) throw schemaTooNew(from, migrations.length);

    let role = hasWorkspace ? await readMemberRole(client) : newRole;
    if (from < migrations.length) {
      // The schema `orbitmap` is NOT on the search_path (pinned right after BEGIN): the migration qualifies every name.
      if (!hasWorkspace) {
        // Never adopt a schema somebody else prepared: a function in it could run with our rights.
        if ((await inspectSchema(client)) === 'absent') await client.query(`CREATE SCHEMA ${ORBITMAP_SCHEMA}`);
        await prepareMemberRole(client, role, newRoleKind, true);
      } else {
        await assertSchemaOwnedByMe(client);
        await prepareMemberRole(client, role, 'recorded', true);
      }
      await client.query(`SELECT pg_catalog.set_config('orbitmap.member_role', $1, true)`, [role]);
      for (const m of migrations.slice(from)) {
        applying = `${String(m.version).padStart(4, '0')}_${m.name}`;
        await client.query(m.sql);
        await client.query(LOCKDOWN_SQL);
        await client.query(`UPDATE ${ORBITMAP_SCHEMA}.workspace SET schema_version = $1`, [m.version]);
        // A strict migration shuts out every CLI that does not know it.
        if (!m.olderCliOk) {
          await client.query(`UPDATE ${ORBITMAP_SCHEMA}.workspace SET min_cli_schema = $1`, [m.version]);
        }
      }
      applying = null;
    }
    const notices = compact([await connectNotice(client, role)]);
    await client.query('COMMIT');
    return { from, to: Math.max(from, migrations.length), notices };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // connection already broken; the original error is the useful one
    }
    throw wrapMigrationError(err, applying);
  }
}

function schemaTooNew(found: number, known: number): OrbitMapAPIError {
  return new OrbitMapAPIError(
    `This database was migrated by a newer OrbitMap CLI (schema ${found}, this CLI knows ${known}). ` +
      'Update the CLI: npm i -g orbitmap@latest',
    POSTGRES_SCHEMA_TOO_NEW,
    409,
    { schema_version: found, supported_version: known },
  );
}

async function readMemberRole(client: PgQueryable): Promise<string> {
  const res = await client.query(`SELECT member_role FROM ${ORBITMAP_SCHEMA}.workspace`);
  const role = res.rows[0]?.['member_role'];
  if (typeof role !== 'string' || role === '') {
    throw new OrbitMapAPIError(
      `${ORBITMAP_SCHEMA}.workspace has no member_role: it is not an intact OrbitMap workspace.`,
      POSTGRES_MIGRATION_FAILED,
      409,
    );
  }
  return role;
}

async function roleExists(client: PgQueryable, role: string): Promise<boolean> {
  const res = await client.query('SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS present', [role]);
  return res.rows[0]?.['present'] === true;
}

/**
 * The schema state before a first migration. `absent`: create it. `empty`: a schema the migrating
 * login owns itself with no object in it: adopt it. Anything else is refused — a schema with
 * another owner, or any object in it (tables, functions, types, operators ...), may be a trap:
 * the migration runs as a (possibly super-) user, and a function planted in the schema could
 * run with that user's rights.
 */
async function inspectSchema(client: PgQueryable): Promise<'absent' | 'empty'> {
  const res = await client.query(
    `SELECT pg_catalog.pg_get_userbyid(n.nspowner) = current_user AS mine,
            (EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = n.oid)
             OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = n.oid)
             OR EXISTS (SELECT 1 FROM pg_type WHERE typnamespace = n.oid)
             OR EXISTS (SELECT 1 FROM pg_operator WHERE oprnamespace = n.oid)
             OR EXISTS (SELECT 1 FROM pg_collation WHERE collnamespace = n.oid)
             OR EXISTS (SELECT 1 FROM pg_conversion WHERE connamespace = n.oid)
             OR EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgnamespace = n.oid)
             OR EXISTS (SELECT 1 FROM pg_ts_dict WHERE dictnamespace = n.oid)
             OR EXISTS (SELECT 1 FROM pg_extension WHERE extnamespace = n.oid)) AS used,
            pg_catalog.pg_get_userbyid(n.nspowner) AS owner
       FROM pg_namespace n WHERE n.nspname = '${ORBITMAP_SCHEMA}'`,
  );
  const row = res.rows[0];
  if (!row) return 'absent';
  if (row['mine'] === true && row['used'] !== true) return 'empty';
  throw new OrbitMapAPIError(
    `The schema ${ORBITMAP_SCHEMA} already exists in this database` +
      (row['mine'] === true ? ' and contains objects' : ` and is owned by ${String(row['owner'])}`) +
      ', but there is no OrbitMap workspace in it. OrbitMap will not build on a schema it did not create ' +
      '(a function planted there could run with your rights). If it is not yours to keep, drop or rename it ' +
      `(DROP SCHEMA ${ORBITMAP_SCHEMA} CASCADE; / ALTER SCHEMA ${ORBITMAP_SCHEMA} RENAME TO ...;) and run the command again.`,
    POSTGRES_SCHEMA_FOREIGN,
    409,
    { schema: ORBITMAP_SCHEMA, owner: String(row['owner']) },
  );
}

/**
 * Where a member role name came from:
 *  - `recorded`: read from workspace.member_role (an existing workspace, or a template copy) —
 *    used as it is, created if it vanished;
 *  - `generated`: just drawn for a new workspace — must not exist, whatever it is;
 *  - `bootstrapped`: named by the caller (a DBA created it for us) — must be a fresh, inert role.
 */
type RoleKind = 'recorded' | 'generated' | 'bootstrapped';

/**
 * Make sure the member role is usable: it exists (and, for new workspaces, was never anybody
 * else's) or the migrating role can create it (superuser or CREATEROLE) — otherwise a database
 * administrator has to bootstrap it and the error carries the exact SQL. `create` false = check only.
 */
export async function prepareMemberRole(client: PgQueryable, role: string, kind: RoleKind, create: boolean): Promise<void> {
  const taken = (why: string) =>
    new OrbitMapAPIError(
      `The OrbitMap member role ${role} ${why}. A new workspace never reuses a role: ` +
        'drop it, or let OrbitMap draw a new name.',
      POSTGRES_MEMBER_ROLE_EXISTS,
      409,
      { member_role: role },
    );
  // PostgreSQL 16 grants the creating role (a CREATEROLE non-superuser DBA: RDS, Neon, Supabase) an
  // ADMIN-only membership in every role it creates; such a membership can neither use nor SET to
  // the role, so it does not count as a member. (PG 13-15 have no inherit/set columns.)
  const ver = await client.query(`SELECT pg_catalog.current_setting('server_version_num')::int AS num`);
  const adminOnlyFilter =
    Number(ver.rows[0]?.['num']) >= 160000
      ? ' AND NOT (m.admin_option AND NOT m.inherit_option AND NOT m.set_option)'
      : '';
  const found = await client.query(
    `SELECT r.rolcanlogin, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls,
            (SELECT pg_catalog.count(*)::int FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member
              WHERE m.roleid = r.oid AND u.rolname <> current_user${adminOnlyFilter}) AS other_members,
            (SELECT pg_catalog.count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
       FROM pg_roles r WHERE r.rolname = $1`,
    [role],
  );
  const row = found.rows[0];
  if (row) {
    if (kind === 'recorded') return;
    if (kind === 'generated') throw taken('already exists');
    if (
      row['rolcanlogin'] === true ||
      row['rolsuper'] === true ||
      row['rolcreaterole'] === true ||
      row['rolcreatedb'] === true ||
      row['rolreplication'] === true ||
      row['rolbypassrls'] === true ||
      Number(row['other_members']) > 0 ||
      Number(row['memberships']) > 0
    ) {
      throw taken('exists but is not a fresh NOLOGIN role without privileges, members or memberships');
    }
    return;
  }
  const me = await client.query(
    `SELECT current_user AS me, (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user) AS can_create`,
  );
  if (me.rows[0]?.['can_create'] !== true) {
    const who = String(me.rows[0]?.['me']);
    const sql = `CREATE ROLE ${quoteIdent(role)} NOLOGIN;\nGRANT ${quoteIdent(role)} TO ${quoteIdent(who)} WITH ADMIN OPTION;`;
    throw new OrbitMapAPIError(
      `The OrbitMap member role ${role} does not exist yet and ${who} cannot create roles. ` +
        `A database administrator (superuser or CREATEROLE) must run this once, then run the same command again:\n${sql}`,
      POSTGRES_ROLE_BOOTSTRAP_REQUIRED,
      403,
      { member_role: role, sql },
    );
  }
  if (create) await client.query(`CREATE ROLE ${quoteIdent(role)} NOLOGIN`);
}

/**
 * Notice for the operator while PUBLIC may still connect to this database. OrbitMap never
 * revokes it itself — in a shared database (Supabase's own roles, other applications) that could
 * lock others out; the schema privileges already keep non-members out of the workspace's data.
 * The SQL is the optional hardening: nobody but the member role may connect.
 */
async function connectNotice(client: PgQueryable, role: string): Promise<string | null> {
  const res = await client.query(
    `SELECT pg_catalog.current_database()::text AS db, pg_catalog.has_database_privilege('public'::text, pg_catalog.current_database()::text, 'CONNECT') AS pub`,
  );
  return connectNoticeText(String(res.rows[0]?.['db']), res.rows[0]?.['pub'] === true, role);
}

function connectNoticeText(db: string, publicCanConnect: boolean, role: string): string | null {
  if (!publicCanConnect) return null;
  const sql =
    `REVOKE CONNECT ON DATABASE ${quoteIdent(db)} FROM PUBLIC;\n` +
    `GRANT CONNECT ON DATABASE ${quoteIdent(db)} TO ${quoteIdent(role)};`;
  return (
    `Every login on this server can connect to database ${db} (CONNECT is granted to PUBLIC). ` +
    'Its OrbitMap data stays closed to non-members, so this is optional hardening; OrbitMap never applies it ' +
    'itself because it can lock other applications out of a shared database. ' +
    `The database owner may run (and add GRANT CONNECT for every other login that must keep access):\n${sql}`
  );
}

/**
 * Make `login` a member with access. From PostgreSQL 16 whether a membership gives access is an
 * option of the grant (it defaults to the login's own INHERIT attribute), so it is named.
 */
export async function grantMembership(client: PgQueryable, memberRole: string, login: string): Promise<string> {
  const res = await client.query(`SELECT pg_catalog.current_setting('server_version_num')::int AS num`);
  const inherit = Number(res.rows[0]?.['num']) >= 160000 ? ' WITH INHERIT TRUE' : '';
  return `GRANT ${quoteIdent(memberRole)} TO ${quoteIdent(login)}${inherit};`;
}

export interface RemovalOptions {
  /**
   * Also set the login to NOLOGIN. That is cluster-wide: the person can then open no database on
   * this server at all, so it is an explicit choice (default: only this workspace is closed).
   */
  disableLogin?: boolean;
}

/**
 * Removing a person (ADR 0005): run as the workspace owner. The REVOKE ends table access even in
 * a session that is still open, deactivating keeps their history attributable (current_actor()
 * refuses the login from then on) and the terminate ends their open sessions in this database
 * (on the whole server when the login itself is disabled). Users rows are never deleted.
 * One statement per element — the last one ends the open sessions.
 */
export function memberRemovalStatements(login: string, memberRole: string, options: RemovalOptions = {}): string[] {
  const lit = quoteLiteral;
  const here = options.disableLogin ? '' : ' AND datname = pg_catalog.current_database()';
  return [
    ...(options.disableLogin ? [`ALTER ROLE ${quoteIdent(login)} NOLOGIN;`] : []),
    `REVOKE ${quoteIdent(memberRole)} FROM ${quoteIdent(login)};`,
    `UPDATE ${ORBITMAP_SCHEMA}.users SET deactivated_at = pg_catalog.clock_timestamp() WHERE db_role = ${lit(login)} AND deactivated_at IS NULL;`,
    `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = ${lit(login)}${here} AND pid <> pg_catalog.pg_backend_pid();`,
  ];
}

/**
 * Appended by the runner after EVERY migration (inside its transaction; needs the setting
 * orbitmap.member_role). Idempotent. Closes whatever the migration just created to PUBLIC and to
 * the Supabase API roles (their default privileges hand them every new table), and sets the
 * default privileges of the migrating login for tables created by LATER migrations: members get
 * SELECT, INSERT and UPDATE (a migration that creates an append-only table must REVOKE UPDATE).
 * Per-schema default privileges cannot remove what is granted globally, which is why the explicit
 * revokes above run every time.
 *
 * Notes for authors of LATER migrations: default privileges cover TABLES only — a function a
 * migration adds must `GRANT EXECUTE ... TO` the member role explicitly (PUBLIC execute is revoked
 * on the schema's functions above). And a migration that UPDATEs workspace name/settings runs as
 * the migrating login, which must be registered in `orbitmap.users` for the attribution triggers.
 */
export const LOCKDOWN_SQL = `DO $lockdown$
DECLARE
  member text := pg_catalog.current_setting('orbitmap.member_role');
  g text;
  r text;
  t record;
BEGIN
  FOREACH r IN ARRAY ARRAY['PUBLIC', 'anon', 'authenticated', 'service_role'] LOOP
    IF r = 'PUBLIC' THEN
      g := 'PUBLIC';
    ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      g := pg_catalog.quote_ident(r);
    ELSE
      CONTINUE;
    END IF;
    EXECUTE pg_catalog.format('REVOKE ALL ON SCHEMA ${ORBITMAP_SCHEMA} FROM %s', g);
    EXECUTE pg_catalog.format('REVOKE ALL ON ALL TABLES IN SCHEMA ${ORBITMAP_SCHEMA} FROM %s', g);
    EXECUTE pg_catalog.format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${ORBITMAP_SCHEMA} FROM %s', g);
    EXECUTE pg_catalog.format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${ORBITMAP_SCHEMA} FROM %s', g);
    FOR t IN SELECT ty.oid::regtype::text AS name, ty.typtype FROM pg_type ty
              WHERE ty.typnamespace = '${ORBITMAP_SCHEMA}'::regnamespace AND ty.typtype IN ('d', 'e', 'r', 'm') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON %s %s FROM %s', CASE WHEN t.typtype = 'd' THEN 'DOMAIN' ELSE 'TYPE' END, t.name, g);
    END LOOP;
  END LOOP;
  ALTER DEFAULT PRIVILEGES IN SCHEMA ${ORBITMAP_SCHEMA} REVOKE ALL ON TABLES FROM PUBLIC;
  ALTER DEFAULT PRIVILEGES IN SCHEMA ${ORBITMAP_SCHEMA} REVOKE ALL ON SEQUENCES FROM PUBLIC;
  ALTER DEFAULT PRIVILEGES IN SCHEMA ${ORBITMAP_SCHEMA} REVOKE ALL ON FUNCTIONS FROM PUBLIC;
  EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA ${ORBITMAP_SCHEMA} GRANT SELECT, INSERT, UPDATE ON TABLES TO %I', member);
END
$lockdown$;`;

function wrapMigrationError(err: unknown, applying: string | null): unknown {
  if (err instanceof OrbitMapAPIError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === '55P03') {
    return new OrbitMapAPIError(
      'Another OrbitMap command is changing this workspace; gave up waiting for its lock. Try again.',
      LOCK_TIMEOUT,
      409,
    );
  }
  if (code === '42501') {
    return new OrbitMapAPIError(
      `This login lacks the rights for the migration (${message}). Run \`orbitmap db migrate\` with a login that owns the \`orbitmap\` schema.`,
      POSTGRES_MIGRATION_FAILED,
      403,
    );
  }
  return new OrbitMapAPIError(
    `Migration${applying ? ` ${applying}` : ''} failed and was rolled back: ${message}`,
    POSTGRES_MIGRATION_FAILED,
    500,
  );
}
