/**
 * `PgStore` — the Postgres implementation of {@link WorkspaceStore} (ADR 0005 decisions 2–6).
 *
 * The entity modules and the rules layer run unchanged on top of it; this file owns everything
 * that is Postgres: one connection per adapter, one transaction per adapter method (workspace
 * advisory lock first), the record ↔ row translation (`pg-records.ts`, contract in
 * `docs/postgres-store-mapping.md`), and the team identity (`pg-identity.ts`).
 *
 * Connection lifecycle: ONE `pg.Client` per store, opened lazily and reused by every method.
 * The CLI never calls a close: while no transaction is running the socket is `unref()`ed, so an
 * idle connection does not keep the process alive and a command exits as soon as it is done
 * (the server rolls back / cleans up the abandoned session). It is `ref()`ed for the duration of
 * a transaction, because an awaited query alone does not hold the event loop. Reconnecting per
 * transaction was rejected: a TLS handshake per adapter method costs more than the idle socket.
 * Adapter methods can run concurrently (`Promise.all([getTasks, getContext])`), so outermost
 * transactions are queued on that one connection.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { OrbitMapAPIError } from '../../errors.js';
import type { LogTarget } from '../../rules/reader.js';
import { validationError } from '../../rules/errors.js';
import { NOT_SUPPORTED_IN_LOCAL_MODE } from '../local/context.js';
import type { WorkLogEntry } from '../local/shapes.js';
import {
  AREA_SCOPED_KINDS,
  ENTITY_PREFIXES,
  type AreaFile,
  type ContentFor,
  type DocumentFile,
  type DocumentRecord,
  type EntityKind,
  type FoundEntity,
  type LocalRecord,
  type RecordFor,
  type WorkspaceFile,
} from '../local/types.js';
import {
  LOCAL_STORE_ERROR,
  LOCK_TIMEOUT,
  NOT_FOUND,
  formatEntityNumber,
  kindOfEntityNumber,
  randomEntityCode,
  slugify,
  type CreateAreaInput,
  type TransactionKind,
} from '../local/store.js';
import type { DocumentAreaLinks, WorkspaceStore } from '../local/workspace-store.js';
import type { HistoryResponse } from '../types.js';
import { connectPg, PIN_SEARCH_PATH, scrubSecrets, POSTGRES_CONNECTION_FAILED, type PgConnection } from './connection.js';
import { checkSchema, quoteLiteral } from './migrations.js';
import { inspectMemberAccess, memberAccessNotices } from './member-access.js';
import { readHistory } from './pg-history.js';
import { ADVISORY_NAMESPACE, WORKSPACE_LOCK_KEY } from './locks.js';
import { PgIdentity, type PgUserRow } from './pg-identity.js';
import {
  JSONB_COLUMNS,
  LOG_COLUMN,
  LIGHT_SELECT,
  SELECT,
  TABLE,
  USER_COLUMNS,
  agentsRefused,
  areaFromRow,
  codeOf,
  documentFromRow,
  fromRow,
  logFromRow,
  sameJson,
  toColumns,
  unknownUser,
  workspaceFromRow,
  type LinkSet,
  type Refs,
  type Row,
} from './pg-records.js';

/** A write found the record gone or replaced (same code the files store uses). */
const LOCAL_WRITE_CONFLICT = 'LOCAL_WRITE_CONFLICT';
/** Fresh codes tried before giving up — a clash among 31^6 codes is already rare. */
const CODE_ATTEMPTS = 10;

export interface PgStoreOptions {
  /** `postgres://…` URL of the workspace database. Never printed; errors are scrubbed of it. */
  url: string;
  /** The agent tool in use (`claude-code`, …): stored as the `*_client` label of every change. */
  client?: string;
  /** Wait for the workspace lock at most this long (default 10 s) → `LOCK_TIMEOUT`. */
  lockTimeoutMs?: number;
  /** Server-side cap on a transaction left idle (default 60 s). */
  idleInTransactionTimeoutMs?: number;
  /** Entity code source. Default {@link randomEntityCode}; tests inject one to force a clash. */
  generateCode?: () => string;
  /** Connection factory — tests only. Default {@link connectPg}. */
  connect?: (url: string) => Promise<PgConnection>;
}

interface TxState {
  store: PgStore;
  kind: TransactionKind;
  conn: PgConnection;
  /** The areas as of this transaction's first read of them (a handful of rows; see `areaRows`). */
  areaRows?: Row[];
}

/** Records a `light` listing handed out: scans only, never written back. */
const lightRecords = new WeakSet<object>();

/** The transaction the current async execution context runs in. */
const activeTx = new AsyncLocalStorage<TxState>();

function storeError(message: string): OrbitMapAPIError {
  return new OrbitMapAPIError(message, LOCAL_STORE_ERROR, 500);
}

/** Server-side session endings (SQLSTATE class 57 shutdown family + class 08 connection exceptions). */
const SESSION_ENDED_CODES: ReadonlySet<string> = new Set(['57P01', '57P02', '57P03', '57P05']);

