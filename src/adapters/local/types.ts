/**
 * On-disk record types for the local workspace format.
 *
 * Every entity is one Markdown file: the YAML frontmatter carries the DB columns,
 * the Markdown body carries the long text. These interfaces describe the frontmatter
 * only — the body is handled separately by the store.
 *
 * All records carry an index signature: the store round-trips the *whole* frontmatter
 * object, so unknown keys written by a newer CLI (or by hand) survive a read/modify/write
 * cycle instead of being silently dropped.
 */

import type { TaskStatus as RuleTaskStatus } from './rules.js';

/** ISO-8601 UTC timestamp, e.g. `2026-07-27T18:03:00Z`. */
export type Iso8601 = string;

/** Anything the store reads or writes as frontmatter. */
export interface LocalRecord {
  [key: string]: unknown;
}

// ── Workspace and area headers ──────────────────────────────────────────────

/**
 * Local format version written into `workspace.yml`.
 *
 * - **1** — the original layout, documents in `documents/`.
 * - **2** — documents live in `docs/`, the same directory (and format) the doc cache uses in
 *   cloud mode, so there is exactly one copy of a document per machine.
 *   `LocalStore.migrate()` moves an older workspace over on the next command.
 * - **3** — the browsable tree (see {@link TREE_LAYOUT_SCHEMA_VERSION}).
 * - **4** — an intent linked to a mission lives inside it, `missions/MS-x/intents/IN-y/`
 *   `LocalStore.migrate()` moves the intent folders of a v3 workspace.
 */
export const LOCAL_SCHEMA_VERSION = 4;

/**
 * Schema version of the browsable tree layout: intents and missions are folders
 * holding their own tasks and issues (an intent linked to a mission inside that mission's
 * folder), loose work sits in `inbox/`, every record and log file
 * is named by its number, and the area is a frontmatter field. A new workspace is scaffolded
 * at this version; `LocalStore.migrate()` moves a v2 workspace over.
 */
export const TREE_LAYOUT_SCHEMA_VERSION = LOCAL_SCHEMA_VERSION;

/**
 * Entity-number counters older workspaces kept in `workspace.yml`. Unused since
 * entity codes became random; left alone on disk and never written to a new workspace.
 */
export interface WorkspaceCounters {
  task: number;
  issue: number;
  idea: number;
  vibe: number;
  intent: number;
  mission: number;
  [key: string]: number;
}

/** `workspace.yml`. */
export interface WorkspaceFile extends LocalRecord {
  schema_version: number;
  workspace_id: string;
  name: string;
  slug: string;
  description: string;
  settings: Record<string, unknown>;
  created_at: Iso8601;
  counters?: WorkspaceCounters;
  /**
   * Slug of the area this workspace defaults to.
   *
   * Written by the scaffold for the first area so that a workspace living **inside** a
   * project (`./.orbitmap`, which writes no `link.json`) can pin its own area instead of
   * inheriting an unrelated machine-wide `area` from `~/.orbitmap/config.json`.
   * Optional: workspaces created before this key existed simply keep the old behaviour.
   */
  default_area?: string;
}

/** `areas/<slug>/area.yml`. */
export interface AreaFile extends LocalRecord {
  area_id: string;
  name: string;
  slug: string;
  description: string;
  git_url: string | null;
  default_branch: string;
  agent_instructions_template: string | null;
  settings: Record<string, unknown>;
  created_at: Iso8601;
  /**
   * Optional in `area.yml` (older scaffolds omit it); readers fall back to
   * `created_at` so the API 10.1.0 `updated_at` freshness field is never null.
   */
  updated_at?: Iso8601;
}

// ── Entity kinds ────────────────────────────────────────────────────────────

/** Entity types that carry a generated entity number. */
export type EntityKind = 'task' | 'issue' | 'idea' | 'vibe' | 'intent' | 'mission';

/** Entity-number prefixes — identical to the server format. */
export const ENTITY_PREFIXES: Record<EntityKind, string> = {
  task: 'TS',
  issue: 'IS',
  idea: 'ID',
  vibe: 'VB',
  intent: 'IN',
  mission: 'MS',
};

