import { OrbitMapAPIError } from '../../errors.js';

export const POSTGRES_CONNECTION_FAILED = 'POSTGRES_CONNECTION_FAILED';

/** Minimal query surface the Postgres adapter needs — `pg.Client` satisfies it. */
export interface PgQueryable {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** Never resolve a name through a schema other logins can write to (CVE-2018-1058 class). */
export const PIN_SEARCH_PATH = 'SET LOCAL search_path = pg_catalog, pg_temp';

/** For a transaction that takes the workspace lock: neither wait for it nor hold it without end. */
export const TRANSACTION_TIMEOUTS =
  "SET LOCAL lock_timeout = '30s'; SET LOCAL idle_in_transaction_session_timeout = '60s'";

/**
 * Run one parameterless statement with the search_path pinned, in ONE round trip. A
 * multi-statement simple query is one implicit transaction, so the `SET LOCAL` covers the statement
 * and ends with it: nothing stays on the session, which behind a transaction pooler
 * (PgBouncer, Supavisor) belongs to the next client as well. Inside an open transaction it is
 * simply part of it.
 */
export async function pinnedQuery(client: PgQueryable, sql: string): Promise<Record<string, unknown>[]> {
  const results = (await client.query(`${PIN_SEARCH_PATH}; ${sql}`)) as unknown as Array<{ rows: Record<string, unknown>[] }>;
  return results[results.length - 1]!.rows;
}

/** Run `fn` inside one read-only transaction with the search_path pinned (same reason). */
export async function pinnedRead<T>(client: PgQueryable, fn: () => Promise<T>): Promise<T> {
  await client.query(`BEGIN READ ONLY; ${PIN_SEARCH_PATH}`);
  try {
    return await fn();
  } finally {
    // Nothing was written; ROLLBACK also closes a transaction an error aborted.
    await client.query('ROLLBACK').catch(() => undefined);
  }
}

/** A connected single-connection client (what `connectPg` returns). */
export interface PgConnection extends PgQueryable {
  /**
   * The backend pid of THIS session. A `pg.Client` has it, a `pg.Pool` does not — which is the
   * point: BEGIN, advisory locks and `SET LOCAL` only work on one session, so a Pool (whose
   * `query` may hop connections) is rejected at compile time.
   */
  readonly processID: number | null;
  end(): Promise<void>;
  /** Lifecycle events (`pg.Client` is an EventEmitter): `end` and `error` mean the session is gone. */
  on?(event: 'end' | 'error', listener: (...args: unknown[]) => void): unknown;
}

/**
 * The database name of a URL when its path is exactly one plain segment — otherwise
 * `undefined`. An unencoded `/` or `@` in a password splits the URL somewhere unexpected
 * (`postgres://u:12/pw@host/db` parses as host `u`, path `/pw@host/db`), so anything that is
 * not a single segment free of `@`, and any fragment, is not a database name and is never
 * shown. Decoding happens first: `%40` and `%2F` count too.
 */
export function plainDatabaseName(u: URL): string | undefined {
  if (u.hash) return undefined;
  const raw = u.pathname.replace(/^\//, '');
  if (!raw) return undefined;
  const name = safeDecode(raw);
  if (/[@/\\]/.test(name) || /[@/]/.test(raw)) return undefined;
  return name;
}

/**
 * `postgres://user:***@host:port/db` form of a connection URL — safe to show. Anything that
 * does not parse as a URL is replaced wholesale rather than echoed.
 */
export function maskDatabaseUrl(url: string): string {
  try {
    const u = new URL(url);
    const name = plainDatabaseName(u);
    if (name === undefined) return '<invalid database url>';
    const auth = u.username ? `${safeDecode(u.username)}:***@` : '';
    return `${u.protocol}//${auth}${u.host}/${u.pathname.slice(1)}`;
  } catch {
    return '<invalid database url>';
  }
}

/** Host and database name only — what `context`/`doctor` may show. */
export function describeDatabase(url: string): string {
  try {
    const u = new URL(url);
    if (plainDatabaseName(u) === undefined) return '<invalid database url>';
    return `${u.host}${u.pathname}`;
  } catch {
    return '<invalid database url>';
  }
}

/** `decodeURIComponent` that keeps the input when it is not valid percent-encoding (`100%pure`). */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Remove every trace of the URL's credentials from `text`: the whole URL, the password (raw and
 * decoded — each decoded on its own, a malformed escape never aborts the scrub), the
 * `password` / `sslpassword` query values (raw and decoded), any `(ssl)password=…` pair, and any
 * other `scheme://user:pass@` URL the text happens to contain.
 */
export function scrubSecrets(text: string, url: string): string {
  let out = text.split(url).join(maskDatabaseUrl(url));
  const secrets = new Set<string>();
  try {
    const u = new URL(url);
    if (u.password) {
      secrets.add(u.password);
      secrets.add(safeDecode(u.password));
    }
    for (const pair of u.search.replace(/^\?/, '').split('&')) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const key = safeDecode(pair.slice(0, eq)).toLowerCase();
      if (key !== 'password' && key !== 'sslpassword') continue;
      const raw = pair.slice(eq + 1);
      secrets.add(raw);
      secrets.add(safeDecode(raw.replace(/\+/g, ' ')));
      secrets.add(safeDecode(raw));
    }
  } catch {
    // unparsable URL: nothing finer to scrub
  }
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('***');
  }
  return out
    .replace(/((?:ssl)?password=)[^&\s]*/gi, '$1***')
    .replace(/(postgres(?:ql)?:\/\/[^\s:@/]*):[^\s@/]*@/gi, '$1:***@');
}