/** The error says the connection itself is gone (not that a statement failed). */
function isConnectionError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (!e || typeof e !== 'object') return false;
  const code = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : '';
  return (
    NETWORK_ERROR_CODES.has(code) ||
    SESSION_ENDED_CODES.has(code) ||
    code.startsWith('08') ||
    /connection terminated|connection error|client has encountered a connection error|not queryable/i.test(message)
  );
}

/** Node socket errors that mean the connection to the server is gone. */
const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PgStore implements WorkspaceStore {
  /** Findings of the last `open()` for the operator (e.g. `CONNECT` still open to PUBLIC). */
  notices: string[] = [];

  private conn?: PgConnection;
  private header?: WorkspaceFile;
  /** Why the server ended the current/last session, when it said so while no query was running. */
  private sessionEnd?: unknown;
  private people?: PgIdentity;
  private tail: Promise<void> = Promise.resolve();
  private readonly lockTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly generateCode: () => string;

  constructor(private readonly options: PgStoreOptions) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
    this.idleTimeoutMs = options.idleInTransactionTimeoutMs ?? 60_000;
    this.generateCode = options.generateCode ?? randomEntityCode;
  }

  /** The workspace row as of the last {@link open} (schema version, name, slug). */
  get workspace(): WorkspaceFile {
    if (!this.header) throw storeError('The Postgres workspace has not been opened yet.');
    return this.header;
  }

  /** Refusals name this mode ("... is not available in Postgres mode"). */
  readonly modeName = 'Postgres';

  /** Document ↔ area links (ADR 0005 decision 7); the files store has no such capability. */
  readonly documentAreas: DocumentAreaLinks = {
    areasOf: (documentId) => this.documentAreaSlugs(documentId),
    allLinks: () => this.allDocumentAreaSlugs(),
    setAreas: (documentId, slugs) => this.setDocumentAreas(documentId, slugs),
  };

  /** Who is acting and who else exists; available once {@link open} has run. */
  get identity(): PgIdentity {
    if (!this.people) throw storeError('The Postgres workspace has not been opened yet.');
    return this.people;
  }

  // ── Connection ───────────────────────────────────────────────────────────

  private async connection(): Promise<PgConnection> {
    if (!this.conn) {
      const conn = await (this.options.connect ?? connectPg)(this.options.url);
      // A session the server closed while idle (pg_terminate_backend, idle_session_timeout, a
      // pooler, a restart) must not be reused: forget it, so the next call reconnects. The
      // listener also keeps an 'error' event on an idle connection from crashing the process.
      const forget = (): void => {
        if (this.conn === conn) this.conn = undefined;
      };
      conn.on?.('error', (err) => {
        // The server's own reason (FATAL 57P01, 25P03, …) arrives here when no query was running;
        // the next query then fails with a generic "not queryable". Keep the reason for the message.
        if (this.conn === conn && err && typeof err === 'object' && 'severity' in err) this.sessionEnd = err;
        forget();
      });
      conn.on?.('end', forget);
      this.sessionEnd = undefined;
      this.conn = conn;
    }
    return this.conn;
  }

  private socket(): { ref(): unknown; unref(): unknown } | undefined {
    const stream = (this.conn as unknown as { connection?: { stream?: { ref?: () => unknown; unref?: () => unknown } } } | undefined)
      ?.connection?.stream;
    return stream && typeof stream.ref === 'function' && typeof stream.unref === 'function'
      ? (stream as { ref(): unknown; unref(): unknown })
      : undefined;
  }

  /** Keep the process alive while a transaction runs. */
  private hold(): void {
    this.socket()?.ref();
  }

  /** Let the process exit while the connection is idle. */
  private idle(): void {
    this.socket()?.unref();
  }

  private discard(): void {
    const conn = this.conn;
    this.conn = undefined;
    conn?.end().catch(() => undefined);
  }

  /** Queue `fn` behind the transactions already running on this connection. */
  private async serialised<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Connect, verify the schema (never migrates), read the workspace row and build the identity.
   * Safe to call again: it re-reads the header and the people.
   */
  async open(): Promise<WorkspaceFile> {
    const current = activeTx.getStore();
    if (current && current.store === this) {
      // `serialised` would wait for the transaction that is calling it: a deadlock.
      throw storeError('Internal error: open() was called inside a store transaction (it opens its own).');
    }
    await this.serialised(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const conn = await this.connection();
          this.hold();
          try {
            this.notices = (await checkSchema(conn)).notices;
            await this.loadHeader(conn);
          } finally {
            this.idle();
          }
          return;
        } catch (err) {
          // A cached session the server dropped while idle: reconnect once (nothing ran yet).
          if (attempt === 0 && isConnectionError(err)) {
            this.discard();
            continue;
          }
          throw this.translate(err);
        }
      }
    });
    return this.header!;
  }

  /**
   * The people, the login and the workspace row in ONE round trip: a simple-protocol
   * multi-statement query answers one result per statement (and is one implicit transaction).
   * This runs on every CLI start, where each trip costs a full network latency. It runs outside a
   * store transaction on purpose: the implicit transaction is a consistent read, and the
   * `SET LOCAL` in front covers it without leaving anything on the session (see `pinnedQuery`).
   */
  private async loadHeader(conn: PgConnection): Promise<void> {
    const result = (await conn.query(
      `${PIN_SEARCH_PATH};
       SELECT id, number, name, email, db_role, (deactivated_at IS NOT NULL) AS deactivated
         FROM orbitmap.users ORDER BY number;
       SELECT session_user::text AS login;
       SELECT w.workspace_id, w.name, w.slug, w.description, w.settings, w.schema_version, w.created_at,
              da.slug AS default_area
         FROM orbitmap.workspace w LEFT JOIN orbitmap.areas da ON da.id = w.default_area_id`,
    )) as unknown as Array<{ rows: Row[] }>;
    const [peopleResult, loginResult, workspaceResult] = result.slice(1).map((r) => r.rows) as [Row[], Row[], Row[]];
    const users = peopleResult as unknown as PgUserRow[];
    const login = loginResult[0]!['login'] as string;
    if (this.people) this.people.load(users);
    else this.people = new PgIdentity(users, login);
    if (workspaceResult.length === 0) {
      throw OrbitMapAPIError.workspaceNotFound('The database has no OrbitMap workspace row.');
    }
    this.header = workspaceFromRow(workspaceResult[0]!);
  }

  /** The database's clock (inside the current transaction): what time-based rules compare against. */
  async now(): Promise<Date> {
    const rows = await this.q('SELECT clock_timestamp() AS now');
    return rows[0]!['now'] as Date;
  }

  documentLocation(_doc: DocumentFile): string | undefined {
    return undefined;
  }

  // ── Transactions (ADR 0005 §3) ───────────────────────────────────────────

  /**
   * One adapter method = one transaction. Outermost `write`: READ COMMITTED + the workspace
   * advisory lock; outermost `read`: READ ONLY REPEATABLE READ. A nested call joins (a write in
   * a read is a programming error, same as the files store). COMMIT on return, ROLLBACK on throw.
   */
  async transaction<T>(kind: TransactionKind, fn: () => Promise<T>): Promise<T> {
    const current = activeTx.getStore();
    if (current && current.store === this) {
      if (kind === 'write' && current.kind === 'read') {
        throw storeError(
          'Internal error: a write was attempted inside a read transaction ' +
            '(the adapter method is classified as read but writes).',
        );
      }
      return fn();
    }
    return this.serialised(() => this.outermost(kind, fn));
  }

  private beginSql(kind: TransactionKind): string {
    const settings = [
      'SET LOCAL search_path = pg_catalog, pg_temp',
      `SET LOCAL lock_timeout = '${Math.max(1, Math.floor(this.lockTimeoutMs))}ms'`,
      `SET LOCAL idle_in_transaction_session_timeout = '${Math.max(1, Math.floor(this.idleTimeoutMs))}ms'`,
    ];
    if (this.options.client) {
      settings.push(`SELECT pg_catalog.set_config('orbitmap.client', ${quoteLiteral(this.options.client)}, true)`);
    }
    if (kind === 'write') {
      settings.push(`SELECT pg_catalog.pg_advisory_xact_lock(${ADVISORY_NAMESPACE}, ${WORKSPACE_LOCK_KEY})`);
      return ['BEGIN ISOLATION LEVEL READ COMMITTED', ...settings].join('; ');
    }
    return ['BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ', ...settings].join('; ');
  }

  private async outermost<T>(kind: TransactionKind, fn: () => Promise<T>): Promise<T> {
    let began = false;
    let conn: PgConnection | undefined;
    try {
      conn = await this.connection();
      this.hold();
      began = true;
      try {
        await conn.query(this.beginSql(kind));
      } catch (err) {
        // The very first statement failed because the cached session is gone (the server closed it
        // while idle): nothing ran, so reconnect and begin again — once.
        if (!isConnectionError(err)) throw err;
        began = false;
        this.discard();
        conn = await this.connection();
        this.hold();
        began = true;
        await conn.query(this.beginSql(kind));
      }
      const result = await activeTx.run({ store: this, kind, conn }, fn);
      await conn.query('COMMIT');
      began = false;
      return result;
    } catch (err) {
      if (began && conn) await conn.query('ROLLBACK').catch(() => this.discard());
      throw this.translate(err);
    } finally {
      this.idle();
    }
  }

  /** Run a query on the current transaction; outside one it is a bug. */
  private async q(sql: string, params?: unknown[]): Promise<Row[]> {
    const tx = activeTx.getStore();
    if (!tx || tx.store !== this) {
      throw storeError('Internal error: a Postgres query ran outside a store transaction.');
    }
    return (await tx.conn.query(sql, params)).rows;
  }

  /** Writes are only legal inside a write transaction. */
  private assertWrite(): void {
    const tx = activeTx.getStore();
    if (!tx || tx.store !== this) {
      throw storeError('Internal error: a Postgres write ran outside a store transaction.');
    }
    if (tx.kind !== 'write') {
      throw storeError(
        'Internal error: a write was attempted inside a read transaction ' +
          '(the adapter method is classified as read but writes).',
      );
    }
  }

  /** Database and driver errors → the CLI's error codes. Everything else passes through. */
  private translate(err: unknown): unknown {
    if (err instanceof OrbitMapAPIError) return err;
    if (this.sessionEnd && isConnectionError(err) && !(err && typeof err === 'object' && 'severity' in err)) {
      err = this.sessionEnd;
      this.sessionEnd = undefined;
    }
    const e = err as { code?: unknown; message?: unknown; constraint?: unknown; severity?: unknown; routine?: unknown } | null;
    if (!e || typeof e !== 'object') return err;
    const message = scrubSecrets(typeof e.message === 'string' ? e.message : String(err), this.options.url);
    const code = typeof e.code === 'string' ? e.code : '';
    const constraint = typeof e.constraint === 'string' ? ` (${e.constraint})` : '';

    if ('severity' in e || 'routine' in e) {
      switch (code) {
        case '55P03':
          return new OrbitMapAPIError(
            `Another OrbitMap command held the workspace lock for more than ${this.lockTimeoutMs}ms. ` +
              'Run the command again.',
            LOCK_TIMEOUT,
            409,
          );
        case '23505':
          return new OrbitMapAPIError(`A record with the same value already exists${constraint}.`, 'CONFLICT', 409);
        // PostgreSQL 18+ reports a RESTRICT violation as 23001, older servers as 23503.
        case '23001':
        case '23503':
          return new OrbitMapAPIError(`A referenced record does not exist${constraint}.`, 'REFERENCE_NOT_FOUND', 422);
        case '23502':
        case '23514':
        case '22P02':
        case '22001':
        case '22007':
        case '22023':
          return validationError('Database constraint', `${message}${constraint}`);
        case '42501':
          return new OrbitMapAPIError(message, 'POSTGRES_ACCESS_DENIED', 403);
        case '25P03':
          this.discard();
          return new OrbitMapAPIError(
            'The server ended the transaction because it idled too long (idle_in_transaction_session_timeout). Run the command again.',
            POSTGRES_CONNECTION_FAILED,
            503,
          );
        case '57P01':
        case '57P02':
        case '57P03':
          this.discard();
          return new OrbitMapAPIError(
            'The Postgres server closed the workspace connection (an administrator ended the session, or the server is shutting down or restarting). Run the command again.',
            POSTGRES_CONNECTION_FAILED,
            503,
          );
        case '57P05':
          this.discard();
          return new OrbitMapAPIError(
            'The Postgres server closed the workspace connection after it sat idle (idle_session_timeout). Run the command again.',
            POSTGRES_CONNECTION_FAILED,
            503,
          );
        default:
          return new OrbitMapAPIError(`Postgres error ${code}: ${message}`, 'POSTGRES_ERROR', 500);
      }
    }
    if (NETWORK_ERROR_CODES.has(code) || /connection terminated|connection error/i.test(message)) {
      this.discard();
      return new OrbitMapAPIError(
        `Lost the connection to the Postgres workspace: ${message}`,
        POSTGRES_CONNECTION_FAILED,
        503,
      );
    }
    return err;
  }

  // ── People ───────────────────────────────────────────────────────────────

  private async loadUsers(): Promise<PgUserRow[]> {
    const rows = await this.q(
      `SELECT id, number, name, email, db_role, (deactivated_at IS NOT NULL) AS deactivated
         FROM orbitmap.users ORDER BY number`,
    );
    return rows as unknown as PgUserRow[];
  }

  /** Make sure every person a row names is known (a teammate may have been added since open). */
  private async knowUsers(rows: readonly Row[]): Promise<void> {
    for (const row of rows) {
      for (const column of USER_COLUMNS) {
        const value = row[column];
        if (typeof value === 'string' && !this.identity.knows(value)) {
          this.identity.load(await this.loadUsers());
          return;
        }
      }
    }
  }

  /** Findings about the people's access for `doctor` (kept out of `open()`: it costs queries). */
  async accessNotices(): Promise<string[]> {
    return this.transaction('read', async () =>
      memberAccessNotices(await inspectMemberAccess({ query: async (sql, values) => ({ rows: await this.q(sql, values) }) })),
    );
  }

  /** `orbitmap history`: the `orbitmap.changes` trail, newest first. */
  async changes(options: { ref?: string; limit: number }): Promise<HistoryResponse> {
    let recordId: string | undefined;
    if (options.ref) {
      const record = (await this.findEntity(options.ref))?.frontmatter ?? (await this.findDocumentBySlug(options.ref))?.frontmatter;
      if (!record) {
        throw new OrbitMapAPIError(`\`${options.ref}\` was not found in this workspace.`, NOT_FOUND, 404);
      }
      recordId = String((record as unknown as LocalRecord)['id']);
    }
    return readHistory((sql, params) => this.q(sql, params), { ...(recordId ? { recordId } : {}), limit: options.limit });
  }

  // ── Areas ────────────────────────────────────────────────────────────────

  /**
   * Every area, read once per transaction: the rules ask for the same few rows several times in a
   * command (scope, listing, lookup), and each query is a network round trip. The transaction is
   * the unit of consistency, so nothing is stale; `createArea` drops the copy.
   */
  private async areaRows(): Promise<Row[]> {
    const tx = activeTx.getStore();
    if (tx && tx.store === this && tx.areaRows) return tx.areaRows;
    const rows = await this.q('SELECT * FROM orbitmap.areas ORDER BY slug');
    if (tx && tx.store === this) tx.areaRows = rows;
    return rows;
  }

  async listAreas(): Promise<AreaFile[]> {
    return (await this.areaRows()).map(areaFromRow);
  }

  async readArea(slug: string): Promise<AreaFile> {
    const area = await this.tryReadArea(slug);
    if (!area) {
      throw new OrbitMapAPIError(`Area \`${slug}\` was not found in this workspace.`, NOT_FOUND, 404);
    }
    return area;
  }

  async tryReadArea(slug: string): Promise<AreaFile | undefined> {
    const row = (await this.areaRows()).find((candidate) => candidate['slug'] === slug);
    return row ? areaFromRow(row) : undefined;
  }

  async findAreaBySlug(slug: string): Promise<AreaFile | undefined> {
    return this.tryReadArea(slug);
  }

  async createArea(input: CreateAreaInput): Promise<AreaFile> {
    this.assertWrite();
    const slug = input.slug ?? slugify(input.name);
    const existing = await this.tryReadArea(slug);
    if (existing) return existing;
    const tx = activeTx.getStore();
    if (tx) delete tx.areaRows;
    await this.q(
      `INSERT INTO orbitmap.areas (id, slug, name, description, git_url, default_branch, agent_instructions_template)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7)`,
      [
        input.areaId ?? null,
        slug,
        input.name,
        input.description ?? '',
        input.gitUrl ?? null,
        input.defaultBranch ?? 'main',
        input.agentInstructionsTemplate ?? null,
      ],
    );
    return (await this.tryReadArea(slug))!;
  }

  // ── Link resolution ──────────────────────────────────────────────────────

  private refs(): Refs {
    const areaIds = new Map<string, string>();
    const linkIds = new Map<string, string>();
    return {
      area: async (slug) => {
        if (!slug) return null;
        const cached = areaIds.get(slug);
        if (cached) return cached;
        const rows = await this.q('SELECT id FROM orbitmap.areas WHERE slug = $1', [slug]);
        if (!rows[0]) {
          throw new OrbitMapAPIError(`Area \`${slug}\` was not found in this workspace.`, NOT_FOUND, 404);
        }
        areaIds.set(slug, rows[0]['id'] as string);
        return rows[0]['id'] as string;
      },
      link: async (kind, number) => {
        if (!number) return null;
        const cacheKey = `${kind}:${number.toLowerCase()}`;
        const cached = linkIds.get(cacheKey);
        if (cached) return cached;
        const prefixOk = number.slice(0, 3).toUpperCase() === `${ENTITY_PREFIXES[kind]}-`;
        const rows = prefixOk
          ? await this.q(`SELECT id FROM orbitmap.${TABLE[kind]} WHERE code = $1`, [codeOf(number)])
          : [];
        if (!rows[0]) {
          throw new OrbitMapAPIError(`\`${number}\` was not found in this workspace.`, NOT_FOUND, 404);
        }
        linkIds.set(cacheKey, rows[0]['id'] as string);
        return rows[0]['id'] as string;
      },
      assignee: (record) => {
        const agent = record['assigned_agent'];
        if (typeof agent === 'string' && agent.length > 0) throw agentsRefused(this.identity, agent);
        const value = record['assigned_user'];
        if (typeof value !== 'string' || value.length === 0) return null;
        const id = this.identity.idOfValue(value);
        if (!id) throw unknownUser(this.identity, value);
        return id;
      },
    };
  }

  // ── Entities ─────────────────────────────────────────────────────────────

  private paramOf(column: string, value: unknown): unknown {
    return JSONB_COLUMNS.has(column) ? JSON.stringify(value ?? {}) : value;
  }

  private placeholder(column: string, index: number): string {
    return JSONB_COLUMNS.has(column) ? `$${index}::jsonb` : `$${index}`;
  }

  /** Make the link tables of one owner match `links` (insert missing, delete removed). Returns whether anything changed. */
  private async syncLinks(ownerId: string, links: readonly LinkSet[]): Promise<boolean> {
    let changed = false;
    for (const link of links) {
      const where = link.discriminator ? ` AND ${link.discriminator.column} = $2` : '';
      const base: unknown[] = link.discriminator ? [ownerId, link.discriminator.value] : [ownerId];
      const current = (
        await this.q(`SELECT ${link.other}::text AS id FROM orbitmap.${link.table} WHERE ${link.owner} = $1${where}`, base)
      ).map((row) => row['id'] as string);
      const wanted = [...new Set(link.ids)];
      const add = wanted.filter((id) => !current.includes(id));
      const remove = current.filter((id) => !wanted.includes(id));
      if (remove.length > 0) {
        await this.q(
          `DELETE FROM orbitmap.${link.table} WHERE ${link.owner} = $1${where} AND ${link.other} = ANY($${base.length + 1}::uuid[])`,
          [...base, remove],
        );
        changed = true;
      }
      if (add.length > 0) {
        const extraColumn = link.discriminator ? `, ${link.discriminator.column}` : '';
        const extraValue = link.discriminator ? ', $3' : '';
        await this.q(
          `INSERT INTO orbitmap.${link.table} (${link.owner}, ${link.other}${extraColumn})
           SELECT $1, x${extraValue} FROM unnest($2::uuid[]) AS x`,
          link.discriminator ? [ownerId, add, link.discriminator.value] : [ownerId, add],
        );
        changed = true;
      }
    }
    return changed;
  }

  private async readById<K extends EntityKind>(kind: K, id: string): Promise<FoundEntity<K> | undefined> {
    const rows = await this.q(`${SELECT[kind]} WHERE e.id = $1`, [id]);
    await this.knowUsers(rows);
    return rows[0] ? fromRow(kind, rows[0], this.identity) : undefined;
  }

  async createEntity<K extends EntityKind>(
    kind: K,
    build: (entityNumber: string) => { frontmatter: RecordFor<K>; content: ContentFor<K> },
    options: { area?: string | null } = {},
  ): Promise<FoundEntity<K>> {
    this.assertWrite();
    // Draw a code and claim it in the registry; a taken code inserts nothing → draw again.
    let code: string | undefined;
    for (let attempt = 0; attempt < CODE_ATTEMPTS && !code; attempt++) {
      const candidate = this.generateCode().toLowerCase();
      const claimed = await this.q(
        'INSERT INTO orbitmap.entity_codes (code, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING code',
        [candidate, kind],
      );
      if (claimed.length > 0) code = candidate;
    }
    if (!code) throw storeError(`Could not find a free ${kind} number after ${CODE_ATTEMPTS} attempts.`);

    const { frontmatter, content } = build(formatEntityNumber(kind, code));
    const record = frontmatter as unknown as LocalRecord;
    if (AREA_SCOPED_KINDS.includes(kind) && !record['area']) {
      if (!options.area) throw storeError(`${kind} entities are area-scoped — an area slug is required.`);
      record['area'] = options.area;
    }
    const id = String(record['id']);
    const { columns, links } = await toColumns(kind, record, content, this.refs());
    const keys = ['id', 'code', ...Object.keys(columns)];
    const values = [id, code, ...Object.entries(columns).map(([key, value]) => this.paramOf(key, value))];
    await this.q(
      `INSERT INTO orbitmap.${TABLE[kind]} (${keys.join(', ')})
       VALUES (${keys.map((key, index) => this.placeholder(key, index + 1)).join(', ')})`,
      values,
    );
    await this.syncLinks(id, links);
    return (await this.readById(kind, id))!;
  }

  async tryReadEntity<K extends EntityKind>(
    kind: K,
    entityNumber: string,
    options: { area?: string | null } = {},
  ): Promise<FoundEntity<K> | undefined> {
    const number = entityNumber.trim();
    if (kindOfEntityNumber(number) !== kind) return undefined;
    const rows = await this.q(`${SELECT[kind]} WHERE e.code = $1`, [codeOf(number)]);
    await this.knowUsers(rows);
    if (!rows[0]) return undefined;
    const found = fromRow(kind, rows[0], this.identity);
    if (options.area && found.area !== options.area) return undefined;
    return found;
  }

  async findEntity(ref: string): Promise<FoundEntity | undefined> {
    const trimmed = ref.trim();
    const kind = kindOfEntityNumber(trimmed);
    if (kind) return this.tryReadEntity(kind, trimmed);
    if (UUID_RE.test(trimmed)) {
      for (const candidate of Object.keys(ENTITY_PREFIXES) as EntityKind[]) {
        const found = await this.readById(candidate, trimmed.toLowerCase());
        if (found) return found;
      }
      return undefined;
    }
    // A bare 6-character code is NOT resolved: the files store does not either (kind-prefixed
    // number or uuid only), and the two must answer alike.
    return undefined;
  }

  async requireEntity(ref: string): Promise<FoundEntity> {
    const found = await this.findEntity(ref);
    if (!found) {
      throw new OrbitMapAPIError(`\`${ref}\` was not found in this workspace.`, NOT_FOUND, 404);
    }
    return found;
  }

  readonly lightListing = true;

  async listEntities<K extends EntityKind>(
    kind: K,
    options: {
      area?: string | null;
      intent?: string | null;
      mission?: string | null;
      light?: boolean;
      numbers?: readonly string[];
      statuses?: readonly string[];
    } = {},
  ): Promise<FoundEntity<K>[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    const filter = (condition: string, value: unknown): void => {
      params.push(value);
      conditions.push(condition.replace('?', `$${params.length}`));
    };
    if (options.area && (kind === 'task' || kind === 'issue' || kind === 'vibe')) {
      filter('a.slug = ?', options.area);
    }
    if (kind === 'task' || kind === 'issue') {
      // `intent` / `mission` name the group the record is filed under: items linked directly to it.
      if (options.intent) filter('i.code = ?', codeOf(options.intent));
      else if (options.mission) filter('m.code = ?', codeOf(options.mission));
    }
    if (options.numbers) filter('e.code = ANY(?::text[])', options.numbers.map(codeOf));
    if (options.statuses && options.statuses.length > 0 && kind !== 'vibe') filter('e.status = ANY(?::text[])', options.statuses);
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const light = options.light === true && LIGHT_SELECT[kind] !== undefined;
    const rows = await this.q(`${light ? LIGHT_SELECT[kind] : SELECT[kind]}${where} ORDER BY e.code`, params);
    await this.knowUsers(rows);
    const files = rows.map((row) => fromRow(kind, row, this.identity));
    if (light) for (const file of files) lightRecords.add(file.frontmatter);
    return files;
  }

  async writeEntity<K extends EntityKind>(file: FoundEntity<K>): Promise<void> {
    this.assertWrite();
    if (lightRecords.has(file.frontmatter)) {
      // its description and instructions were never loaded: writing it would blank them
      throw storeError('Internal error: a record read without its bodies (light listing) was written back.');
    }
    const kind = file.kind;
    const record = file.frontmatter as unknown as LocalRecord;
    const id = String(record['id']);
    const label = String(record[`${kind}_number`] ?? id);
    const stored = (await this.q(`SELECT to_jsonb(t) AS j FROM orbitmap.${TABLE[kind]} t WHERE t.id = $1`, [id]))[0];
    if (!stored) {
      throw new OrbitMapAPIError(
        `${label} was removed by another command while this one ran. Nothing was written; run the command again.`,
        LOCAL_WRITE_CONFLICT,
        409,
      );
    }
    const current = stored['j'] as Record<string, unknown>;
    const { columns, links } = await toColumns(kind, record, file.content, this.refs());
    const changed = Object.keys(columns).filter((key) => !sameJson(columns[key] ?? null, current[key] ?? null));
    if (changed.length > 0) {
      const sets = changed.map((key, index) => `${key} = ${this.placeholder(key, index + 1)}`);
      await this.q(`UPDATE orbitmap.${TABLE[kind]} SET ${sets.join(', ')} WHERE id = $${changed.length + 1}`, [
        ...changed.map((key) => this.paramOf(key, columns[key])),
        id,
      ]);
    }
    const linksChanged = await this.syncLinks(id, links);
    if (changed.length === 0 && linksChanged) {
      // only a link table changed: touch the row so its updated_at (DB-stamped) moves
      await this.q(`UPDATE orbitmap.${TABLE[kind]} SET id = id WHERE id = $1`, [id]);
    }
    // Echo policy (mapping doc): the record the caller keeps shows what is stored.
    const reread = (await this.readById(kind, id))!;
    Object.assign(record, reread.frontmatter);
    file.content = reread.content;
    file.area = reread.area;
  }

  async deleteEntity(file: FoundEntity): Promise<void> {
    this.assertWrite();
    if (file.kind !== 'vibe') {
      throw new OrbitMapAPIError(
        `A ${file.kind} cannot be deleted in a Postgres workspace (cancel or archive it instead).`,
        NOT_SUPPORTED_IN_LOCAL_MODE,
        400,
      );
    }
    await this.q('DELETE FROM orbitmap.vibes WHERE id = $1', [String((file.frontmatter as LocalRecord)['id'])]);
  }

  // ── Work logs ────────────────────────────────────────────────────────────

  private async logTargetId(target: LogTarget): Promise<string | undefined> {
    const number = target.ref.trim();
    if (kindOfEntityNumber(number) !== target.kind) return undefined;
    const rows = await this.q(`SELECT id FROM orbitmap.${TABLE[target.kind]} WHERE code = $1`, [codeOf(number)]);
    return rows[0]?.['id'] as string | undefined;
  }

  private async logRows(target: LogTarget, targetId: string): Promise<WorkLogEntry[]> {
    const rows = await this.q(
      `SELECT type, content, metadata, author_id, client, created_at FROM orbitmap.work_logs
        WHERE ${LOG_COLUMN[target.kind]} = $1 ORDER BY id`,
      [targetId],
    );
    await this.knowUsers(rows);
    return rows.map((row) => logFromRow(row, this.identity));
  }

  async readWorkLog(target: LogTarget): Promise<WorkLogEntry[]> {
    const targetId = await this.logTargetId(target);
    return targetId ? this.logRows(target, targetId) : [];
  }

  async appendWorkLog(target: LogTarget, entries: readonly WorkLogEntry[]): Promise<number>;
  async appendWorkLog<T>(
    target: LogTarget,
    entries: (current: WorkLogEntry[]) => { entries: readonly WorkLogEntry[]; result: T },
  ): Promise<T>;
  async appendWorkLog<T>(
    target: LogTarget,
    entries:
      | readonly WorkLogEntry[]
      | ((current: WorkLogEntry[]) => { entries: readonly WorkLogEntry[]; result: T }),
  ): Promise<T | number> {
    this.assertWrite();
    const targetId = await this.logTargetId(target);
    if (!targetId) {
      throw new OrbitMapAPIError(`${target.ref} was not found in this workspace.`, NOT_FOUND, 404);
    }
    const current = await this.logRows(target, targetId);
    const planned = typeof entries === 'function' ? entries(current) : { entries, result: undefined };
    // Author and time are the database's (the entry's own values are ignored); the order is the
    // log sequence, assigned here under the workspace lock.
    for (const entry of planned.entries) {
      const metadata = entry.metadata && Object.keys(entry.metadata).length > 0 ? JSON.stringify(entry.metadata) : null;
      await this.q(
        `INSERT INTO orbitmap.work_logs (${LOG_COLUMN[target.kind]}, type, content, metadata)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [targetId, entry.type, entry.content, metadata],
      );
    }
    return typeof entries === 'function'
      ? (planned.result as T)
      : current.length + planned.entries.length;
  }

  // ── Documents ────────────────────────────────────────────────────────────

  async findDocumentBySlug(slug: string): Promise<DocumentFile | undefined> {
    const rows = await this.q('SELECT * FROM orbitmap.documents WHERE slug = $1', [slug]);
    await this.knowUsers(rows);
    return rows[0] ? documentFromRow(rows[0], this.identity) : undefined;
  }

  async listDocuments(): Promise<DocumentFile[]> {
    const rows = await this.q('SELECT * FROM orbitmap.documents ORDER BY slug');
    await this.knowUsers(rows);
    return rows.map((row) => documentFromRow(row, this.identity));
  }

  /**
   * Insert or update the document `frontmatter.id`. A content change adds a `document_versions`
   * row (with `options.changelog`); a metadata or status change adds a lifecycle row only when a
   * changelog is given. The record's `version` is checked against the stored one.
   */
  async writeDocument(
    frontmatter: DocumentRecord,
    body: string,
    options: { changelog?: string } = {},
  ): Promise<DocumentFile> {
    this.assertWrite();
    const id = frontmatter.id;
    const changelog = options.changelog && options.changelog.length > 0 ? options.changelog : null;
    const stored = (await this.q('SELECT * FROM orbitmap.documents WHERE id = $1', [id]))[0];

    if (!stored) {
      await this.q(
        `INSERT INTO orbitmap.documents (id, slug, title, type, status, version, content, context, source_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          frontmatter.slug,
          frontmatter.title,
          frontmatter.type,
          frontmatter.status,
          frontmatter.version,
          body,
          frontmatter.context ?? null,
          frontmatter.source_path ?? null,
        ],
      );
      await this.addVersion(id, frontmatter.version, 'content', frontmatter.title, body, changelog);
    } else {
      const storedVersion = stored['version'] as number;
      if (frontmatter.version !== storedVersion && frontmatter.version !== storedVersion + 1) {
        throw new OrbitMapAPIError(
          `Document has been modified. Expected version ${frontmatter.version - 1}, current is ${storedVersion}.`,
          'VERSION_CONFLICT',
          409,
          { expected_version: frontmatter.version - 1, current_version: storedVersion },
        );
      }
      const contentChanged = frontmatter.version === storedVersion + 1 || body !== stored['content'];
      const version = contentChanged ? storedVersion + 1 : storedVersion;
      const next: Record<string, unknown> = {
        title: frontmatter.title,
        type: frontmatter.type,
        status: frontmatter.status,
        context: frontmatter.context ?? null,
        source_path: frontmatter.source_path ?? null,
        ...(contentChanged ? { content: body, version } : {}),
      };
      const changed = Object.keys(next).filter((key) => next[key] !== stored[key]);
      if (changed.length > 0) {
        const sets = changed.map((key, index) => `${key} = $${index + 1}`);
        await this.q(`UPDATE orbitmap.documents SET ${sets.join(', ')} WHERE id = $${changed.length + 1}`, [
          ...changed.map((key) => next[key]),
          id,
        ]);
        if (contentChanged) {
          await this.addVersion(id, version, 'content', frontmatter.title, body, changelog);
        } else if (changelog) {
          await this.addVersion(id, version, 'lifecycle', frontmatter.title, null, changelog);
        }
      }
    }
    const rows = await this.q('SELECT * FROM orbitmap.documents WHERE id = $1', [id]);
    await this.knowUsers(rows);
    return documentFromRow(rows[0]!, this.identity);
  }

  private async addVersion(
    documentId: string,
    version: number,
    kind: 'content' | 'lifecycle',
    title: string,
    content: string | null,
    changelog: string | null,
  ): Promise<void> {
    await this.q(
      `INSERT INTO orbitmap.document_versions (document_id, version, kind, title, content, changelog)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [documentId, version, kind, title, content, changelog],
    );
  }

  /** Every link at once: document id → area slugs, sorted (a document with no link is absent). */
  private async allDocumentAreaSlugs(): Promise<Map<string, string[]>> {
    const rows = await this.q(
      `SELECT x.document_id, a.slug FROM orbitmap.document_areas x
         JOIN orbitmap.areas a ON a.id = x.area_id ORDER BY a.slug`,
    );
    const links = new Map<string, string[]>();
    for (const row of rows) {
      const id = row['document_id'] as string;
      links.set(id, [...(links.get(id) ?? []), row['slug'] as string]);
    }
    return links;
  }

  /** Area slugs a document is linked to (none = workspace-wide). */
  async documentAreaSlugs(documentId: string): Promise<string[]> {
    const rows = await this.q(
      `SELECT a.slug FROM orbitmap.document_areas x JOIN orbitmap.areas a ON a.id = x.area_id
        WHERE x.document_id = $1 ORDER BY a.slug`,
      [documentId],
    );
    return rows.map((row) => row['slug'] as string);
  }

  /** Make the document's area links exactly `slugs` (empty = workspace-wide). */
  async setDocumentAreas(documentId: string, slugs: readonly string[]): Promise<void> {
    this.assertWrite();
    const refs = this.refs();
    const ids: string[] = [];
    for (const slug of slugs) ids.push((await refs.area(slug))!);
    await this.syncLinks(documentId, [
      { table: 'document_areas', owner: 'document_id', other: 'area_id', ids },
    ]);
  }
}