/** Reverse map of {@link ENTITY_PREFIXES}. */
export const KIND_BY_PREFIX: Record<string, EntityKind> = {
  TS: 'task',
  IS: 'issue',
  ID: 'idea',
  VB: 'vibe',
  IN: 'intent',
  MS: 'mission',
};

/**
 * Kinds that REQUIRE an area at create; the slug is kept in the record's `area` field (v3 has
 * no per-area folders). Issues carry an optional `area`.
 */
export const AREA_SCOPED_KINDS: readonly EntityKind[] = ['task', 'vibe'];

/** Kinds with no area at all. */
export const WORKSPACE_SCOPED_KINDS: readonly EntityKind[] = [
  'idea',
  'intent',
  'mission',
];

// ── Enums ───────────────────────────────────────────────────────────────────

export type TaskStatus = RuleTaskStatus;

export type Priority = 'critical' | 'high' | 'medium' | 'low';

export type DeliveryStatus = 'on_branch' | 'merged' | 'released';

export type TaskLogType = 'note' | 'code_change' | 'decision' | 'blocker';

export type IssueStatus =
  | 'open'
  | 'backlog'
  | 'investigating'
  | 'resolved'
  | 'wont_fix'
  | 'duplicate';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export type IdeaStatus = 'pending' | 'accepted' | 'used' | 'rejected';

export type MissionStatus = 'new' | 'active' | 'completed' | 'cancelled';

export type IntentStatus =
  | 'new'
  | 'design'
  | 'plan'
  | 'build'
  | 'in_review'
  | 'done'
  | 'cancelled';

export type DocumentType =
  | 'spec'
  | 'architecture'
  | 'api'
  | 'guide'
  | 'decision'
  | 'changelog'
  | 'other';

export type DocumentStatus = 'draft' | 'published' | 'archived';

// ── Entity frontmatter records ──────────────────────────────────────────────

/**
 * `intents/IN-x/tasks/TS-<num>.md`, `missions/MS-x/tasks/TS-<num>.md` or `inbox/tasks/TS-<num>.md`
 * — the folder follows `intent`, else `mission`.
 * Body: `## Description` + `## Work Log`.
 */
export interface TaskRecord extends LocalRecord {
  id: string;
  task_number: string;
  title: string;
  /** Slug of the area the task belongs to. */
  area: string;
  status: TaskStatus;
  priority: Priority;
  parent_task: string | null;
  intent: string | null;
  mission: string | null;
  mission_position: number | null;
  orbit: null;
  assigned_agent: string | null;
  assigned_user: string | null;
  branch_name: string | null;
  delivery_status: DeliveryStatus | null;
  estimated_effort: string | null;
  sort_order: number;
  depends_on: string[];
  related: string[];
  agent_instructions: string | null;
  created_by: string;
  created_at: Iso8601;
  updated_at: Iso8601;
}

/**
 * `IS-<num>.md` beside its log `IS-<num>.log.md`, in `intents/IN-x/issues/`,
 * `missions/MS-x/issues/` or `inbox/issues/` — the folder follows `intent`, else `mission`.
 */
export interface IssueRecord extends LocalRecord {
  id: string;
  issue_number: string;
  title: string;
  status: IssueStatus;
  severity: Severity;
  /** API 10.12.0 — accepted only with/on top of `resolved`; the CLI passes it through as-is. */
  delivery_status: DeliveryStatus | null;
  area: string | null;
  intent: string | null;
  mission: string | null;
  mission_position: number | null;
  related_task: string | null;
  resolved_task: string | null;
  assigned_agent: string | null;
  assigned_user: string | null;
  reported_by: string;
  resolved_by: string | null;
  created_at: Iso8601;
  updated_at: Iso8601;
}

/** `ideas/ID-<num>.md`. Body = the `content` column. */
export interface IdeaRecord extends LocalRecord {
  id: string;
  idea_number: string;
  /** Optional: ideas may be content-only (`orbitmap idea` without `--title`). */
  title: string | null;
  status: IdeaStatus;
  priority: Priority;
  mission: string | null;
  mission_position: number | null;
  areas: string[];
  orbit: null;
  assigned_agent: string | null;
  assigned_user: string | null;
  created_by: string;
  created_at: Iso8601;
  updated_at: Iso8601;
}

