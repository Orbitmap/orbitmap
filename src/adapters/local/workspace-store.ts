/**
 * The storage-neutral store interface (ADR 0005 decision 2).
 *
 * This is everything the entity modules, the list/shape builders and the adapter use of a
 * store — and nothing file-system-shaped: no paths, no directories, no lock files. The files
 * store ({@link LocalStore}) implements it; a Postgres store implements the same surface.
 *
 * Records handed out here carry no location. A store that needs one (the files store) keeps
 * it privately and finds it again when a record is written back or deleted.
 */

import type { LogTarget } from '../../rules/reader.js';
import type { HistoryResponse } from '../types.js';
import type { WorkspaceIdentity } from './identity.js';
import type { WorkLogEntry } from './shapes.js';
import type { CreateAreaInput, TransactionKind } from './store.js';
import type {
  AreaFile,
  ContentFor,
  DocumentFile,
  DocumentRecord,
  EntityKind,
  FoundEntity,
  RecordFor,
  WorkspaceFile,
} from './types.js';

/**
 * Links between documents and areas — a capability only a store that can hold them provides
 * (Postgres, ADR 0005 decision 7). A document with no link is workspace-wide, as in the cloud.
 * Entity code checks for the capability instead of asking which mode it runs in.
 */
export interface DocumentAreaLinks {
  /** Area slugs a document is linked to, sorted; `[]` = workspace-wide. */
  areasOf(documentId: string): Promise<string[]>;
  /** Every link: document id → area slugs (documents with no link are absent). */
  allLinks(): Promise<Map<string, string[]>>;
  /** Make the document's links exactly `slugs` (an unknown slug is `NOT_FOUND`). */
  setAreas(documentId: string, slugs: readonly string[]): Promise<void>;
}

export interface WorkspaceStore {
  /**
   * How refusals name the mode this store runs in ("`X` is not available in <name> mode").
   * Absent = `files`.
   */
  readonly modeName?: string;

  /**
   * Document ↔ area links, when the store can hold them. Absent on the files store, where
   * `documents/` is one flat set per workspace and sharing / scope stay refused.
   */
  readonly documentAreas?: DocumentAreaLinks;

  /**
   * Who is acting and who else exists, when the store knows (a database store reads it from its
   * people table at `open()`). Absent on the files store, which has the one implicit identity.
   */
  readonly identity?: WorkspaceIdentity;

  /**
   * The store's own clock, when it has one (a database store: the server's time, so comparisons
   * against stamped timestamps are not skewed by this machine's clock). Absent on the files store.
   * Needs a transaction on a database store.
   */
  now?(): Promise<Date>;

  /** Recorded changes (`orbitmap history`), when the store records them itself. Newest first. */
  changes?(options: { ref?: string; limit: number }): Promise<HistoryResponse>;

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Open the workspace for use: fail with `WORKSPACE_NOT_FOUND` when there is none, bring an
   * older one forward (migrate), and return its header as it is afterwards. Scaffolding a new
   * workspace (`init`) is not part of the interface.
   */
  open(): Promise<WorkspaceFile>;

  /** Run one adapter method as a `read` or `write` transaction (see `LocalStore.transaction`). */
  transaction<T>(kind: TransactionKind, fn: () => Promise<T>): Promise<T>;

  // ── Areas ────────────────────────────────────────────────────────────────

  listAreas(): Promise<AreaFile[]>;
  readArea(slug: string): Promise<AreaFile>;
  tryReadArea(slug: string): Promise<AreaFile | undefined>;
  findAreaBySlug(slug: string): Promise<AreaFile | undefined>;
  /** Create an area (or return the existing one untouched). */
  createArea(input: CreateAreaInput): Promise<AreaFile>;

  // ── Entities ─────────────────────────────────────────────────────────────

  createEntity<K extends EntityKind>(
    kind: K,
    build: (entityNumber: string) => { frontmatter: RecordFor<K>; content: ContentFor<K> },
    options?: { area?: string | null },
  ): Promise<FoundEntity<K>>;
  tryReadEntity<K extends EntityKind>(
    kind: K,
    entityNumber: string,
    options?: { area?: string | null },
  ): Promise<FoundEntity<K> | undefined>;
  findEntity(ref: string): Promise<FoundEntity | undefined>;
  requireEntity(ref: string): Promise<FoundEntity>;
  /**
   * `light` — a scan that needs only the record's fields, not its bodies: a store with
   * {@link lightListing} then leaves the description (tasks) empty and the agent instructions out,
   * and refuses to write such a record back. A store without it ignores the flag (every record is
   * complete). `numbers` and `statuses` narrow the result at the store when it has `lightListing`;
   * a store without it may return more, so the caller still filters.
   */
  listEntities<K extends EntityKind>(
    kind: K,
    options?: {
      area?: string | null;
      intent?: string | null;
      mission?: string | null;
      light?: boolean;
      numbers?: readonly string[];
      statuses?: readonly string[];
    },
  ): Promise<FoundEntity<K>[]>;
  /** The store honours `listEntities(…, { light: true })` (task bodies are not loaded). */
  readonly lightListing?: boolean;
  /** Persist a record this store handed out (a copy of it works too); may move it. */
  writeEntity<K extends EntityKind>(file: FoundEntity<K>): Promise<void>;
  deleteEntity(file: FoundEntity): Promise<void>;

  // ── Work logs ────────────────────────────────────────────────────────────

  readWorkLog(target: LogTarget): Promise<WorkLogEntry[]>;
  appendWorkLog(target: LogTarget, entries: readonly WorkLogEntry[]): Promise<number>;
  appendWorkLog<T>(
    target: LogTarget,
    entries: (current: WorkLogEntry[]) => { entries: readonly WorkLogEntry[]; result: T },
  ): Promise<T>;

  // ── Documents ────────────────────────────────────────────────────────────

  findDocumentBySlug(slug: string): Promise<DocumentFile | undefined>;
  listDocuments(): Promise<DocumentFile[]>;
  /**
   * Persist a document. `options.changelog` travels with the write for stores that keep a
   * version history (Postgres); the files store has none and ignores it.
   */
  writeDocument(
    frontmatter: DocumentRecord,
    body: string,
    options?: { changelog?: string },
  ): Promise<DocumentFile>;
  /**
   * Where a document this store handed out lives for a human to open, when it lives anywhere:
   * the files store returns the absolute path of the file it was read from or written to, a
   * database store `undefined` (the caller then omits `file_path`).
   */
  documentLocation(doc: DocumentFile): string | undefined;
}
