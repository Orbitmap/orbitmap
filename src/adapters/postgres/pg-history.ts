/**
 * Reading `orbitmap.changes` (written by triggers, ADR 0005 decision 4) as history entries: ids
 * become the numbers, slugs and names people know; bookkeeping columns are left out.
 */
import { ENTITY_PREFIXES, type EntityKind } from '../local/types.js';
import type { HistoryEntry, HistoryResponse } from '../types.js';

type Row = Record<string, unknown>;
type Query = (sql: string, params?: unknown[]) => Promise<Row[]>;

/** `changes.entity` is a table name. */
const ENTITY_NAME: Record<string, string> = {
  tasks: 'task',
  issues: 'issue',
  ideas: 'idea',
  vibes: 'vibe',
  intents: 'intent',
  missions: 'mission',
  documents: 'document',
  areas: 'area',
  users: 'person',
  workspace: 'workspace',
  intent_areas: 'intent area',
  idea_areas: 'idea area',
  document_areas: 'document area',
  task_relationships: 'task relation',
};

/** Every uuid the trail can name → what a person calls it. */
const LABELS_SQL = `
  SELECT id::text, 'TS-' || code AS label FROM orbitmap.tasks WHERE id = ANY($1::uuid[])
  UNION ALL SELECT id::text, 'IS-' || code FROM orbitmap.issues WHERE id = ANY($1::uuid[])
  UNION ALL SELECT id::text, 'ID-' || code FROM orbitmap.ideas WHERE id = ANY($1::uuid[])
  UNION ALL SELECT id::text, 'VB-' || code FROM orbitmap.vibes WHERE id = ANY($1::uuid[])
  UNION ALL SELECT id::text, 'IN-' || code FROM orbitmap.intents WHERE id = ANY($1::uuid[])
  UNION ALL SELECT id::text, 'MS-' || code FROM orbitmap.missions WHERE id = ANY($1::uuid[])
  UNION ALL SELECT id::text, slug FROM orbitmap.documents WHERE id = ANY($1::uuid[])
  UNION ALL SELECT id::text, slug FROM orbitmap.areas WHERE id = ANY($1::uuid[])
  UNION ALL SELECT id::text, name || ' (' || db_role || ')' FROM orbitmap.users WHERE id = ANY($1::uuid[])
  UNION ALL SELECT workspace_id::text, slug FROM orbitmap.workspace WHERE workspace_id = ANY($1::uuid[])`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Columns the triggers stamp themselves: they repeat who and when, which the entry says already. */
const STAMPED = new Set(['resolved_client', 'resolved_at', 'resolved_by']);

/** Columns of a deleted row that say nothing to a reader. */
const DELETED_NOISE = new Set(['id', 'code', 'kind', 'created_at', 'author_id', 'client', 'by_login']);

const isChange = (value: unknown): value is { old?: unknown; new?: unknown; version?: unknown } =>
  typeof value === 'object' && value !== null && ('old' in value || 'new' in value || 'version' in value);

/** The diff of one row as `{ field: { old, new } }`, whatever form the trigger stored. */
function changesOf(row: Row): HistoryEntry['changes'] {
  const diff = row['diff'] as Record<string, unknown>;
  const link = String(row['entity']).includes('_');
  const out: HistoryEntry['changes'] = {};
  if (row['action'] === 'update') {
    for (const [field, value] of Object.entries(diff)) {
      if (!STAMPED.has(field) && isChange(value)) out[field] = value as { old: unknown; new: unknown };
    }
  } else if (link) {
    // A link row is stored whole: the owner is the entry's ref, the other column is the news.
    for (const [field, value] of Object.entries(diff)) {
      if (value === row['entity_id']) continue;
      out[field] = row['action'] === 'insert' ? { old: null, new: value } : { old: value, new: null };
    }
  } else if (row['action'] === 'delete') {
    // The trail keeps the whole old row: the only place its text is left.
    for (const [field, value] of Object.entries(diff)) {
      if (DELETED_NOISE.has(field) || STAMPED.has(field) || value === null || value === '') continue;
      if (typeof value === 'object' && Object.keys(value).length === 0) continue;
      out[field] = { old: value, new: null };
    }
  }
  return out;
}

/** What a deleted record was called, from the old row the trail keeps. */
function deletedLabel(row: Row): string | null {
  if (row['action'] !== 'delete') return null;
  const { code, slug, db_role: login } = row['diff'] as Record<string, unknown>;
  const prefix = ENTITY_PREFIXES[ENTITY_NAME[row['entity'] as string] as EntityKind];
  if (typeof code === 'string' && prefix) return `${prefix}-${code}`;
  return typeof slug === 'string' ? slug : typeof login === 'string' ? login : null;
}

export async function readHistory(query: Query, options: { recordId?: string; limit: number }): Promise<HistoryResponse> {
  const rows = await query(
    `SELECT c.id, c.entity, c.entity_id::text AS entity_id, c.action, c.diff, c.client, c.at,
            u.number AS person_number, u.name AS person_name
       FROM orbitmap.changes c LEFT JOIN orbitmap.users u ON u.id = c.actor_id
      ${options.recordId ? 'WHERE c.entity_id = $2::uuid' : ''} ORDER BY c.id DESC LIMIT $1`,
    [options.limit + 1, ...(options.recordId ? [options.recordId] : [])],
  );
  const page = rows.slice(0, options.limit);

  const entries = page.map((row) => ({ row, changes: changesOf(row) }));
  const ids = new Set<string>();
  for (const { row, changes } of entries) {
    ids.add(row['entity_id'] as string);
    for (const change of Object.values(changes)) {
      for (const value of Object.values(change)) if (typeof value === 'string' && UUID_RE.test(value)) ids.add(value);
    }
  }
  const labels = new Map(
    ids.size > 0 ? (await query(LABELS_SQL, [[...ids]])).map((row) => [row['id'] as string, row['label'] as string]) : [],
  );
  const named = (value: unknown): unknown => (typeof value === 'string' ? (labels.get(value) ?? value) : value);

  return {
    data: entries.map(({ row, changes }) => {
      const login = (row['diff'] as Record<string, unknown>)['by_login'];
      return {
        id: Number(row['id']),
        at: (row['at'] as Date).toISOString(),
        action: row['action'] as HistoryEntry['action'],
        entity: ENTITY_NAME[row['entity'] as string] ?? String(row['entity']),
        entity_id: row['entity_id'] as string,
        ref: labels.get(row['entity_id'] as string) ?? deletedLabel(row),
        person:
          row['person_number'] === null
            ? null
            : { id: Number(row['person_number']), name: String(row['person_name']) },
        ...(typeof login === 'string' ? { login } : {}),
        client: (row['client'] as string | null) ?? null,
        changes: Object.fromEntries(
          Object.entries(changes).map(([field, change]) => [
            field,
            Object.fromEntries(Object.entries(change).map(([side, value]) => [side, named(value)])) as typeof change,
          ]),
        ),
      };
    }),
    meta: { count: page.length, has_more: rows.length > options.limit },
  };
}