/** `vibes/VB-<num>.md`. Body = the `content` column. */
export interface VibeRecord extends LocalRecord {
  id: string;
  vibe_number: string;
  /** Slug of the area the vibe was logged in. */
  area: string;
  type: string;
  title: string | null;
  task: string | null;
  author: string;
  created_at: Iso8601;
}

/**
 * `missions/MS-<num>/MS-<num>.md`, log beside it as `MS-<num>.log.md`; the folder also holds
 * the `tasks/` and `issues/` pinned directly to the mission. Body = the
 * `description` column.
 */
export interface MissionRecord extends LocalRecord {
  id: string;
  mission_number: string;
  name: string;
  status: MissionStatus;
  outcome: string | null;
  start_date: string | null;
  end_date: string | null;
  sort_order: number;
  created_by: string;
  created_at: Iso8601;
  updated_at: Iso8601;
}

/**
 * `intents/IN-<num>/IN-<num>.md`, log beside it as `IN-<num>.log.md`; the folder also holds
 * the intent's `tasks/` and `issues/`. Body = the `outcome` column.
 */
export interface IntentRecord extends LocalRecord {
  id: string;
  intent_number: string;
  name: string;
  status: IntentStatus;
  design: string | null;
  plan: string | null;
  mission: string | null;
  mission_position: number | null;
  /**
   * When `mission` last changed (link, unlink, move). Absent on an intent never linked. Picks
   * the live copy when a git merge leaves the record in two folders (ADR 0004).
   */
  mission_changed_at?: Iso8601 | null;
  orbit: null;
  roadmap_priority: string;
  areas: string[];
  assigned_agent: string | null;
  assigned_user: string | null;
  created_by: string;
  created_at: Iso8601;
  updated_at: Iso8601;
}

/** `docs/<slug>.md`. Body = the full document content. */
export interface DocumentRecord extends LocalRecord {
  id: string;
  title: string;
  slug: string;
  type: DocumentType;
  version: number;
  status: DocumentStatus;
  context: string | null;
  source_path: string | null;
  created_by: string;
  created_at: Iso8601;
  updated_at: Iso8601;
}

/** Maps an {@link EntityKind} to its frontmatter record type. */
export interface RecordByKind {
  task: TaskRecord;
  issue: IssueRecord;
  idea: IdeaRecord;
  vibe: VibeRecord;
  intent: IntentRecord;
  mission: MissionRecord;
}

/** Frontmatter record type for a given entity kind. */
export type RecordFor<K extends EntityKind> = RecordByKind[K];

// ── Files as the store hands them out ───────────────────────────────────────

/** A document as the store hands it out: frontmatter object + body text, no location. */
export interface DocumentFile {
  /** Parsed YAML frontmatter — the full object, unknown keys included. */
  frontmatter: DocumentRecord;
  /** Everything after the closing `---`, with the leading blank line stripped. */
  body: string;
}

/**
 * The long text of each entity kind as typed fields — what a database maps 1:1 to columns.
 * `null` = the record has none (an empty or absent section). Only the files store knows how
 * these are laid out in the Markdown body (`store-content.ts`).
 */
export interface ContentByKind {
  /** Body: `## Description` (+ the work log, which goes through the store's log API). */
  task: { description: string | null };
  /** Body: `## Description` + optional `## Resolution`. */
  issue: { description: string | null; resolution: string | null };
  /** Body = the `outcome` column. */
  intent: { outcome: string | null };
  /** Body = the `description` column. */
  mission: { description: string | null };
  /** Body = the `content` column. */
  idea: { content: string | null };
  /** Body = the `content` column. */
  vibe: { content: string | null };
}

/** Content type for a given entity kind. */
export type ContentFor<K extends EntityKind> = ContentByKind[K];

/** A located entity record plus the scope it was found in. */
export interface FoundEntity<K extends EntityKind = EntityKind> {
  /**
   * Parsed YAML frontmatter — the full object, unknown keys included. The record carries no
   * location: the store that handed it out remembers where it lives (see `store.ts`).
   */
  frontmatter: RecordFor<K>;
  /** The record's long text as typed fields. */
  content: ContentFor<K>;
  kind: K;
  /** The record's `area` field (tasks, issues, vibes), otherwise `null`. */
  area: string | null;
}