/**
 * pg options for a URL. TLS with certificate verification is the default (ADR 0005 §1); a
 * `sslmode=`, `ssl=` or `sslrootcert=` parameter in the URL takes over (pg's own parser then
 * decides, e.g. `sslmode=disable` for a local Docker Postgres).
 */
export function connectionOptions(url: string): { connectionString: string; ssl?: boolean } {
  let explicit = false;
  try {
    const params = new URL(url).searchParams;
    explicit = params.has('sslmode') || params.has('ssl') || params.has('sslrootcert');
  } catch {
    // pg will report the malformed URL; the message is scrubbed by connectPg
  }
  return explicit ? { connectionString: url } : { connectionString: url, ssl: true };
}

/** Give up on a server that does not answer (cloud mode caps a request the same way). */
export const CONNECT_TIMEOUT_MS = 15_000;

/** Why the connection failed, in words a person can act on; the raw text otherwise. */
function connectFailure(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  if (/^timeout expired$|connection terminated due to connection timeout/i.test(raw)) {
    return (
      `no answer in time. Check the host and port, that the server is running, ` +
      'and that a firewall or an IP allowlist lets this machine in.'
    );
  }
  if (/server does not support SSL connections/i.test(raw)) {
    return (
      `${raw}. For a database on this computer or on a network you trust, add ?sslmode=disable to the ` +
      'connection URL (&sslmode=disable when it already has parameters). For a server reached over the ' +
      'internet, turn TLS on at the server instead: without it everything travels unencrypted.'
    );
  }
  if (typeof code === 'string' && /^(SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_)/.test(code)) {
    return (
      `${raw} — the server's certificate is signed by a CA this machine does not know (managed providers such as ` +
      'RDS and Supabase may use their own). Download the CA certificate from the provider and add ' +
      'sslrootcert=/path/to/ca.crt to the connection URL.'
    );
  }
  return raw;
}

/**
 * Open ONE connection. No session-level setting is made (see {@link pinnedQuery}). `pg` is imported here, on the first connection — never at module top
 * level — so files and cloud mode pay nothing for it at startup (ADR 0005 §8). Errors are
 * scrubbed: the URL and password never reach a message.
 */
export async function connectPg(url: string, timeoutMs: number = CONNECT_TIMEOUT_MS): Promise<PgConnection> {
  try {
    const pg = (await import('pg')).default;
    const client = new pg.Client({ ...connectionOptions(url), connectionTimeoutMillis: timeoutMs });
    // An idle connection error must not crash the process with an unscrubbed stack.
    client.on('error', () => {});
    await client.connect();
    return client as unknown as PgConnection;
  } catch (err) {
    throw new OrbitMapAPIError(
      `Could not connect to the Postgres workspace at ${describeDatabase(url)}: ${scrubSecrets(connectFailure(err), url)}`,
      POSTGRES_CONNECTION_FAILED,
      503,
    );
  }
}
