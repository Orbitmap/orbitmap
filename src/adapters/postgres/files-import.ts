/**
 * Moving a files workspace into Postgres: everything in one transaction, or nothing.
 *
 * Numbers, links and dates stay as they are in the files. The database normally stamps dates and
 * authors itself, so the stamping triggers are off inside this transaction, which only the owner
 * of the schema may do. Every row is attributed to the person who runs the import; the change
 * trail stays on and says who moved the work and when.
 */
import { randomUUID } from 'node:crypto';

import { OrbitMapAPIError } from '../../errors.js';
import type { WorkLogEntry } from '../local/shapes.js';
import { ENTITY_PREFIXES, type EntityKind, type LocalRecord } from '../local/types.js';
import { PIN_SEARCH_PATH, TRANSACTION_TIMEOUTS, type PgConnection, type PgQueryable } from './connection.js';
import { instantOf, type FilesWorkspaceSource, type ImportCounts, type SourceRecord } from './files-import-source.js';
import { ADVISORY_NAMESPACE, WORKSPACE_LOCK_KEY } from './locks.js';
import { ORBITMAP_SCHEMA, POSTGRES_SCHEMA_OUTDATED, schemaStatus } from './migrations.js';
import { LOG_COLUMN, TABLE, codeOf, toColumns, type LinkSet, type Refs } from './pg-records.js';
import { lockTimeout } from './team.js';

/** Numbers or document slugs of the files are taken in the database. */
export const FILES_IMPORT_CONFLICT = 'FILES_IMPORT_CONFLICT';
/** This files workspace was moved before. */
export const FILES_IMPORT_DONE = 'FILES_IMPORT_DONE';
/** The connected role does not own the schema. */
export const FILES_IMPORT_FORBIDDEN = 'FILES_IMPORT_FORBIDDEN';
export const FILES_IMPORT_FAILED = 'FILES_IMPORT_FAILED';

/** Counter numbers of several kinds fit in one workspace from this level on. */
const REQUIRED_SCHEMA = 2;

/** The triggers that overwrite authors and dates. The change trail and the identity ids stay on. */
const STAMPING_TRIGGERS = [
  ['areas', 'areas_actor'],
  ['missions', 'missions_actor'],
  ['intents', 'intents_actor'],
  ['tasks', 'tasks_actor'],
  ['issues', 'issues_actor'],
  ['issues', 'issues_resolver'],
  ['ideas', 'ideas_actor'],
  ['documents', 'documents_actor'],
  ['vibes', 'vibes_actor'],
  ['work_logs', 'work_logs_actor'],
  ['document_versions', 'document_versions_actor'],
] as const;

/** Foreign-key order: what a row points to is there first. */
const KIND_ORDER: readonly EntityKind[] = ['mission', 'intent', 'task', 'issue', 'idea', 'vibe'];

const CLOSED_ISSUE: ReadonlySet<unknown> = new Set(['resolved', 'wont_fix', 'duplicate']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Json = Record<string, unknown>;

export interface FilesImportResult {
  counts: ImportCounts;
  /** Missions that were active in the files and arrived as `new`: a workspace has one active mission. */
  deactivatedMissions: string[];
}

/** Whether this files workspace was moved into the connected database before. */
export async function wasImported(client: PgQueryable, workspaceId: string): Promise<boolean> {
  const res = await client.query(
    `SELECT COALESCE(settings -> 'imported_workspaces', '[]'::jsonb) @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('workspace_id', $1::text)) AS done
       FROM ${ORBITMAP_SCHEMA}.workspace`,
    [workspaceId],
  );
  return res.rows[0]?.['done'] === true;
}

/** The role that owns the workspace: the only one that can move files into it. */
export async function workspaceOwner(client: PgQueryable): Promise<string> {
  const res = await client.query(
    `SELECT pg_catalog.pg_get_userbyid(nspowner)::text AS owner FROM pg_catalog.pg_namespace WHERE nspname = '${ORBITMAP_SCHEMA}'`,
  );
  return String(res.rows[0]?.['owner'] ?? '');
}

/**
 * Write a checked source (`validateFilesWorkspace` found nothing) into the workspace of this
 * connection. On any error the database is as it was, trigger state included.
 */
export async function importFilesWorkspace(
  conn: PgConnection,
  source: FilesWorkspaceSource,
  options: { agentLabel?: string } = {},
): Promise<FilesImportResult> {
  try {
    await conn.query('BEGIN');
    await conn.query(PIN_SEARCH_PATH);
    await conn.query(TRANSACTION_TIMEOUTS);
    await conn.query('SELECT pg_catalog.pg_advisory_xact_lock($1, $2)', [ADVISORY_NAMESPACE, WORKSPACE_LOCK_KEY]);
    if (options.agentLabel) {
      await conn.query(`SELECT pg_catalog.set_config('orbitmap.client', $1, true)`, [options.agentLabel]);
    }
    await assertImportable(conn, source);

    await toggleStamping(conn, 'DISABLE');
    const deactivatedMissions = await writeRows(conn, source);
    await toggleStamping(conn, 'ENABLE');
    await assertTriggersOn(conn);

    await conn.query(
      `UPDATE ${ORBITMAP_SCHEMA}.workspace
          SET settings = settings || pg_catalog.jsonb_build_object('imported_workspaces',
                COALESCE(settings -> 'imported_workspaces', '[]'::jsonb)
                || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('workspace_id', $1::text, 'at', pg_catalog.now())))`,
      [source.workspaceId],
    );
    await conn.query('COMMIT');
    return { counts: source.counts, deactivatedMissions };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => undefined); // the connection is gone: the server rolls back
    throw lockTimeout(err) ?? err;
  }
}

