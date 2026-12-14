import { resolve } from 'node:path';
import { loadConfig, resolveAgentSetting, type OrbitMapConfig } from './config.js';
import { OrbitMapAPIError } from './errors.js';
import { plainDatabaseName } from './adapters/postgres/connection.js';
import { loadDatabaseCredentials } from './credentials.js';
import { credentialsReadFilePath } from './paths.js';
import { parseDatabaseKey, resolveProjectConfigField } from './project-config.js';
import type { PgStore } from './adapters/postgres/pg-store.js';
import type { WorkspaceAdapter } from './adapters/types.js';

/**
 * Where a Postgres-mode invocation gets its database from (ADR 0005 decision 1).
 *
 * Deliberately free of any `pg` import: resolving a URL must cost nothing, and the driver is
 * loaded on the first connection only. Everything this module throws is written so that the URL
 * and the password never appear in it.
 */

export const DATABASE_NOT_CONFIGURED = 'DATABASE_NOT_CONFIGURED';
export const DATABASE_CREDENTIALS_MISSING = 'DATABASE_CREDENTIALS_MISSING';
export const INVALID_DATABASE_URL = 'INVALID_DATABASE_URL';
export const DATABASE_KEY_MISMATCH = 'DATABASE_KEY_MISMATCH';

export type DatabaseSource = 'env' | 'credentials';

export interface ResolvedDatabase {
  /** The connection URL — a SECRET. Hand it to the store, never print or log it. */
  url: string;
  /** `ORBITMAP_DATABASE_URL`, or the entry of `credentials.json` named by the project config. */
  source: DatabaseSource;
  /** The project config's `database` key (`host[:port]/dbname`), when it names one. */
  key?: string;
  /** Host (and port when the URL has one) — safe to show. */
  host: string;
  /** Database name — safe to show. */
  name: string;
}

