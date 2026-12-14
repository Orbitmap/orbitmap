/**
 * Record ↔ row translation for the Postgres store (the written contract is
 * `docs/postgres-store-mapping.md`). Pure mapping: no queries here, only the SELECT text per
 * kind, how a row becomes a `FoundEntity`, and which column values a record writes. Link
 * resolution (`IN-x` → uuid) comes in through {@link Refs} so the store keeps all I/O.
 */

import { OrbitMapAPIError } from '../../errors.js';
import { validationError } from '../../rules/errors.js';
import { NOT_SUPPORTED_IN_LOCAL_MODE } from '../local/context.js';
import type { WorkLogEntry } from '../local/shapes.js';
import {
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
import type { PgIdentity } from './pg-identity.js';

export type Row = Record<string, unknown>;

export const TABLE: Record<EntityKind, string> = {
  task: 'tasks',
  issue: 'issues',
  idea: 'ideas',
  vibe: 'vibes',
  intent: 'intents',
  mission: 'missions',
};

/** The work-log FK column of each target kind. */
export const LOG_COLUMN = {
  task: 'task_id',
  intent: 'intent_id',
  mission: 'mission_id',
  issue: 'issue_id',
} as const;

/** Columns holding a `users.id` that a row mapper turns into a record value. */
export const USER_COLUMNS = [
  'created_by',
  'reported_by',
  'resolved_by',
  'assigned_user_id',
  'author_id',
] as const;

/** Columns stored as jsonb (sent as a JSON string with a cast). */
export const JSONB_COLUMNS: ReadonlySet<string> = new Set(['metadata', 'settings']);

// ── Small helpers ───────────────────────────────────────────────────────────

/** `pg` hands timestamptz out as Date: ISO-8601 UTC with milliseconds. */
export function iso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

/** `TS-a2b3c4` from a bare code; `null` when there is none. */
function display(kind: EntityKind, code: unknown): string | null {
  return typeof code === 'string' && code.length > 0 ? `${ENTITY_PREFIXES[kind]}-${code}` : null;
}

/** Bare lowercase code of a display number (`TS-A2B3c4` → `a2b3c4`). */
export function codeOf(number: string): string {
  return number.slice(3).toLowerCase();
}

function emptyToNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function list(value: unknown, kind: EntityKind): string[] {
  return Array.isArray(value) ? value.map((code) => `${ENTITY_PREFIXES[kind]}-${String(code)}`) : [];
}

/** What the entity code hands the store resolved to ids; the store implements it. */
export interface Refs {
  /** Area slug → `areas.id` (`NOT_FOUND` when unknown); `null` stays `null`. */
  area(slug: string | null | undefined): Promise<string | null>;
  /** Display number of any entity kind → its row id (`NOT_FOUND` when unknown). */
  link(kind: EntityKind, number: string | null | undefined): Promise<string | null>;
  /** The record's assignee as a `users.id`; refuses agents and unknown people. */
  assignee(record: LocalRecord): string | null;
}

/** The refusal for `assigned_agent` (ADR 0005 §4): no agents in a Postgres workspace. */
export function agentsRefused(identity: PgIdentity, agent: string): OrbitMapAPIError {
  return new OrbitMapAPIError(
    identity.unknownAgentMessage(agent),
    NOT_SUPPORTED_IN_LOCAL_MODE,
    400,
  );
}

export function unknownUser(identity: PgIdentity, value: string): OrbitMapAPIError {
  return validationError('Assignment', identity.unknownUserMessage(value.replace(/^user:/, '')));
}

// ── Kind specs ──────────────────────────────────────────────────────────────

const TASK_SELECT = `
  SELECT e.id, e.code::text AS code, e.title, e.description, e.status, e.priority, e.mission_position,
         e.assigned_user_id, e.branch_name, e.delivery_status, e.estimated_effort, e.sort_order,
         e.agent_instructions, e.created_by, e.created_at, e.updated_at,
         a.slug AS area, i.code::text AS intent_code, m.code::text AS mission_code, p.code::text AS parent_code,
         COALESCE((SELECT array_agg(r.code::text ORDER BY r.code) FROM orbitmap.task_relationships x
                   JOIN orbitmap.tasks r ON r.id = x.related_task_id
                   WHERE x.task_id = e.id AND x.type = 'depends_on'), '{}'::text[]) AS depends_on,
         COALESCE((SELECT array_agg(r.code::text ORDER BY r.code) FROM orbitmap.task_relationships x
                   JOIN orbitmap.tasks r ON r.id = x.related_task_id
                   WHERE x.task_id = e.id AND x.type = 'related'), '{}'::text[]) AS related
    FROM orbitmap.tasks e
    JOIN orbitmap.areas a ON a.id = e.area_id
    LEFT JOIN orbitmap.intents i ON i.id = e.intent_id
    LEFT JOIN orbitmap.missions m ON m.id = e.mission_id
    LEFT JOIN orbitmap.tasks p ON p.id = e.parent_task_id`;

const ISSUE_SELECT = `
  SELECT e.id, e.code::text AS code, e.title, e.description, e.status, e.severity, e.delivery_status,
         e.mission_position, e.resolution, e.metadata, e.assigned_user_id, e.reported_by, e.resolved_by,
         e.created_at, e.updated_at,
         a.slug AS area, i.code::text AS intent_code, m.code::text AS mission_code,
         rt.code::text AS related_task_code, st.code::text AS resolved_task_code
    FROM orbitmap.issues e
    LEFT JOIN orbitmap.areas a ON a.id = e.area_id
    LEFT JOIN orbitmap.intents i ON i.id = e.intent_id
    LEFT JOIN orbitmap.missions m ON m.id = e.mission_id
    LEFT JOIN orbitmap.tasks rt ON rt.id = e.related_task_id
    LEFT JOIN orbitmap.tasks st ON st.id = e.resolved_task_id`;

const IDEA_SELECT = `
  SELECT e.id, e.code::text AS code, e.title, e.content, e.status, e.priority, e.mission_position,
         e.metadata, e.assigned_user_id, e.created_by, e.created_at, e.updated_at,
         m.code::text AS mission_code,
         COALESCE((SELECT array_agg(a.slug::text ORDER BY a.slug) FROM orbitmap.idea_areas x
                   JOIN orbitmap.areas a ON a.id = x.area_id WHERE x.idea_id = e.id), '{}'::text[]) AS areas
    FROM orbitmap.ideas e
    LEFT JOIN orbitmap.missions m ON m.id = e.mission_id`;

const VIBE_SELECT = `
  SELECT e.id, e.code::text AS code, e.type, e.title, e.content, e.metadata, e.author_id,
         e.created_at, e.updated_at, a.slug AS area, t.code::text AS task_code
    FROM orbitmap.vibes e
    JOIN orbitmap.areas a ON a.id = e.area_id
    LEFT JOIN orbitmap.tasks t ON t.id = e.task_id`;

const INTENT_SELECT = `
  SELECT e.id, e.code::text AS code, e.name, e.status, e.outcome, e.design, e.plan, e.mission_position,
         e.roadmap_priority, e.assigned_user_id, e.created_by, e.created_at, e.updated_at,
         m.code::text AS mission_code,
         COALESCE((SELECT array_agg(a.slug::text ORDER BY a.slug) FROM orbitmap.intent_areas x
                   JOIN orbitmap.areas a ON a.id = x.area_id WHERE x.intent_id = e.id), '{}'::text[]) AS areas
    FROM orbitmap.intents e
    LEFT JOIN orbitmap.missions m ON m.id = e.mission_id`;

const MISSION_SELECT = `
  SELECT e.id, e.code::text AS code, e.name, e.status, e.outcome, e.description,
         to_char(e.start_date, 'YYYY-MM-DD') AS start_date, to_char(e.end_date, 'YYYY-MM-DD') AS end_date,
         e.sort_order, e.created_by, e.created_at, e.updated_at
    FROM orbitmap.missions e`;

export const SELECT: Record<EntityKind, string> = {
  task: TASK_SELECT,
  issue: ISSUE_SELECT,
  idea: IDEA_SELECT,
  vibe: VIBE_SELECT,
  intent: INTENT_SELECT,
  mission: MISSION_SELECT,
};

/**
 * The same rows without their bodies, for scans that only need the fields of the record (status,
 * numbers, links): the description and the agent instructions of a task are what make a listing
 * of thousands of tasks megabytes. A record read this way is never written back (see `PgStore`).
 */
export const LIGHT_SELECT: Partial<Record<EntityKind, string>> = {
  task: TASK_SELECT.replace('e.description,', "''::text AS description,").replace(
    'e.agent_instructions,',
    'NULL::text AS agent_instructions,',
  ),
};

/** A link table (list-valued record field): owner column, the other side, optional discriminator. */
export interface LinkSet {
  table: string;
  owner: string;
  other: string;
  /** Extra column + value that selects this list inside the table (`type = 'depends_on'`). */
  discriminator?: { column: string; value: string };
  /** The wanted other-side ids. */
  ids: string[];
}

/**
 * How a row becomes the record + content the entity modules know, resolving user uuids through
 * the identity (the caller has made sure every uuid in the row is known).
 */
export function fromRow<K extends EntityKind>(
  kind: K,
  row: Row,
  identity: PgIdentity,
): FoundEntity<K> {
  const user = (id: unknown): string | null => identity.valueOfId(id as string | null);
  const stamps = {
    created_at: iso(row['created_at']),
    updated_at: iso(row['updated_at']),
  };
  const code = row['code'];
  let frontmatter: LocalRecord;
  let content: Record<string, string | null>;
  let area: string | null = null;

  switch (kind) {
    case 'task':
      area = row['area'] as string;
      frontmatter = {
        id: row['id'],
        task_number: display('task', code),
        title: row['title'],
        area,
        status: row['status'],
        priority: row['priority'],
        parent_task: display('task', row['parent_code']),
        intent: display('intent', row['intent_code']),
        mission: display('mission', row['mission_code']),
        mission_position: row['mission_position'],
        orbit: null,
        assigned_agent: null,
        assigned_user: user(row['assigned_user_id']),
        branch_name: row['branch_name'],
        delivery_status: row['delivery_status'],
        estimated_effort: row['estimated_effort'],
        sort_order: row['sort_order'],
        depends_on: list(row['depends_on'], 'task'),
        related: list(row['related'], 'task'),
        agent_instructions: row['agent_instructions'],
        created_by: user(row['created_by']),
        ...stamps,
      };
      content = { description: emptyToNull(row['description']) };
      break;
    case 'issue':
      area = (row['area'] as string | null) ?? null;
      frontmatter = {
        id: row['id'],
        issue_number: display('issue', code),
        title: row['title'],
        status: row['status'],
        severity: row['severity'],
        delivery_status: row['delivery_status'],
        area,
        intent: display('intent', row['intent_code']),
        mission: display('mission', row['mission_code']),
        mission_position: row['mission_position'],
        related_task: display('task', row['related_task_code']),
        resolved_task: display('task', row['resolved_task_code']),
        assigned_agent: null,
        assigned_user: user(row['assigned_user_id']),
        metadata: row['metadata'] ?? {},
        reported_by: user(row['reported_by']),
        resolved_by: user(row['resolved_by']),
        ...stamps,
      };
      content = {
        description: emptyToNull(row['description']),
        resolution: emptyToNull(row['resolution']),
      };
      break;
    case 'idea':
      frontmatter = {
        id: row['id'],
        idea_number: display('idea', code),
        title: row['title'],
        status: row['status'],
        priority: row['priority'],
        mission: display('mission', row['mission_code']),
        mission_position: row['mission_position'],
        areas: row['areas'] ?? [],
        orbit: null,
        assigned_agent: null,
        assigned_user: user(row['assigned_user_id']),
        metadata: row['metadata'] ?? {},
        created_by: user(row['created_by']),
        ...stamps,
      };
      content = { content: emptyToNull(row['content']) };
      break;
    case 'vibe':
      area = row['area'] as string;
      frontmatter = {
        id: row['id'],
        vibe_number: display('vibe', code),
        area,
        type: row['type'],
        title: row['title'],
        task: display('task', row['task_code']),
        metadata: row['metadata'] ?? {},
        author: user(row['author_id']),
        ...stamps,
      };
      content = { content: emptyToNull(row['content']) };
      break;
    case 'intent':
      frontmatter = {
        id: row['id'],
        intent_number: display('intent', code),
        name: row['name'],
        status: row['status'],
        design: row['design'],
        plan: row['plan'],
        mission: display('mission', row['mission_code']),
        mission_position: row['mission_position'],
        orbit: null,
        roadmap_priority: row['roadmap_priority'],
        areas: row['areas'] ?? [],
        assigned_agent: null,
        assigned_user: user(row['assigned_user_id']),
        created_by: user(row['created_by']),
        ...stamps,
      };
      content = { outcome: emptyToNull(row['outcome']) };
      break;
    case 'mission':
      frontmatter = {
        id: row['id'],
        mission_number: display('mission', code),
        name: row['name'],
        status: row['status'],
        outcome: row['outcome'],
        start_date: row['start_date'],
        end_date: row['end_date'],
        sort_order: row['sort_order'],
        created_by: user(row['created_by']),
        ...stamps,
      };
      content = { description: emptyToNull(row['description']) };
      break;
    default:
      throw new Error(`unknown entity kind ${String(kind)}`);
  }

  return {
    kind,
    area,
    frontmatter: frontmatter as unknown as RecordFor<K>,
    content: content as unknown as ContentFor<K>,
  };
}

const orNull = <T>(value: T | undefined): T | null => (value === undefined ? null : value);

/**
 * The column values a record writes (never actor or timestamp columns: the database stamps
 * them) and the link-table lists it carries.
 */
export async function toColumns(
  kind: EntityKind,
  frontmatter: LocalRecord,
  content: unknown,
  refs: Refs,
): Promise<{ columns: Record<string, unknown>; links: LinkSet[] }> {
  const fm = frontmatter as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const c = (content ?? {}) as Record<string, string | null>;
  const text = (value: string | null | undefined): string => value ?? '';
  const assigned = refs.assignee(fm);
  const link = (target: EntityKind, number: unknown) =>
    refs.link(target, typeof number === 'string' ? number : null);

  switch (kind) {
    case 'task': {
      const dependsOn = await Promise.all(((fm['depends_on'] as string[]) ?? []).map((n) => link('task', n)));
      const related = await Promise.all(((fm['related'] as string[]) ?? []).map((n) => link('task', n)));
      return {
        columns: {
          area_id: await refs.area(fm['area']),
          title: fm['title'],
          description: text(c['description']),
          status: fm['status'],
          priority: fm['priority'],
          intent_id: await link('intent', fm['intent']),
          mission_id: await link('mission', fm['mission']),
          parent_task_id: await link('task', fm['parent_task']),
          mission_position: orNull(fm['mission_position']),
          assigned_user_id: assigned,
          branch_name: orNull(fm['branch_name']),
          delivery_status: orNull(fm['delivery_status']),
          estimated_effort: orNull(fm['estimated_effort']),
          sort_order: fm['sort_order'] ?? 0,
          agent_instructions: orNull(fm['agent_instructions']),
        },
        links: [
          {
            table: 'task_relationships',
            owner: 'task_id',
            other: 'related_task_id',
            discriminator: { column: 'type', value: 'depends_on' },
            ids: dependsOn.filter((id): id is string => id !== null),
          },
          {
            table: 'task_relationships',
            owner: 'task_id',
            other: 'related_task_id',
            discriminator: { column: 'type', value: 'related' },
            ids: related.filter((id): id is string => id !== null),
          },
        ],
      };
    }
    case 'issue':
      return {
        columns: {
          area_id: await refs.area(fm['area']),
          title: fm['title'],
          description: text(c['description']),
          status: fm['status'],
          severity: fm['severity'],
          delivery_status: orNull(fm['delivery_status']),
          intent_id: await link('intent', fm['intent']),
          mission_id: await link('mission', fm['mission']),
          mission_position: orNull(fm['mission_position']),
          related_task_id: await link('task', fm['related_task']),
          resolved_task_id: await link('task', fm['resolved_task']),
          resolution: emptyToNull(c['resolution']),
          metadata: fm['metadata'] ?? {},
          assigned_user_id: assigned,
        },
        links: [],
      };
    case 'idea': {
      const areas = await Promise.all(((fm['areas'] as string[]) ?? []).map((slug) => refs.area(slug)));
      return {
        columns: {
          title: orNull(fm['title']),
          content: text(c['content']),
          status: fm['status'],
          priority: fm['priority'],
          mission_id: await link('mission', fm['mission']),
          mission_position: orNull(fm['mission_position']),
          assigned_user_id: assigned,
          metadata: fm['metadata'] ?? {},
        },
        links: [
          {
            table: 'idea_areas',
            owner: 'idea_id',
            other: 'area_id',
            ids: areas.filter((id): id is string => id !== null),
          },
        ],
      };
    }
    case 'vibe':
      return {
        columns: {
          area_id: await refs.area(fm['area']),
          type: fm['type'],
          title: orNull(fm['title']),
          content: text(c['content']),
          metadata: fm['metadata'] ?? {},
          task_id: await link('task', fm['task']),
        },
        links: [],
      };
    case 'intent': {
      const areas = await Promise.all(((fm['areas'] as string[]) ?? []).map((slug) => refs.area(slug)));
      return {
        columns: {
          name: fm['name'],
          status: fm['status'],
          outcome: text(c['outcome']),
          design: orNull(fm['design']),
          plan: orNull(fm['plan']),
          mission_id: await link('mission', fm['mission']),
          mission_position: orNull(fm['mission_position']),
          roadmap_priority: fm['roadmap_priority'] ?? 'parking lot',
          assigned_user_id: assigned,
        },
        links: [
          {
            table: 'intent_areas',
            owner: 'intent_id',
            other: 'area_id',
            ids: areas.filter((id): id is string => id !== null),
          },
        ],
      };
    }
    case 'mission':
      return {
        columns: {
          name: fm['name'],
          status: fm['status'],
          outcome: orNull(fm['outcome']),
          description: text(c['description']),
          start_date: orNull(fm['start_date']),
          end_date: orNull(fm['end_date']),
          sort_order: fm['sort_order'] ?? 0,
        },
        links: [],
      };
    default:
      throw new Error(`unknown entity kind ${String(kind)}`);
  }
}

// ── Areas, workspace, documents, logs ───────────────────────────────────────

export function areaFromRow(row: Row): AreaFile {
  return {
    area_id: row['id'] as string,
    name: row['name'] as string,
    slug: row['slug'] as string,
    description: (row['description'] as string) ?? '',
    git_url: (row['git_url'] as string | null) ?? null,
    default_branch: row['default_branch'] as string,
    agent_instructions_template: (row['agent_instructions_template'] as string | null) ?? null,
    settings: (row['settings'] as Record<string, unknown>) ?? {},
    created_at: iso(row['created_at']),
    updated_at: iso(row['updated_at']),
  };
}

export function workspaceFromRow(row: Row): WorkspaceFile {
  return {
    schema_version: row['schema_version'] as number,
    workspace_id: row['workspace_id'] as string,
    name: row['name'] as string,
    slug: row['slug'] as string,
    description: (row['description'] as string) ?? '',
    settings: (row['settings'] as Record<string, unknown>) ?? {},
    created_at: iso(row['created_at']),
    ...(row['default_area'] ? { default_area: row['default_area'] as string } : {}),
  };
}

export function documentFromRow(row: Row, identity: PgIdentity): DocumentFile {
  const frontmatter: DocumentRecord = {
    id: row['id'] as string,
    title: row['title'] as string,
    slug: row['slug'] as string,
    type: row['type'] as DocumentRecord['type'],
    version: row['version'] as number,
    status: row['status'] as DocumentRecord['status'],
    context: (row['context'] as string | null) ?? null,
    source_path: (row['source_path'] as string | null) ?? null,
    created_by: identity.valueOfId(row['created_by'] as string) ?? '',
    created_at: iso(row['created_at']),
    updated_at: iso(row['updated_at']),
  };
  return { frontmatter, body: (row['content'] as string) ?? '' };
}

export function logFromRow(row: Row, identity: PgIdentity): WorkLogEntry {
  const metadata = row['metadata'] as Record<string, unknown> | null;
  const author = identity.authorOf(identity.valueOfId(row['author_id'] as string));
  const client = row['client'];
  return {
    created_at: iso(row['created_at']),
    type: row['type'] as string,
    author: identity.valueOfId(row['author_id'] as string) ?? 'user:?',
    content: row['content'] as string,
    ...(author ? { author_name: author.name } : {}),
    ...(typeof client === 'string' && client ? { client } : {}),
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

/** Deep equality of two JSON values (object key order ignored, as jsonb ignores it). */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => sameJson(left[key], right[key]));
}