async function assertImportable(conn: PgConnection, source: FilesWorkspaceSource): Promise<void> {
  const status = await schemaStatus(conn);
  if (!status.canMigrate) {
    const owner = await workspaceOwner(conn);
    throw new OrbitMapAPIError(
      `Only the workspace owner (login ${owner}) can move files into this workspace.`,
      FILES_IMPORT_FORBIDDEN,
      403,
      { owner },
    );
  }
  if (status.current < REQUIRED_SCHEMA) {
    throw new OrbitMapAPIError(
      `This database is on schema ${status.current}; moving files into it needs schema ${REQUIRED_SCHEMA}. ` +
        'Run `orbitmap db migrate` first.',
      POSTGRES_SCHEMA_OUTDATED,
      409,
      { current: status.current, required: REQUIRED_SCHEMA },
    );
  }
  if (await wasImported(conn, source.workspaceId)) {
    throw new OrbitMapAPIError(
      `The files workspace "${source.name}" was moved into this database before. Nothing was moved again.`,
      FILES_IMPORT_DONE,
      409,
      { workspace_id: source.workspaceId },
    );
  }

  const taken = await conn.query(
    `SELECT code::text AS code, kind FROM ${ORBITMAP_SCHEMA}.entity_codes WHERE code::text = ANY($1::text[])`,
    [source.records.map((record) => codeOf(record.number))],
  );
  // A random code is unique across kinds, a counter number (leading 0) within its kind.
  const takenBy = (record: SourceRecord): boolean =>
    taken.rows.some((row) => row['code'] === codeOf(record.number) && (row['kind'] === record.kind || !codeOf(record.number).startsWith('0')));
  const numbers = taken.rows.length === 0 ? [] : source.records.filter(takenBy).map((record) => record.number);
  const documents = (
    await conn.query(`SELECT slug FROM ${ORBITMAP_SCHEMA}.documents WHERE slug = ANY($1::text[]) ORDER BY slug`, [
      source.documents.map((doc) => doc.frontmatter.slug),
    ])
  ).rows.map((row) => String(row['slug']));
  if (numbers.length > 0 || documents.length > 0) {
    throw new OrbitMapAPIError(
      'Some of this work has numbers or document slugs that are taken in the database, so nothing was moved. ' +
        [
          ...(numbers.length > 0 ? [`Taken numbers: ${numbers.join(', ')}.`] : []),
          ...(documents.length > 0 ? [`Taken document slugs: ${documents.join(', ')}.`] : []),
        ].join(' '),
      FILES_IMPORT_CONFLICT,
      409,
      { numbers, documents },
    );
  }
}

async function toggleStamping(conn: PgConnection, action: 'ENABLE' | 'DISABLE'): Promise<void> {
  for (const [table, trigger] of STAMPING_TRIGGERS) {
    await conn.query(`ALTER TABLE ${ORBITMAP_SCHEMA}.${table} ${action} TRIGGER ${trigger}`);
  }
}

async function assertTriggersOn(conn: PgConnection): Promise<void> {
  const off = await conn.query(
    `SELECT t.tgname::text AS name
       FROM pg_catalog.pg_trigger t
       JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = '${ORBITMAP_SCHEMA}' AND NOT t.tgisinternal AND t.tgenabled <> 'O'
      ORDER BY 1`,
  );
  if (off.rows.length > 0) {
    throw failed(`these database triggers are switched off: ${off.rows.map((row) => String(row['name'])).join(', ')}`);
  }
}

function failed(reason: string): OrbitMapAPIError {
  return new OrbitMapAPIError(`The files could not be moved: ${reason}. Nothing was moved.`, FILES_IMPORT_FAILED, 409);
}

// ── Rows ────────────────────────────────────────────────────────────────────