/** Host and database name of a (validated) URL — the only parts `context`/`doctor` show. */
export function databaseParts(url: string): { host: string; name: string } {
  const u = new URL(url);
  let name = u.pathname.replace(/^\//, '');
  try {
    name = decodeURIComponent(name);
  } catch {
    // keep the raw segment
  }
  return { host: u.host, name };
}

/** URL parameters that say how to reach the server over TLS; none of them is a secret. */
const TLS_PARAMETERS = ['sslmode', 'ssl', 'sslrootcert', 'uselibpqcompat'];

/** The TLS parameters of a URL as a query string (`?sslmode=…`, or empty), for a command a teammate runs. */
export function tlsParameters(url: string): string {
  const kept = new URLSearchParams();
  const given = new URL(url).searchParams;
  for (const key of TLS_PARAMETERS) {
    const value = given.get(key);
    if (value !== null) kept.set(key, value);
  }
  // Shown inside single quotes in a shell command: URLSearchParams encodes a quote.
  const query = kept.toString();
  return query ? `?${query}` : '';
}

/**
 * The agent-tool label as it is stored: letters, digits, space and `. _ : @ / + -`, at most 64
 * characters. It comes from an environment variable or a committable file, so nothing else of
 * it reaches SQL.
 */
export function agentLabel(value: string | undefined): string | undefined {
  const label = (value ?? '').replace(/[^\p{L}\p{N} ._:@/+-]/gu, '').trim().slice(0, 64).trim();
  return label || undefined;
}

/** Parse `url` as a Postgres URL; the error names only where it came from, never the value. */
export function parseDatabaseUrl(url: string, where: string): { host: string; name: string } {
  const invalid = (): OrbitMapAPIError =>
    new OrbitMapAPIError(
      `${where} is not a valid Postgres connection URL (expected postgres://user:password@host[:port]/database). ` +
        'The value is not shown because it contains a password.',
      INVALID_DATABASE_URL,
      400,
    );
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw invalid();
  }
  if ((u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') || !u.hostname || u.pathname.length <= 1) {
    throw invalid();
  }
  // An unencoded `/` in the password moves the real host into the path, so the password would
  // never be found by the scrubber: refuse any URL whose path is not exactly one plain database
  // name (no `@`, no second segment), that has a fragment, or whose raw text has an `@` after the
  // authority's first `/`. The value is not echoed.
  const afterScheme = url.slice(url.indexOf('//') + 2);
  const slash = afterScheme.indexOf('/');
  if (plainDatabaseName(u) === undefined || url.includes('#') || (slash >= 0 && afterScheme.slice(slash).includes('@'))) {
    throw invalid();
  }
  return databaseParts(url);
}

/** `host[:port]/dbname` of a URL's parts with the default port made explicit, for comparing with a key. */
function comparable(host: string, name: string): string {
  const withPort = /:\d+$/.test(host) ? host : `${host}:5432`;
  return `${withPort.toLowerCase()}/${name}`;
}

/** Do the project's `database` key and a URL's address name the same database (default port implied)? */
export function sameDatabase(key: string, address: string): boolean {
  const normal = (value: string): string => {
    const slash = value.indexOf('/');
    return comparable(value.slice(0, slash), value.slice(slash + 1));
  };
  return normal(key) === normal(address);
}

const warnedMismatches = new Set<string>();

/**
 * The project's `database` key names the team database; the URL must point at the same host and
 * database, else nothing is connected. A stored entry that points elsewhere is a misfiled
 * credential. An env URL that does is usually one exported for ANOTHER team's project, and using
 * it would write this project's work there; when the two addresses are the same database (a
 * pooler, a tunnel), `ORBITMAP_ALLOW_DATABASE_MISMATCH=1` says so and a warning remains.
 */
function checkKeyMatchesUrl(key: string, parts: { host: string; name: string }, source: DatabaseSource): void {
  if (sameDatabase(key, `${parts.host}/${parts.name}`)) return;
  if (source === 'credentials') {
    throw new OrbitMapAPIError(
      `The stored connection for the database ${key} points at ${parts.host}/${parts.name}, which is not that ` +
        `database. Fix the entry in ${credentialsReadFilePath()} (nothing was connected).`,
      DATABASE_KEY_MISMATCH,
      400,
      { database: key },
    );
  }
  if ((process.env['ORBITMAP_ALLOW_DATABASE_MISMATCH'] ?? '').trim() !== '1') {
    throw new OrbitMapAPIError(
      `ORBITMAP_DATABASE_URL points at ${parts.host}/${parts.name}, but this project's "database" is ${key}. ` +
        'Nothing was connected. Unset ORBITMAP_DATABASE_URL to use the connection stored for this project, or, when ' +
        'both addresses are the same database (a pooler, a tunnel), set ORBITMAP_ALLOW_DATABASE_MISMATCH=1.',
      DATABASE_KEY_MISMATCH,
      400,
      { database: key, requested: `${parts.host}/${parts.name}` },
    );
  }
  const note = `${key}\u0000${parts.host}/${parts.name}`;
  if (warnedMismatches.has(note)) return;
  warnedMismatches.add(note);
  console.error(
    `[orbitmap] Warning: ORBITMAP_DATABASE_URL points at ${parts.host}/${parts.name}, but this project's ` +
      `"database" is ${key}. Using the URL from the environment.`,
  );
}

/**
 * The connection for this invocation, first match wins:
 *
 * 1. `ORBITMAP_DATABASE_URL` — needs no project config; must match the project's `database` key when there is one.
 * 2. the `databases[<key>]` entry of `~/.orbitmap/credentials.json`, where `<key>` is the
 *    nearest project config that sets `database` (per field, like every other key).
 *
 * A `database` key that carries credentials is refused whichever way the URL is supplied: a
 * password in a committable file is the leak to stop, not only a misconfiguration.
 */
export async function resolveDatabase(options: { cwd?: string } = {}): Promise<ResolvedDatabase> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const declared = resolveProjectConfigField('database', cwd);
  const key = declared ? parseDatabaseKey(declared.value) : undefined;

  const fromEnv = (process.env['ORBITMAP_DATABASE_URL'] ?? '').trim();
  if (fromEnv) {
    const parts = parseDatabaseUrl(fromEnv, 'ORBITMAP_DATABASE_URL');
    if (key) checkKeyMatchesUrl(key, parts, 'env');
    return { url: fromEnv, source: 'env', ...(key ? { key } : {}), ...parts };
  }

  if (!key) {
    throw new OrbitMapAPIError(
      'This project uses Postgres mode but no database is configured. Set "database" ' +
        '(host[:port]/dbname) in .orbitmap/config.json and keep its connection URL in ' +
        `${credentialsReadFilePath()}, or set ORBITMAP_DATABASE_URL.`,
      DATABASE_NOT_CONFIGURED,
      400,
    );
  }

  const stored = await loadDatabaseCredentials(key);
  if (!stored) {
    throw new OrbitMapAPIError(
      `No connection is stored for the database ${key} (set in ${declared!.file}). Add it to ` +
        `${credentialsReadFilePath()} under "databases", or set ORBITMAP_DATABASE_URL.`,
      DATABASE_CREDENTIALS_MISSING,
      400,
      { database: key },
    );
  }
  const parts = parseDatabaseUrl(stored.url, `The stored connection for ${key}`);
  checkKeyMatchesUrl(key, parts, 'credentials');
  return { url: stored.url, source: 'credentials', key, ...parts };
}