async function writeRows(conn: PgConnection, source: FilesWorkspaceSource): Promise<string[]> {
  const me = String((await conn.query(`SELECT ${ORBITMAP_SCHEMA}.current_actor()::text AS id`)).rows[0]!['id']);
  const ids = await idPicker(conn, source);

  // Areas: one that exists under the same slug is shared, and keeps its own description.
  const areaIds = new Map<string, string>();
  const existing = await conn.query(`SELECT id::text AS id, slug FROM ${ORBITMAP_SCHEMA}.areas`);
  for (const row of existing.rows) areaIds.set(String(row['slug']), String(row['id']));
  const areaRows: Json[] = [];
  for (const { slug, area } of source.areas) {
    if (areaIds.has(slug)) continue;
    const id = ids(area.area_id);
    areaIds.set(slug, id);
    areaRows.push({
      id,
      slug,
      name: area.name,
      description: area.description ?? '',
      git_url: area.git_url || null,
      default_branch: area.default_branch || 'main',
      agent_instructions_template: area.agent_instructions_template ?? null,
      settings: area.settings || {},
      created_by: me,
      ...datesOf(area),
    });
  }
  await insert(conn, 'areas', areaRows);

  await insert(
    conn,
    'entity_codes',
    source.records.map((record) => ({ code: codeOf(record.number), kind: record.kind })),
  );

  const rowIds = new Map(source.records.map((record) => [record.number, ids((record.frontmatter as { id?: unknown }).id)]));
  const { kept, deactivated } = await pickActiveMission(conn, source);

  const logs: Array<{ at: number; row: Json }> = [];
  const links = new Map<string, Json[]>([
    ['intent_areas', []],
    ['task_relationships', []],
    ['idea_areas', []],
  ]);
  for (const kind of KIND_ORDER) {
    const rows: Json[] = [];
    for (const record of source.records.filter((item) => item.kind === kind)) {
      const id = rowIds.get(record.number)!;
      const fm = withoutBlanks(record.frontmatter as unknown as LocalRecord);
      const entries = [...record.log];
      if (deactivated.includes(record.number)) {
        fm['status'] = 'new';
        entries.push(deactivationNote(kept));
      }
      const mapped = await toColumns(kind, fm, record.content, refsFor(record, areaIds, rowIds, me));
      rows.push({ id, code: codeOf(record.number), ...mapped.columns, ...stampsOf(record, me) });
      for (const link of mapped.links) links.get(link.table)!.push(...linkRows(id, link));
      collectLogs(logs, kind, id, entries, me);
    }
    await insert(conn, TABLE[kind], rows);
  }
  for (const [table, rows] of links) await insert(conn, table, rows);

  const documents = source.documents.map(({ frontmatter, body }) => ({
    id: ids(frontmatter.id),
    slug: frontmatter.slug,
    title: frontmatter.title,
    type: frontmatter.type,
    status: frontmatter.status,
    version: frontmatter.version,
    content: body,
    context: frontmatter.context ?? null,
    source_path: frontmatter.source_path ?? null,
    created_by: me,
    updated_by: me,
    ...datesOf(frontmatter),
  }));
  await insert(conn, 'documents', documents);
  await insert(
    conn,
    'document_versions',
    documents.map((doc) => ({
      document_id: doc.id,
      version: doc.version,
      kind: 'content',
      title: doc.title,
      content: doc.content,
      changelog: 'Moved from local files',
      author_id: me,
      created_at: doc.updated_at,
    })),
  );

  // The log is read by sequence. The sort is stable, so entries of one record keep the file order.
  logs.sort((a, b) => a.at - b.at);
  await insert(
    conn,
    'work_logs',
    logs.map((log) => log.row),
  );
  return deactivated;
}

/** One statement per table. The rows go in as one JSON parameter, in order. */
async function insert(conn: PgConnection, table: string, rows: readonly Json[]): Promise<void> {
  if (rows.length === 0) return;
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].join(', ');
  const res = await conn.query(
    `WITH written AS (
       INSERT INTO ${ORBITMAP_SCHEMA}.${table} (${columns})
       SELECT ${columns}
         FROM pg_catalog.json_populate_recordset(NULL::${ORBITMAP_SCHEMA}.${table}, $1::json) WITH ORDINALITY AS source_rows
        ORDER BY ordinality
       RETURNING 1
     ) SELECT pg_catalog.count(*)::int AS n FROM written`,
    [JSON.stringify(rows)],
  );
  const written = Number(res.rows[0]?.['n']);
  if (written !== rows.length) throw failed(`${written} of ${rows.length} rows arrived in ${table}`);
}