export interface PostgresStoreHandle {
  store: PgStore;
  database: ResolvedDatabase;
  /** The resolved `agent` setting, recorded as `orbitmap.client` on every change. */
  client?: string;
}

/**
 * A (not yet connected) {@link PgStore} for the current invocation. `pg-store.js` is imported
 * here, on demand, so non-Postgres commands never load it; the driver itself is loaded by the
 * store on its first connection.
 */
export async function createPostgresStore(
  options: { cwd?: string; config?: OrbitMapConfig } = {},
): Promise<PostgresStoreHandle> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const database = await resolveDatabase({ cwd });
  const config = options.config ?? (await loadConfig());
  const client = agentLabel(resolveAgentSetting(cwd, config));
  const { PgStore } = await import('./adapters/postgres/pg-store.js');
  const store = new PgStore({ url: database.url, ...(client ? { client } : {}) });
  return { store, database, ...(client ? { client } : {}) };
}

/** What `context` and `doctor` may say about an opened Postgres workspace: no URL, no password. */
export interface PostgresReport {
  database: {
    host: string;
    name: string;
    /** `env` (ORBITMAP_DATABASE_URL) or `credentials` (the stored entry for the project's key). */
    source: DatabaseSource;
    schema_version: number;
  };
  workspace: { slug: string; name: string };
  /** The person this database login is registered as. */
  person: { name: string; email: string | null; number: number };
}

/** Report on a store that has been opened (an adapter call or `store.open()` has run). */
export function describePostgresSession(store: PgStore, database: ResolvedDatabase): PostgresReport {
  const actor = store.identity.actor;
  const me = store.identity.users.find((user) => user.id === actor.id);
  return {
    database: {
      host: database.host,
      name: database.name,
      source: database.source,
      schema_version: store.workspace.schema_version,
    },
    workspace: { slug: store.workspace.slug, name: store.workspace.name },
    person: { name: actor.name, email: me?.email ?? null, number: Number(actor.id) },
  };
}

const sessions = new WeakMap<WorkspaceAdapter, { store: PgStore; database: ResolvedDatabase }>();

/** Remember the store behind a Postgres-mode adapter (`createAdapter` calls this). */
export function registerPostgresSession(
  adapter: WorkspaceAdapter,
  session: { store: PgStore; database: ResolvedDatabase },
): void {
  sessions.set(adapter, session);
}

/** The store and database an adapter from `createAdapter` runs on — `undefined` outside Postgres mode. */
export function postgresSessionOf(
  adapter: WorkspaceAdapter,
): { store: PgStore; database: ResolvedDatabase } | undefined {
  return sessions.get(adapter);
}