/** The id a file names, or a new one when it names none, a repeated one, or one the database has. */
async function idPicker(conn: PgConnection, source: FilesWorkspaceSource): Promise<(id: unknown) => string> {
  const named = [
    ...source.areas.map(({ area }) => area.area_id as unknown),
    ...source.records.map((record) => (record.frontmatter as { id?: unknown }).id),
    ...source.documents.map((doc) => doc.frontmatter.id as unknown),
  ].filter((id): id is string => typeof id === 'string' && UUID.test(id));
  const tables = ['areas', ...Object.values(TABLE), 'documents'];
  const res = await conn.query(
    tables.map((table) => `SELECT id::text AS id FROM ${ORBITMAP_SCHEMA}.${table} WHERE id = ANY($1::uuid[])`).join(' UNION ALL '),
    [named],
  );
  const used = new Set(res.rows.map((row) => String(row['id'])));
  return (id) => {
    const picked = typeof id === 'string' && UUID.test(id) && !used.has(id) ? id : randomUUID();
    used.add(picked);
    return picked;
  };
}

/** A blank value in a file means "none". */
function withoutBlanks(record: LocalRecord): LocalRecord {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, value === '' ? null : value]));
}

function datesOf(record: LocalRecord): { created_at: string; updated_at: string } {
  const created = instantOf(record['created_at'])!.toISOString();
  return { created_at: created, updated_at: instantOf(record['updated_at'])?.toISOString() ?? created };
}

/** The author columns differ per table; the person who moves the work is in all of them. */
function stampsOf(record: SourceRecord, me: string): Json {
  const fm = record.frontmatter as unknown as LocalRecord;
  const dates = datesOf(fm);
  if (record.kind === 'vibe') return { author_id: me, ...dates };
  if (record.kind !== 'issue') return { created_by: me, updated_by: me, ...dates };
  const closed = CLOSED_ISSUE.has(fm['status']);
  const closing = record.log.filter((entry) => entry.type === 'status_change' && entry.metadata?.['to'] === fm['status']).at(-1);
  return {
    reported_by: me,
    updated_by: me,
    resolved_by: closed ? me : null,
    resolved_at: closed ? (closing ? instantOf(closing.created_at)!.toISOString() : dates.updated_at) : null,
    ...dates,
  };
}

function refsFor(
  record: SourceRecord,
  areaIds: ReadonlyMap<string, string>,
  rowIds: ReadonlyMap<string, string>,
  me: string,
): Refs {
  return {
    area: async (slug) => (slug ? areaIds.get(slug)! : null),
    link: async (kind, number) => (number ? rowIds.get(`${ENTITY_PREFIXES[kind]}-${codeOf(number)}`)! : null),
    assignee: (fm) => {
      if (!fm['assigned_agent'] && !fm['assigned_user']) return null;
      // Files mode gives every new task to its one local agent: an untaken task stays free to take.
      return record.kind === 'task' && (fm['status'] === 'backlog' || fm['status'] === 'todo') ? null : me;
    },
  };
}

function linkRows(owner: string, link: LinkSet): Json[] {
  return [...new Set(link.ids)].map((id) => ({
    [link.owner]: owner,
    [link.other]: id,
    ...(link.discriminator ? { [link.discriminator.column]: link.discriminator.value } : {}),
  }));
}

function collectLogs(into: Array<{ at: number; row: Json }>, kind: EntityKind, id: string, entries: WorkLogEntry[], me: string): void {
  if (entries.length === 0) return;
  const column = LOG_COLUMN[kind as keyof typeof LOG_COLUMN];
  let at = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    const date = instantOf(entry.created_at)!;
    // Never before the entry above it in the file, whatever its date says.
    at = Math.max(at, date.getTime());
    into.push({
      at,
      row: {
        [column]: id,
        type: entry.type,
        content: entry.content,
        metadata: entry.metadata ?? null,
        author_id: me,
        created_at: date.toISOString(),
      },
    });
  }
}

/** The database allows one active mission: the one it has, else the last changed one of the files. */
async function pickActiveMission(
  conn: PgConnection,
  source: FilesWorkspaceSource,
): Promise<{ kept: string | undefined; deactivated: string[] }> {
  const active = source.records
    .filter((record) => record.kind === 'mission' && (record.frontmatter as { status?: unknown }).status === 'active')
    .sort((a, b) => updatedAt(b) - updatedAt(a))
    .map((record) => record.number);
  const present = (await conn.query(`SELECT code::text AS code FROM ${ORBITMAP_SCHEMA}.missions WHERE status = 'active'`)).rows[0];
  const kept = present ? `${ENTITY_PREFIXES.mission}-${String(present['code'])}` : active.shift();
  return { kept, deactivated: active };
}

function updatedAt(record: SourceRecord): number {
  return Date.parse(datesOf(record.frontmatter as unknown as LocalRecord).updated_at);
}

function deactivationNote(kept: string | undefined): WorkLogEntry {
  return {
    created_at: new Date().toISOString(),
    type: 'note',
    author: '',
    content:
      `This mission was active in the local files. It arrived as \`new\`, because a workspace has one active mission and ${kept} is it.`,
  };
}
