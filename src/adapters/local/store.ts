/**
 * Local file store.
 *
 * All file I/O for local mode lives here: frontmatter+body parsing, atomic writes,
 * advisory locking, the workspace scaffold, entity-number counters and lookups.
 * It knows nothing about the Agent API envelopes (that is `shapes.ts`) and nothing
 * about domain validation (that is `rules.ts`).
 *
 * Everything is async and every path is built with `node:path`, so the store behaves
 * identically on Windows and POSIX.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { OrbitMapAPIError } from '../../errors.js';
import type { LogTarget } from '../../rules/reader.js';
import {
  DOCS_DIR,
  DOC_CACHE_MANIFEST,
  LEGACY_DOCUMENTS_DIR,
} from '../../paths.js';
import {
  AREA_SCOPED_KINDS,
  ENTITY_PREFIXES,
  KIND_BY_PREFIX,
  LOCAL_SCHEMA_VERSION,
  TREE_LAYOUT_SCHEMA_VERSION,
  type AreaFile,
  type ContentFor,
  type DocumentRecord,
  type EntityKind,
  type FoundEntity,
  type DocumentFile,
  type LocalRecord,
  type RecordFor,
  type WorkspaceFile,
} from './types.js';
import { ENTRY_HEADING_RE } from './markdown-sections.js';
import type { WorkspaceStore } from './workspace-store.js';
import { appendWorkLogEntry, parseWorkLog, type WorkLogEntry } from './shapes.js';
import {
  EMPTY_WORK_LOG_SECTION,
  joinWorkLogSection,
  parseContent,
  sameContent,
  serialiseContent,
  unmappedPreamble,
  splitWorkLogSection,
} from './store-content.js';

// ── Error codes ─────────────────────────────────────────────────────────────

/** Unexpected/corrupt state on disk (unreadable file, bad frontmatter, failed write). */
export const LOCAL_STORE_ERROR = 'LOCAL_STORE_ERROR';
/** The advisory lock could not be acquired within the retry budget. */
export const LOCK_TIMEOUT = 'LOCK_TIMEOUT';
/** A referenced entity/area/document does not exist on disk. */
export const NOT_FOUND = 'NOT_FOUND';
/**
 * A write lost a race: another command moved or removed the record after this one read it.
 * Nothing was written; re-running the command reads the record afresh.
 */
export const LOCAL_WRITE_CONFLICT = 'LOCAL_WRITE_CONFLICT';
/** The workspace was written by a newer CLI, in a layout this one does not understand. */
export const LOCAL_SCHEMA_TOO_NEW = 'LOCAL_SCHEMA_TOO_NEW';

// ── Layout constants ────────────────────────────────────────────────────────

export const WORKSPACE_FILE_NAME = 'workspace.yml';
export const AREA_FILE_NAME = 'area.yml';
export const LOCK_FILE_NAME = '.lock';
/** A lock older than this is considered abandoned (a crashed process, a synced stale copy). */
export const LOCK_STALE_MS = 60_000;
export const GITATTRIBUTES_FILE_NAME = '.gitattributes';
export const AREAS_DIR = 'areas';
/**
 * `intents/IN-x/` — the intent record, its log, and its `tasks/` and `issues/` — for an intent
 * linked to no mission. An intent linked to a mission is the same folder one level down, in
 * the mission's own `intents/`: `missions/MS-x/intents/IN-x/`.
 */
export const INTENTS_DIR = 'intents';
/**
 * `missions/MS-x/` — the mission record, its log, its `intents/`, and the `tasks/` and
 * `issues/` pinned directly to it.
 */
export const MISSIONS_DIR = 'missions';
/** `inbox/tasks/`, `inbox/issues/` — work linked to no intent and no mission. */
export const INBOX_DIR = 'inbox';
/** `vibes/VB-x.md` — every vibe of the workspace; the area is a field. */
export const VIBES_DIR = 'vibes';
export const IDEAS_DIR = 'ideas';
export const TASKS_SUBDIR = 'tasks';
export const ISSUES_SUBDIR = 'issues';
/**
 * Suffix of a work-log file, which sits beside its record: `IN-x.log.md`, `MS-x.log.md`,
 * `IS-x.log.md` (created on the first entry). Never listed as a record.
 */
export const LOG_SUFFIX = '.log.md';

/**
 * Locations of the pre-v3 layout (local schema ≤ 2), kept only so a migration can find them:
 * `logs/<NUMBER>.md`, workspace-level `issues/`, and `areas/<slug>/{tasks,issues,vibes}/`.
 */
export const LEGACY_LOGS_DIR = 'logs';
export const LEGACY_ISSUES_DIR = 'issues';
export const LEGACY_AREA_DIRS = ['tasks', 'issues', 'vibes'] as const;

/**
 * Documents directory, re-exported from `paths.ts` where the name is shared with the doc
 * cache: `<workspace>/docs/` is the single, global copy of every document in local mode and
 * `<project>/.orbitmap/docs/` is the same directory for an in-project workspace.
 * Called `documents/` before local schema v2 — see {@link LocalStore.migrate}.
 */
export { DOCS_DIR, LEGACY_DOCUMENTS_DIR };

/** Workspace-level directories created by the scaffold (an area folder holds only `area.yml`). */
export const WORKSPACE_DIRS = [
  MISSIONS_DIR,
  INTENTS_DIR,
  IDEAS_DIR,
  DOCS_DIR,
  `${INBOX_DIR}/${TASKS_SUBDIR}`,
  `${INBOX_DIR}/${ISSUES_SUBDIR}`,
  VIBES_DIR,
] as const;

/**
 * Where a task or issue sits: the intent's folder when `intent` is set (wherever that intent's
 * folder is — inside its mission or not), else the mission's folder when `mission` is set, else
 * `inbox/`. An item linked to an intent reaches its mission through the intent, so a record
 * never needs both (intent wins if a hand edit sets both). For an intent record itself,
 * `mission` puts its folder inside that mission.
 */
export interface EntityScope {
  intent?: string | null;
  mission?: string | null;
}

/** Sub-folder of a group (`intents/IN-x`, `missions/MS-x`, `inbox`) holding `kind`. */
const GROUP_SUBDIR: Partial<Record<EntityKind, string>> = {
  task: TASKS_SUBDIR,
  issue: ISSUES_SUBDIR,
};

/** Folder of the kinds that are one flat directory at the workspace root. */
const FLAT_DIR: Partial<Record<EntityKind, string>> = {
  idea: IDEAS_DIR,
  vibe: VIBES_DIR,
};

/** Folder of the kinds that are a folder of their own: `intents/IN-x/IN-x.md`. */
const FOLDER_KIND_DIR: Partial<Record<EntityKind, string>> = {
  intent: INTENTS_DIR,
  mission: MISSIONS_DIR,
};

/** The `<kind>_number` frontmatter key. */
function numberKey(kind: EntityKind): string {
  return `${kind}_number`;
}

/** A non-empty string field of a record, else `null`. */
function stringField(record: LocalRecord, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// ── Frontmatter parsing / serialisation ─────────────────────────────────────

const OPEN_DELIMITER = /^---[ \t]*\r?\n/;
const CLOSE_DELIMITER = /^---[ \t]*(?:\r?\n|$)/m;

/**
 * Split a Markdown file into its YAML frontmatter object and its body.
 *
 * The delimiter is `---` on line 1. The *whole* YAML mapping is returned, so unknown
 * keys survive a read → modify → write round trip.
 */
export function parseFrontmatter<T extends LocalRecord = LocalRecord>(
  raw: string,
  source?: string,
): { frontmatter: T; body: string } {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const opening = OPEN_DELIMITER.exec(text);
  if (!opening) {
    throw storeError(
      `Missing YAML frontmatter (expected \`---\` on the first line)${where(source)}.`,
    );
  }

  const rest = text.slice(opening[0].length);
  const closing = CLOSE_DELIMITER.exec(rest);
  if (!closing) {
    throw storeError(`Unterminated YAML frontmatter${where(source)}.`);
  }

  const yamlText = rest.slice(0, closing.index);
  const body = rest.slice(closing.index + closing[0].length);

  let parsed: unknown;
  try {
    parsed = yamlText.trim().length > 0 ? parseYaml(yamlText) : {};
  } catch (err) {
    throw storeError(
      `Invalid YAML frontmatter${where(source)}: ${(err as Error).message}`,
    );
  }
  if (parsed === null || parsed === undefined) parsed = {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw storeError(`YAML frontmatter must be a mapping${where(source)}.`);
  }

  return { frontmatter: parsed as T, body: normaliseBody(body) };
}

/** Render a frontmatter object + body back into a Markdown file. */
export function serialiseFrontmatter(
  frontmatter: LocalRecord,
  body = '',
): string {
  let yamlText: string;
  try {
    yamlText = stringifyYaml(frontmatter, { lineWidth: 0 });
  } catch (err) {
    throw storeError(`Could not serialise frontmatter: ${(err as Error).message}`);
  }
  if (!yamlText.endsWith('\n')) yamlText += '\n';

  const normalised = normaliseBody(body);
  return normalised.length > 0
    ? `---\n${yamlText}---\n\n${normalised}\n`
    : `---\n${yamlText}---\n`;
}

/** Strip leading blank lines and trailing whitespace so round trips are stable. */
function normaliseBody(body: string): string {
  return body.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');
}

// ── Entity numbers ──────────────────────────────────────────────────────────

/**
 * Alphabet of entity codes — the same charset the cloud uses: lowercase only (safe on
 * case-insensitive filesystems) and without the look-alikes 0/o/1/l/i.
 */
export const ENTITY_CODE_CHARSET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Length of an entity code, as in the cloud (`TS-a2b3c4`). */
export const ENTITY_CODE_LENGTH = 6;

/**
 * A random entity code, e.g. `a2b3c4`. Codes are random, not counted, so two machines or
 * two git branches creating items at the same time do not both mint the same number and
 * collide on merge — the same reason the cloud uses random codes.
 */
export function randomEntityCode(): string {
  let code = '';
  for (let i = 0; i < ENTITY_CODE_LENGTH; i++) {
    code += ENTITY_CODE_CHARSET[randomInt(ENTITY_CODE_CHARSET.length)];
  }
  return code;
}

/** `prefix + '-' + code`, e.g. `TS-a2b3c4`. */
export function formatEntityNumber(kind: EntityKind, code: string): string {
  return `${ENTITY_PREFIXES[kind]}-${code}`;
}

/** The entity kind an entity number belongs to, or `undefined` if not a number. */
export function kindOfEntityNumber(ref: string): EntityKind | undefined {
  const match = /^([A-Za-z]{2})-([0-9a-zA-Z]+)$/.exec(ref.trim());
  if (!match) return undefined;
  return KIND_BY_PREFIX[match[1].toUpperCase()];
}

/** True when `ref` looks like `TS-…`/`IS-…`/… rather than a uuid or slug. */
export function isEntityNumber(ref: string): boolean {
  return kindOfEntityNumber(ref) !== undefined;
}

// ── The store ───────────────────────────────────────────────────────────────

export interface LocalStoreOptions {
  /** Lock acquisition attempts before failing. Default 10. */
  lockRetries?: number;
  /** Delay between lock attempts, in ms. Default 100. */
  lockRetryDelayMs?: number;
  /** Entity code source. Default {@link randomEntityCode}; tests inject one to force a clash. */
  generateCode?: () => string;
}

/** Fresh codes tried before giving up — a clash among 31^6 codes is already rare. */
const CODE_ATTEMPTS = 10;

export interface ScaffoldOptions {
  /** Workspace display name. */
  name: string;
  /** Workspace slug. Defaults to a slugified `name`. */
  slug?: string;
  description?: string;
  /** Pre-generated workspace uuid (mainly for tests). */
  workspaceId?: string;
  /** Optional first area created alongside the workspace. */
  area?: CreateAreaInput;
}

/** Outcome of {@link LocalStore.migrate}. */
export interface MigrationResult {
  /** True when `workspace.yml` was rewritten with a newer `schema_version`. */
  migrated: boolean;
  /** Version found on disk (1 when the file predates the field). */
  from: number;
  /** Version now on disk. */
  to: number;
  /** Document files moved out of the pre-v2 `documents/` directory. */
  movedDocuments: number;
  /** Record files moved from a pre-v3 place into the tree (migration or legacy sweep). */
  movedRecords: number;
  /** `logs/<NUMBER>.md` files moved beside their record. */
  movedLogs: number;
}

export interface CreateAreaInput {
  name: string;
  slug?: string;
  description?: string;
  gitUrl?: string | null;
  defaultBranch?: string;
  agentInstructionsTemplate?: string | null;
  areaId?: string;
}

/** In-process serialisation of lock acquisition, keyed by absolute lock path. */
const inProcessLocks = new Map<string, Promise<void>>();
/** Lock paths held by the current async execution context (makes `withLock` reentrant). */
const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/** Kind of an adapter-method transaction (ADR 0005 decisions 2 and 3). */
export type TransactionKind = 'read' | 'write';
/** The transaction the current async execution context runs in, keyed by lock path. */
const activeTransaction = new AsyncLocalStorage<{ kind: TransactionKind; key: string }>();

/**
 * Refuse any write while a read transaction is open. Called by `transaction('write')`,
 * `withLock` and `writeAtomic`, which every store write goes through — so a misclassified
 * adapter method fails here in files mode exactly where a Postgres read transaction would.
 */
function assertNotInReadTransaction(): void {
  if (activeTransaction.getStore()?.kind === 'read') {
    throw storeError(
      'Internal error: a write was attempted inside a read transaction ' +
        '(the adapter method is classified as read but writes).',
    );
  }
}

export class LocalStore implements WorkspaceStore {
  /** Absolute path of the workspace root directory. */
  readonly root: string;

  private readonly lockRetries: number;
  private readonly lockRetryDelayMs: number;
  private readonly generateCode: () => string;

  constructor(workspacePath: string, options: LocalStoreOptions = {}) {
    this.root = resolve(workspacePath);
    this.lockRetries = options.lockRetries ?? 10;
    this.lockRetryDelayMs = options.lockRetryDelayMs ?? 100;
    this.generateCode = options.generateCode ?? randomEntityCode;
  }

  // ── Paths ────────────────────────────────────────────────────────────────

  get workspaceFile(): string {
    return join(this.root, WORKSPACE_FILE_NAME);
  }

  get lockFile(): string {
    return join(this.root, LOCK_FILE_NAME);
  }

  /** `<root>/areas/<slug>`. */
  areaDir(slug: string): string {
    if (!isSafePathSegment(slug)) {
      throw new OrbitMapAPIError(`Area \`${slug}\` was not found in this workspace.`, NOT_FOUND, 404);
    }
    return join(this.root, AREAS_DIR, slug);
  }

  /** `<root>/areas/<slug>/area.yml`. */
  areaFile(slug: string): string {
    return join(this.areaDir(slug), AREA_FILE_NAME);
  }

  /**
   * Directory holding an entity of `kind` (v3 tree). Tasks and issues follow
   * `scope` (see {@link EntityScope}); ideas and vibes are flat root folders; an intent or a
   * mission is a folder of its own named by its number, so `entityNumber` is required for them.
   * An intent with `scope.mission` is `missions/MS-x/intents/IN-x/`.
   */
  entityDir(kind: EntityKind, scope: EntityScope = {}, entityNumber?: string): string {
    const sub = GROUP_SUBDIR[kind];
    if (sub) {
      if (scope.intent) return join(this.intentDir(safeSegment(scope.intent)), sub);
      if (scope.mission) return join(this.root, MISSIONS_DIR, safeSegment(scope.mission), sub);
      return join(this.root, INBOX_DIR, sub);
    }
    const flat = FLAT_DIR[kind];
    if (flat) return join(this.root, flat);
    if (!entityNumber) throw storeError(`An ${kind} folder is named by its number — none given.`);
    if (kind === 'intent' && scope.mission) {
      return join(this.root, MISSIONS_DIR, safeSegment(scope.mission), INTENTS_DIR, safeSegment(entityNumber));
    }
    return join(this.root, FOLDER_KIND_DIR[kind]!, safeSegment(entityNumber));
  }

  /**
   * Where the folder of intent `intentNumber` is on disk: `intents/IN-x/`, or
   * `missions/MS-y/intents/IN-x/` for an intent linked to a mission. The folder holding the
   * record is the source of truth — a task needs it without reading the intent record, and the
   * folder only ever moves together with the record ({@link writeEntity}). Only when a git merge
   * left the record in several folders are the copies read, to rank them
   * ({@link intentCopyRank}). An intent with no folder yet resolves to `intents/IN-x/`.
   *
   * Synchronous on purpose: it is a few `stat`s on a small tree, and it keeps every path
   * helper (`entityDir`, `canonicalPath`) a plain function.
   */
  intentDir(intentNumber: string): string {
    const loose = join(this.root, INTENTS_DIR, intentNumber);
    const candidates = [
      loose,
      ...listDirNamesSync(join(this.root, MISSIONS_DIR))
        .filter((name) => kindOfEntityNumber(name) === 'mission')
        .sort()
        .map((mission) => join(this.root, MISSIONS_DIR, mission, INTENTS_DIR, intentNumber)),
    ];
    // The folder holding the record wins: a stray folder without it (a git merge from an
    // older branch) must not hide the intent.
    const withRecord = candidates.filter((dir) => isFileSync(join(dir, `${intentNumber}.md`)));
    if (withRecord.length > 1) {
      // A git merge can leave the record in two folders (a link, unlink or move on one branch,
      // an edit of the old copy on the other). A copy whose folder contradicts its own `mission`
      // loses. Among the rest, the latest `mission_changed_at` wins, so a merge undoes neither a
      // link nor an unlink; with no stamp to tell them apart (records from before it existed),
      // the copy inside a mission wins over the loose one.
      const ranked = withRecord
        .map((dir, order) => ({ dir, order, ...this.intentCopyRank(dir, intentNumber) }))
        .sort(
          (a, b) =>
            Number(b.rank > 0) - Number(a.rank > 0) ||
            b.changedAt.localeCompare(a.changedAt) ||
            b.rank - a.rank ||
            a.order - b.order,
        );
      return ranked[0]!.dir;
    }
    return withRecord[0] ?? candidates.find((dir) => isDirSync(dir)) ?? loose;
  }

  /**
   * `rank` — 2: in the folder of the mission it names; 1: loose and names no mission; 0:
   * otherwise. `changedAt` — the copy's `mission_changed_at` ('' when absent or invalid).
   */
  private intentCopyRank(dir: string, intentNumber: string): { rank: number; changedAt: string } {
    const path = join(dir, `${intentNumber}.md`);
    let mission: string | null;
    let changedAt: string;
    try {
      const { frontmatter } = parseFrontmatter(readFileSync(path, 'utf8'), path);
      mission = normaliseNumber(stringField(frontmatter, 'mission'));
      changedAt = comparableTime(frontmatter.mission_changed_at);
    } catch (err) {
      // Gone or malformed: never the preferred copy. A permission error surfaces.
      if (err instanceof OrbitMapAPIError || NOT_THERE_CODES.some((code) => isErrnoCode(err, code))) {
        return { rank: 0, changedAt: '' };
      }
      throw storeError(`Could not read ${path}: ${(err as Error).message}`);
    }
    const at = (expected: string): boolean => resolve(dir) === resolve(expected);
    let rank = 0;
    if (!mission) rank = at(join(this.root, INTENTS_DIR, intentNumber)) ? 1 : 0;
    else if (isSafePathSegment(mission)) {
      rank = at(join(this.root, MISSIONS_DIR, mission, INTENTS_DIR, intentNumber)) ? 2 : 0;
    }
    return { rank, changedAt };
  }

  /**
   * Every intent folder, split in two: `chosen` holds one folder per intent (the one
   * {@link intentDir} picks), `others` the losing copies a git merge left behind. A number with
   * a single folder costs no extra I/O.
   */
  private async rankedIntentDirs(): Promise<{ chosen: string[]; others: string[] }> {
    const byNumber = new Map<string, string[]>();
    for (const dir of await this.intentDirs()) {
      const name = basename(dir);
      byNumber.set(name, [...(byNumber.get(name) ?? []), dir]);
    }
    const chosen: string[] = [];
    const others: string[] = [];
    for (const [name, dirs] of byNumber) {
      const pick = dirs.length === 1 ? dirs[0]! : this.intentDir(name);
      chosen.push(pick);
      others.push(...dirs.filter((dir) => dir !== pick));
    }
    return { chosen, others };
  }

  /** Every intent folder: `intents/IN-x/` and `missions/MS-y/intents/IN-x/`. */
  private async intentDirs(): Promise<string[]> {
    const parents = [join(this.root, INTENTS_DIR)];
    for (const mission of (await listDirNames(join(this.root, MISSIONS_DIR))).sort()) {
      if (kindOfEntityNumber(mission) !== 'mission') continue;
      parents.push(join(this.root, MISSIONS_DIR, mission, INTENTS_DIR));
    }
    const dirs: string[] = [];
    for (const parent of parents) {
      for (const name of (await listDirNames(parent)).sort()) {
        if (kindOfEntityNumber(name) === 'intent') dirs.push(join(parent, name));
      }
    }
    return dirs;
  }

  /** Absolute path of an entity file: `<dir>/<NUMBER>.md`. */
  entityPath(kind: EntityKind, entityNumber: string, scope: EntityScope = {}): string {
    return join(this.entityDir(kind, scope, entityNumber), `${safeSegment(entityNumber)}.md`);
  }

  /**
   * The single record → path mapping: where a record belongs, read from its own frontmatter
   * (`<kind>_number`, `intent`, `mission`). {@link writeEntity} moves a file that is elsewhere.
   */
  canonicalPath(kind: EntityKind, frontmatter: LocalRecord): string {
    const entityNumber = normaliseNumber(stringField(frontmatter, numberKey(kind)));
    if (!entityNumber) throw storeError(`A ${kind} record has no \`${numberKey(kind)}\`.`);
    return this.entityPath(kind, entityNumber, {
      intent: normaliseNumber(stringField(frontmatter, 'intent')),
      mission: normaliseNumber(stringField(frontmatter, 'mission')),
    });
  }

  /** `<root>/docs/<slug>.md`; a slug that is not a single safe path segment is refused. */
  documentPath(slug: string): string {
    if (!isSafePathSegment(slug)) throw unsafeDocumentSlug(slug);
    return join(this.root, DOCS_DIR, `${slug}.md`);
  }

  /**
   * The work log of an intent, mission or issue, beside its record: `intents/IN-x/IN-x.log.md`,
   * `missions/MS-x/MS-x.log.md`, or `<the issue's folder>/IS-x.log.md` (an issue's log moves
   * with the issue). An issue that cannot be found resolves to `inbox/issues/`.
   */
  async workLogPath(displayNumber: string): Promise<string> {
    const kind = kindOfEntityNumber(displayNumber);
    if (kind === 'intent') {
      return join(this.intentDir(safeSegment(displayNumber)), `${displayNumber}${LOG_SUFFIX}`);
    }
    if (kind === 'mission') {
      return join(this.entityDir(kind, {}, displayNumber), `${displayNumber}${LOG_SUFFIX}`);
    }
    if (kind === 'issue') {
      const issue = await this.tryReadEntity('issue', displayNumber);
      const dir = issue ? dirname(locationOf(issue)) : this.entityDir('issue');
      return join(dir, `${safeSegment(displayNumber)}${LOG_SUFFIX}`);
    }
    throw storeError(`\`${displayNumber}\` has no work-log file (only intents, missions and issues do).`);
  }

  // ── Scaffold ─────────────────────────────────────────────────────────────

  /**
   * Open the workspace: `WORKSPACE_NOT_FOUND` when `<root>` holds none, otherwise bring an
   * older one forward and return `workspace.yml`.
   *
   * A workspace written by an older CLI is migrated here — on the first command that opens
   * it, not on some separate `orbitmap migrate` the user would have to know about. `migrate`
   * also refuses a workspace from a newer CLI and sweeps in files an older CLI wrote to
   * pre-v3 places; an up-to-date, clean workspace costs a few directory reads.
   */
  async open(): Promise<WorkspaceFile> {
    if (!(await this.isWorkspace())) {
      throw OrbitMapAPIError.workspaceNotFound(
        `No OrbitMap workspace found at ${this.root}. Run \`orbitmap init\` to create one.`,
      );
    }
    let workspace = await this.readWorkspace();
    if ((await this.migrate(workspace)).migrated) {
      workspace = await this.readWorkspace();
    }
    return workspace;
  }

  /**
   * The absolute path of the Markdown file this document was read from or written to (files
   * mode shows it as `file_path`) — not derived from its slug, which may differ from the file name.
   */
  documentLocation(doc: DocumentFile): string | undefined {
    const path = (doc as { [LOCATION]?: unknown })[LOCATION];
    return typeof path === 'string' ? path : undefined;
  }

  /** True when `<root>/workspace.yml` exists. */
  async isWorkspace(): Promise<boolean> {
    return pathExists(this.workspaceFile);
  }

  /**
   * Create the full directory layout ({@link WORKSPACE_DIRS}) plus `workspace.yml`, and optionally the
   * first area. Idempotent: re-scaffolding an existing workspace only fills in gaps and
   * leaves `workspace.yml` (and its counters) untouched.
   */
  async scaffold(options: ScaffoldOptions): Promise<WorkspaceFile> {
    await mkdir(this.root, { recursive: true });
    // Before any directory is created: an older workspace must be migrated while its
    // pre-v2 layout is still intact (creating `docs/` first would turn the rename into a
    // merge for no reason). No-op for a fresh directory and for an up-to-date workspace.
    await this.migrate();
    for (const dir of WORKSPACE_DIRS) {
      await mkdir(join(this.root, ...dir.split('/')), { recursive: true });
    }
    await mkdir(join(this.root, AREAS_DIR), { recursive: true });

    // The first area becomes the workspace's own default so that an
    // in-project workspace outranks the machine-wide `area` of the global config.
    const defaultArea = options.area
      ? fileSafeSlug(options.area.slug ?? slugify(options.area.name), 'area')
      : undefined;

    let workspace: WorkspaceFile;
    if (await this.isWorkspace()) {
      workspace = await this.readWorkspace();
      // Fill in — never clobber: a workspace scaffolded by an older CLI gains its
      // `default_area` on the next `init`, one that already declares an area keeps it.
      if (defaultArea && !workspace.default_area) {
        workspace.default_area = defaultArea;
        await this.writeWorkspace(workspace);
      }
    } else {
      workspace = {
        schema_version: TREE_LAYOUT_SCHEMA_VERSION,
        workspace_id: options.workspaceId ?? randomUUID(),
        name: options.name,
        slug: options.slug ?? slugify(options.name),
        description: options.description ?? '',
        settings: {},
        created_at: nowIso(),
        ...(defaultArea ? { default_area: defaultArea } : {}),
      };
      await this.writeWorkspace(workspace);
    }

    await this.ensureGitattributes();
    if (options.area) await this.scaffoldArea(options.area);
    return workspace;
  }

  /**
   * `<root>/.gitattributes` pinning LF line endings, so Windows `core.autocrlf` cannot
   * rewrite the Markdown/YAML. Never clobbers a file the user already has.
   */
  private async ensureGitattributes(): Promise<void> {
    try {
      await writeFile(join(this.root, GITATTRIBUTES_FILE_NAME), '* text=auto eol=lf\n', {
        encoding: 'utf8',
        flag: 'wx',
      });
    } catch (err) {
      if (!isErrnoCode(err, 'EEXIST')) {
        throw storeError(`Could not write ${GITATTRIBUTES_FILE_NAME}: ${(err as Error).message}`);
      }
    }
  }

  /** Interface name for {@link scaffoldArea} (the Postgres store has no scaffold). */
  async createArea(input: CreateAreaInput): Promise<AreaFile> {
    return this.scaffoldArea(input);
  }

  /**
   * Create `areas/<slug>/area.yml` — the area folder holds nothing else (v3: tasks, issues and
   * vibes carry the area as a field). Returns the existing `area.yml` untouched when the area
   * already exists.
   */
  async scaffoldArea(input: CreateAreaInput): Promise<AreaFile> {
    const slug = fileSafeSlug(input.slug ?? slugify(input.name), 'area');
    const dir = this.areaDir(slug);
    await mkdir(dir, { recursive: true });

    const existing = await this.tryReadArea(slug);
    if (existing) return existing;

    const area: AreaFile = {
      area_id: input.areaId ?? randomUUID(),
      name: input.name,
      slug,
      description: input.description ?? '',
      git_url: input.gitUrl ?? null,
      default_branch: input.defaultBranch ?? 'main',
      agent_instructions_template: input.agentInstructionsTemplate ?? null,
      settings: {},
      created_at: nowIso(),
    };
    await this.writeArea(area);
    return area;
  }

  // ── Schema migration ─────────────────────────────────────────────────────

  /**
   * Bring an existing workspace up to {@link LOCAL_SCHEMA_VERSION}, then record the new
   * version in `workspace.yml`. Idempotent, and cheap when nothing is due: the version is
   * read first and the lock is taken only when there is something to move.
   *
   * Refuses (`LOCAL_SCHEMA_TOO_NEW`, 409) a workspace whose version is above
   * {@link LOCAL_SCHEMA_VERSION}: a newer CLI wrote it in a layout this one would misread.
   *
   * **v1 → v2 — `documents/` becomes `docs/`.** One document, one copy, one
   * location in both modes: `<workspace>/docs/<slug>.md`. For the usual in-project workspace
   * (`<project>/.orbitmap`) that path is exactly where cloud mode's doc cache lives, so
   * the two modes agree on where a document is.
   *
   * That overlap is also why the migration is more than a rename: the pre-v2 doc cache used
   * `<cwd>/.orbitmap/docs/`, so a local workspace may already have a `docs/` full of
   * cache downloads. Those are frontmatter-less copies — left in place they would be read
   * back as corrupt documents — so the files the cache manifest owns are removed together
   * with the manifest before the real documents move in. Deleting them is safe by
   * definition: a cache entry is a copy of something the workspace or the server still has.
   *
   * **v2 → v3 — the browsable tree.** See {@link migrateToTreeLayout}. The same
   * step also runs on an up-to-date workspace whenever a pre-v3 place holds a file (the
   * *legacy sweep*): a teammate on CLI 0.21.x or older, sharing the repository, still writes
   * there, and those records must not go missing for everyone else.
   *
   * `known` is the `workspace.yml` the caller already read, to spare a second read.
   */
  async migrate(known?: WorkspaceFile): Promise<MigrationResult> {
    const upToDate: MigrationResult = {
      migrated: false,
      from: LOCAL_SCHEMA_VERSION,
      to: LOCAL_SCHEMA_VERSION,
      movedDocuments: 0,
      movedRecords: 0,
      movedLogs: 0,
    };
    if (!known && !(await this.isWorkspace())) return upToDate;
    const version = schemaVersionOf(known ?? (await this.readWorkspace()));
    assertSchemaNotTooNew(version);
    if (version === LOCAL_SCHEMA_VERSION) {
      if (!(await this.hasLegacyFiles())) return upToDate;
      return this.withLock(async () => ({ ...upToDate, ...(await this.migrateToTreeLayout()) }));
    }

    return this.withLock(async () => {
      // Re-read under the lock: another process may have migrated while we waited.
      const workspace = await this.readWorkspace();
      const from = schemaVersionOf(workspace);
      assertSchemaNotTooNew(from);
      if (from >= LOCAL_SCHEMA_VERSION) return upToDate;

      const movedDocuments = from < 2 ? await this.migrateDocumentsToDocs() : 0;
      const moved = await this.migrateToTreeLayout();

      workspace.schema_version = LOCAL_SCHEMA_VERSION;
      await this.writeWorkspace(workspace);
      return { migrated: true, from, to: LOCAL_SCHEMA_VERSION, movedDocuments, ...moved };
    });
  }

  /**
   * v2 → v3, also the legacy sweep. Runs under the lock; every step is idempotent, so a run
   * that crashed half-way converges on the next one.
   *
   * 1. `intents/IN-x.md` → `intents/IN-x/IN-x.md`, `missions/MS-x.md` → `missions/MS-x/MS-x.md`
   *    (bytes unchanged).
   * 2. Every task, issue and vibe in `areas/<slug>/{tasks,issues,vibes}/` and in the root
   *    `issues/` moves to {@link canonicalPath}; a task, vibe or area issue without an `area`
   *    field gets the slug of the folder it came from. Bodies are kept as they are.
   * 3. `logs/<NUMBER>.md` → `<NUMBER>.log.md` beside its record.
   * 4. Emptied legacy folders are removed — never one still holding something we did not move.
   *
   * When a target already exists, the source is removed only if it holds the same record
   * (an interrupted earlier move); a different record under the same number, or a diverged copy
   * of the same one, stops the migration with an error naming both files, so nothing is lost.
   * Work logs merge entry by entry.
   */
  private async migrateToTreeLayout(): Promise<{ movedRecords: number; movedLogs: number }> {
    let movedRecords = 0;
    let movedLogs = 0;

    for (const kind of ['intent', 'mission'] as const) {
      const dir = join(this.root, FOLDER_KIND_DIR[kind]!);
      for (const name of await listRecordFiles(dir)) {
        const entityNumber = basename(name, '.md');
        if (kindOfEntityNumber(entityNumber) !== kind) continue;
        const source = join(dir, name);
        const raw = await readTextFile(source);
        if (raw === undefined) continue;
        const { frontmatter } = parseFrontmatter(raw, source);
        // An intent already in the tree is compared where it is, wherever its link put it, so
        // a stale copy cannot become a second record with the same number.
        const live = kind === 'intent' ? join(this.intentDir(entityNumber), name) : undefined;
        const target =
          live && (await pathExists(live))
            ? live
            : this.canonicalPath(kind, { ...frontmatter, [numberKey(kind)]: entityNumber });
        await moveRecordFile(source, target, raw);
        movedRecords += 1;
      }
    }
    movedRecords += await this.placeIntentFolders();

    const sources: Array<{ dir: string; kind: EntityKind; area: string | null }> = [
      { dir: join(this.root, LEGACY_ISSUES_DIR), kind: 'issue', area: null },
    ];
    const areaSlugs = (await listDirNames(join(this.root, AREAS_DIR))).sort();
    for (const slug of areaSlugs) {
      for (const sub of LEGACY_AREA_DIRS) {
        const kind: EntityKind = sub === 'tasks' ? 'task' : sub === 'issues' ? 'issue' : 'vibe';
        sources.push({ dir: join(this.root, AREAS_DIR, slug, sub), kind, area: slug });
      }
    }
    for (const source of sources) {
      for (const name of await listRecordFiles(source.dir)) {
        const entityNumber = basename(name, '.md');
        if (kindOfEntityNumber(entityNumber) !== source.kind) continue;
        await this.moveLegacyRecord(join(source.dir, name), source.kind, entityNumber, source.area);
        movedRecords += 1;
      }
      await removeIfEmpty(source.dir);
    }

    const logsDir = join(this.root, LEGACY_LOGS_DIR);
    for (const name of await listRecordFiles(logsDir)) {
      const displayNumber = basename(name, '.md');
      const kind = kindOfEntityNumber(displayNumber);
      if (kind !== 'intent' && kind !== 'mission' && kind !== 'issue') continue;
      await moveLogFile(join(logsDir, name), await this.workLogPath(displayNumber));
      movedLogs += 1;
    }
    await removeIfEmpty(logsDir);

    return { movedRecords, movedLogs };
  }

  /**
   * v3 → v4: every intent folder to where its record's `mission` says —
   * `missions/MS-x/intents/IN-y/` when linked, `intents/IN-y/` when not — in one rename that
   * carries the log, tasks and issues along. Another folder already at the target stops the
   * migration with an error naming both, so nothing is merged blindly. Returns the number moved.
   */
  private async placeIntentFolders(): Promise<number> {
    let moved = 0;
    for (const from of await this.intentDirs()) {
      const intentNumber = basename(from);
      const raw = await readTextFile(join(from, `${intentNumber}.md`));
      if (raw === undefined) continue;
      const { frontmatter } = parseFrontmatter(raw, from);
      const canonical = this.canonicalPath('intent', { ...frontmatter, intent_number: intentNumber });
      // Only the parent moves; the folder keeps its name (and its record file inside, its own).
      const to = join(dirname(dirname(canonical)), intentNumber);
      if (to === from) continue;
      if ((await pathExists(to)) && !(await isSameFile(from, to))) {
        throw storeError(
          `Cannot migrate ${from}: ${to} already exists. Keep one of the two folders, then run the command again.`,
        );
      }
      await renameWithRetry(from, to);
      if (this.isMissionIntentsDir(dirname(from))) await removeIfEmpty(dirname(from));
      moved += 1;
    }
    return moved;
  }

  /** One pre-v3 task/issue/vibe file to its v3 place, stamping the area of its old folder. */
  private async moveLegacyRecord(
    source: string,
    kind: EntityKind,
    entityNumber: string,
    folderArea: string | null,
  ): Promise<void> {
    const raw = await readTextFile(source);
    if (raw === undefined) return;
    const { frontmatter, body } = parseFrontmatter(raw, source);
    // The file name is the number the old CLI resolved it by; it decides the new name too.
    const target = this.canonicalPath(kind, { ...frontmatter, [numberKey(kind)]: entityNumber });
    if (folderArea && !stringField(frontmatter, 'area')) {
      frontmatter['area'] = folderArea;
      await moveRecordFile(source, target, serialiseFrontmatter(frontmatter, body));
    } else {
      await moveRecordFile(source, target, raw);
    }
  }

  /**
   * True when any pre-v3 place holds a file the migration would move: an `IS-` file in root
   * `issues/`, an `IN-`/`MS-`/`IS-` log in `logs/`, an `IN-`/`MS-` record directly in `intents/`
   * or `missions/`, or a matching record in an area's `tasks/`, `issues/`, `vibes/`. Anything
   * else (a README, notes) is not ours and never makes a command take the lock.
   */
  private async hasLegacyFiles(): Promise<boolean> {
    const places: Array<{ dir: string; kinds: EntityKind[] }> = [
      { dir: join(this.root, LEGACY_ISSUES_DIR), kinds: ['issue'] },
      { dir: join(this.root, LEGACY_LOGS_DIR), kinds: ['intent', 'mission', 'issue'] },
      { dir: join(this.root, INTENTS_DIR), kinds: ['intent'] },
      { dir: join(this.root, MISSIONS_DIR), kinds: ['mission'] },
    ];
    for (const slug of await listDirNames(join(this.root, AREAS_DIR))) {
      places.push(
        { dir: join(this.root, AREAS_DIR, slug, 'tasks'), kinds: ['task'] },
        { dir: join(this.root, AREAS_DIR, slug, 'issues'), kinds: ['issue'] },
        { dir: join(this.root, AREAS_DIR, slug, 'vibes'), kinds: ['vibe'] },
      );
    }
    for (const place of places) {
      for (const name of await listRecordFiles(place.dir)) {
        const kind = kindOfEntityNumber(basename(name, '.md'));
        if (kind && place.kinds.includes(kind)) return true;
      }
    }
    return false;
  }

  /** v1 → v2: move `documents/*` into `docs/`, dropping any stale doc cache sitting there. */
  private async migrateDocumentsToDocs(): Promise<number> {
    const legacy = join(this.root, LEGACY_DOCUMENTS_DIR);
    const target = join(this.root, DOCS_DIR);

    const entries = await safeReaddir(legacy);
    if (entries.length === 0) {
      // Nothing to move: an empty (or absent) `documents/` only has to disappear.
      await rm(legacy, { recursive: true, force: true });
      return 0;
    }

    await this.dropStaleDocCache(target);
    await mkdir(target, { recursive: true });

    let moved = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      await rename(join(legacy, entry.name), join(target, entry.name));
      moved += 1;
    }

    // Only remove the old directory once it holds nothing we did not move. Anything else
    // in there was put there by a human and is not ours to delete.
    if (entries.every((entry) => entry.isFile())) {
      await rm(legacy, { recursive: true, force: true });
    }
    return moved;
  }

  /**
   * Remove a pre-v2 doc *cache* from `dir`: the files its `.manifest.json` lists, and the
   * manifest itself. Files the manifest does not name are left alone — they are documents,
   * not cache.
   */
  private async dropStaleDocCache(dir: string): Promise<void> {
    const manifestPath = join(dir, DOC_CACHE_MANIFEST);
    const raw = await readTextFile(manifestPath);
    if (raw === undefined) return;

    let manifest: Record<string, { file?: unknown }> = {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        manifest = parsed as Record<string, { file?: unknown }>;
      }
    } catch {
      // Unreadable manifest: drop the manifest only, never guess at file names.
    }

    for (const entry of Object.values(manifest)) {
      const file = entry?.file;
      if (typeof file === 'string' && file && !file.includes('/') && !file.includes('\\')) {
        await rm(join(dir, file), { force: true });
      }
    }
    await rm(manifestPath, { force: true });
  }

  // ── workspace.yml / area.yml ─────────────────────────────────────────────

  async readWorkspace(): Promise<WorkspaceFile> {
    const raw = await readTextFile(this.workspaceFile);
    if (raw === undefined) {
      throw OrbitMapAPIError.workspaceNotFound(
        `No \`${WORKSPACE_FILE_NAME}\` found in ${this.root}. Run \`orbitmap init\` to create a workspace.`,
      );
    }
    const parsed = parseYamlObject<WorkspaceFile>(raw, this.workspaceFile);
    return parsed;
  }

  async writeWorkspace(workspace: WorkspaceFile): Promise<void> {
    await writeAtomic(this.workspaceFile, toYamlDocument(workspace));
  }

  async readArea(slug: string): Promise<AreaFile> {
    const area = await this.tryReadArea(slug);
    if (!area) {
      throw new OrbitMapAPIError(
        `Area \`${slug}\` was not found in this workspace.`,
        NOT_FOUND,
        404,
      );
    }
    return area;
  }

  async tryReadArea(slug: string): Promise<AreaFile | undefined> {
    // A user-supplied ref must never reach the filesystem as a path (`../x`, `a\\b`, `con`).
    if (!isSafePathSegment(slug)) return undefined;
    const raw = await readTextFile(this.areaFile(slug));
    if (raw === undefined) return undefined;
    return parseYamlObject<AreaFile>(raw, this.areaFile(slug));
  }

  async writeArea(area: AreaFile): Promise<void> {
    await writeAtomic(this.areaFile(area.slug), toYamlDocument(area));
  }

  /** Every area in the workspace, ordered by slug. */
  async listAreas(): Promise<AreaFile[]> {
    const slugs = await listDirNames(join(this.root, AREAS_DIR));
    const areas: AreaFile[] = [];
    for (const slug of slugs.sort()) {
      const area = await this.tryReadArea(slug);
      if (area) areas.push(area);
    }
    return areas;
  }

  /** Look an area up by slug; `undefined` when it does not exist. */
  async findAreaBySlug(slug: string): Promise<AreaFile | undefined> {
    return this.tryReadArea(slug);
  }

  // ── Transactions (ADR 0005) ──────────────────────────────────────────────

  /**
   * Run `fn` as one adapter-method transaction. Every adapter method runs in exactly one.
   *
   * - `write` takes the workspace lock ({@link withLock}) for the whole of `fn`.
   * - `read` takes no lock in files mode (reads stay lock-free); it only marks the context
   *   so that a nested `write` is detected.
   * - A `read` or `write` opened inside a `write` joins it; a `read` inside a `read` joins it;
   *   a `write` inside a `read` is a programming error and throws (a Postgres read
   *   transaction could not honour it, so the files store refuses it too).
   *
   * The context travels in AsyncLocalStorage, like the lock itself.
   */
  async transaction<T>(kind: TransactionKind, fn: () => Promise<T>): Promise<T> {
    const key = this.lockFile;
    const current = activeTransaction.getStore();
    if (current && current.key === key) {
      if (kind === 'write') assertNotInReadTransaction();
      return fn();
    }
    if (kind === 'read') return activeTransaction.run({ kind, key }, fn);
    return this.withLock(() => activeTransaction.run({ kind, key }, fn));
  }

  // ── Locking ──────────────────────────────────────────────────────────────

  /**
   * Run `fn` while holding the workspace's advisory `.lock` file.
   *
   * Guards multi-file operations (counter bump + entity write) against concurrent CLI
   * invocations. Reentrant within one async context, serialised within one process, and
   * retried `lockRetries` × `lockRetryDelayMs` against other processes before failing.
   * The lock is always released in a `finally`.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    assertNotInReadTransaction();
    const key = this.lockFile;
    const held = heldLocks.getStore();
    if (held?.has(key)) return fn();

    const previous = inProcessLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((res) => {
      release = res;
    });
    const chained = previous.then(() => mine);
    inProcessLocks.set(key, chained);

    await previous.catch(() => undefined);
    try {
      const lockContent = await this.acquireLockFile();
      const nested = new Set(held ?? []);
      nested.add(key);
      try {
        return await heldLocks.run(nested, fn);
      } finally {
        await this.releaseLockFile(lockContent);
      }
    } finally {
      release();
      if (inProcessLocks.get(key) === chained) inProcessLocks.delete(key);
    }
  }

  /** Takes the lock and returns the exact content written, which identifies it on release. */
  private async acquireLockFile(): Promise<string> {
    await mkdir(this.root, { recursive: true });
    let brokeStale = false;
    for (let attempt = 0; attempt <= this.lockRetries; attempt += 1) {
      try {
        const content = `${process.pid}\n${nowIso()}\n${hostname()}\n${pidNamespace()}\n${randomBytes(8).toString('hex')}\n`;
        const handle = await open(this.lockFile, 'wx');
        try {
          await handle.writeFile(content, 'utf8');
        } finally {
          await handle.close();
        }
        return content;
      } catch (err) {
        if (!isErrnoCode(err, 'EEXIST')) {
          throw storeError(
            `Could not create the workspace lock at ${this.lockFile}: ${(err as Error).message}`,
          );
        }
        // A crashed process leaves its lock behind: clear a stale one and retry at once
        // (once — the normal `wx` create above still decides who wins afterwards).
        if (!brokeStale && (await this.breakStaleLock())) {
          brokeStale = true;
          attempt -= 1;
          continue;
        }
        if (attempt < this.lockRetries) await delay(this.lockRetryDelayMs);
      }
    }
    throw new OrbitMapAPIError(
      `The OrbitMap workspace is locked by another process (${this.lockFile}). ` +
        `Waited ${this.lockRetries * this.lockRetryDelayMs}ms. ` +
        'If no other `orbitmap` command is running, delete that file and retry.',
      LOCK_TIMEOUT,
      409,
    );
  }

  /**
   * Remove the lock file when it is stale (see {@link isLockStale}). Returns true when the
   * lock is gone afterwards (broken by us, or already released), so the caller may retry.
   *
   * Two processes may judge the same lock stale at once. Removal is therefore a rename to a
   * unique name — only one rename of the same file succeeds — and the renamed content is
   * re-checked: if it is not what was judged stale, a fresh lock was taken in between, and
   * it is hard-linked back (best effort) instead of being destroyed.
   */
  private async breakStaleLock(): Promise<boolean> {
    let content: string;
    let mtimeMs: number;
    try {
      content = await readFile(this.lockFile, 'utf8');
      mtimeMs = (await stat(this.lockFile)).mtimeMs;
    } catch (err) {
      return isErrnoCode(err, 'ENOENT');
    }
    if (!isLockStale(content, mtimeMs, Date.now())) return false;

    const grave = this.graveName();
    try {
      await rename(this.lockFile, grave);
    } catch (err) {
      // Someone else broke or released it first — the lock is free to contend for again.
      return isErrnoCode(err, 'ENOENT');
    }
    const moved = await readFile(grave, 'utf8').catch(() => content);
    if (moved !== content) {
      // A fresh lock was taken between judging and renaming: put it back, and do not
      // contend this round — its owner holds the lock.
      await this.restoreLock(grave, moved);
      return false;
    }
    await rm(grave, { force: true }).catch(() => undefined);
    return true;
  }

  /** `.lock.<pid>.<random>.tmp` — a unique, gitignored name to move a lock file to. */
  private graveName(): string {
    return `${this.lockFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  }

  /** Put a lock file we moved away by mistake back (hard link, else a fresh `wx` create). */
  private async restoreLock(grave: string, content: string): Promise<void> {
    try {
      await link(grave, this.lockFile).catch(async () => {
        const handle = await open(this.lockFile, 'wx');
        try {
          await handle.writeFile(content, 'utf8');
        } finally {
          await handle.close();
        }
      });
    } catch {
      // Another lock already stands in its place; nothing more to restore.
    } finally {
      await rm(grave, { force: true }).catch(() => undefined);
    }
  }

  /** Remove the lock only if it is still the one we wrote — a broken lock may be someone else's now. */
  private async releaseLockFile(ours: string): Promise<void> {
    const grave = this.graveName();
    try {
      await rename(this.lockFile, grave);
    } catch {
      return;
    }
    const moved = await readFile(grave, 'utf8').catch(() => ours);
    if (moved === ours) await rm(grave, { force: true }).catch(() => undefined);
    else await this.restoreLock(grave, moved);
  }

  // ── Entity numbers ───────────────────────────────────────────────────────

  /**
   * A fresh entity number for `kind`: a random code no entity of **any** kind already uses
   * (the cloud keeps codes unique across all six tables, so a bare code stays unambiguous).
   * Runs under the advisory lock, so a concurrent create cannot take the same code between
   * the check and the write.
   */
  async nextEntityNumber(kind: EntityKind): Promise<string> {
    return this.withLock(async () => {
      const taken = new Set<string>();
      // File names are the numbers (`TS-a2b3c4.md`), so no file needs parsing.
      for (const other of Object.keys(ENTITY_PREFIXES) as EntityKind[]) {
        for (const path of await this.recordPaths(other)) {
          taken.add(basename(path, '.md').slice(3).toLowerCase());
        }
      }
      for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
        const code = this.generateCode();
        if (!taken.has(code.toLowerCase())) return formatEntityNumber(kind, code);
      }
      throw storeError(`Could not find a free ${kind} number after ${CODE_ATTEMPTS} attempts.`);
    });
  }

  // ── Entity read / write ──────────────────────────────────────────────────

  /**
   * Allocate the next entity number and write the file in a single locked operation.
   * `build` receives the freshly allocated number and returns the record to persist; the file
   * lands at {@link canonicalPath}. Tasks and vibes must carry an area: `options.area` is
   * stamped into the record when `build` left `area` unset.
   */
  async createEntity<K extends EntityKind>(
    kind: K,
    build: (entityNumber: string) => {
      frontmatter: RecordFor<K>;
      content: ContentFor<K>;
    },
    options: { area?: string | null } = {},
  ): Promise<FoundEntity<K>> {
    return this.withLock(async () => {
      const entityNumber = await this.nextEntityNumber(kind);
      const { frontmatter, content } = build(entityNumber);
      if (AREA_SCOPED_KINDS.includes(kind) && !stringField(frontmatter, 'area')) {
        if (!options.area) {
          throw storeError(`${kind} entities are area-scoped — an area slug is required.`);
        }
        (frontmatter as LocalRecord)['area'] = options.area;
      }
      const path = this.canonicalPath(kind, frontmatter);
      // A task's work log is invisible to entity code: a new task starts with an empty section.
      const body = serialiseContent(kind, content);
      const stored = kind === 'task' ? joinWorkLogSection(body, EMPTY_WORK_LOG_SECTION) : body;
      await writeAtomic(path, serialiseFrontmatter(frontmatter, stored));
      return locate(
        {
          kind,
          area: areaOfRecord(kind, frontmatter),
          frontmatter,
          // What a re-read would return, so writing this record back changes no bytes.
          content: parseContent(kind, normaliseBody(body)),
        },
        path,
      );
    });
  }

  /** Read an entity file by kind + number. Throws `NOT_FOUND` when missing. */
  async readEntity<K extends EntityKind>(
    kind: K,
    entityNumber: string,
    options: { area?: string | null } = {},
  ): Promise<FoundEntity<K>> {
    const found = await this.tryReadEntity(kind, entityNumber, options);
    if (!found) {
      throw new OrbitMapAPIError(
        `${entityNumber} was not found in this workspace.`,
        NOT_FOUND,
        404,
      );
    }
    return found;
  }

  /**
   * Read an entity file by kind + number, or `undefined` when it does not exist. With
   * `options.area`, a record whose `area` field names another area counts as missing.
   */
  async tryReadEntity<K extends EntityKind>(
    kind: K,
    entityNumber: string,
    options: { area?: string | null } = {},
  ): Promise<FoundEntity<K> | undefined> {
    if (!isSafePathSegment(entityNumber) || kindOfEntityNumber(entityNumber) !== kind) {
      return undefined;
    }
    for (const path of await this.candidatePaths(kind, entityNumber)) {
      const file = await this.readEntityAt<K>(path, kind);
      if (!file) continue;
      if (options.area && file.area !== options.area) return undefined;
      return file;
    }
    return undefined;
  }

  /**
   * Persist an entity file that was previously read (or built) by the store.
   *
   * The record's place follows its own frontmatter ({@link canonicalPath}): when a write
   * changed `intent` or `mission`, the file moves to the new folder — an issue takes its
   * `.log.md` along — an emptied `tasks/` or `issues/` folder of an intent or mission is pruned,
   * and the record's hidden location ({@link locationOf}) points at the new place.
   *
   * Runs under the workspace lock. The file is first RENAMED to its new place and then written,
   * so a crash in between leaves one file (in the right folder, with the old content) — never
   * two copies. For an intent the folder moves first, so such a crash leaves the folder in its
   * new mission while the record still names the old one; nothing is lost, and the next write
   * of that intent puts the two back in agreement. A record that is no longer where it was read (another command moved or removed
   * it meanwhile) is not written: `LOCAL_WRITE_CONFLICT` (409), so a stale read cannot
   * resurrect a second copy in the old folder.
   */
  async writeEntity<K extends EntityKind>(file: FoundEntity<K>): Promise<void> {
    // A link is stored in the spelling it is filed under, so every reader that compares it
    // as a string agrees with the folder.
    for (const key of ['intent', 'mission']) {
      const link = stringField(file.frontmatter, key);
      if (link) (file.frontmatter as LocalRecord)[key] = normaliseNumber(link);
    }
    const origin = locationOf(file);
    const label = stringField(file.frontmatter, numberKey(file.kind)) ?? basename(origin, '.md');
    let writtenBody = '';
    let target = '';
    await this.withLock(async () => {
      const source = resolve(origin);
      const onDisk = await readTextFile(source);
      if (onDisk === undefined) throw writeConflict(label);
      // Content that still equals what the file parses to was not changed by the caller, so the
      // on-disk bytes stay as they are, hand edits included. A content change rewrites the
      // sections and keeps the text above them, which no field holds.
      // A task's work log is not part of `file.content`: whatever is on disk NOW is kept, so a
      // stale in-memory record can never clobber entries appended since it was read.
      const stored = parseFrontmatter(onDisk, source).body;
      let body: string;
      if (sameContent(parseContent(file.kind, stored), file.content)) {
        body = stored;
      } else {
        const preamble = unmappedPreamble(file.kind, stored);
        body = (preamble ? `${preamble}\n\n` : '') + serialiseContent(file.kind, file.content);
        if (file.kind === 'task') body = joinWorkLogSection(body, splitWorkLogSection(stored).workLog);
      }
      writtenBody = body;
      const text = serialiseFrontmatter(file.frontmatter, body);
      // Under the lock: a task's place depends on where its intent's folder is, which another
      // command may have just moved.
      target = this.canonicalPath(file.kind, file.frontmatter);
      const [fromParent, toParent] = [dirname(dirname(source)), dirname(dirname(target))];
      if (file.kind === 'intent' && fromParent !== toParent) {
        // An intent is its folder: linking it to a mission (or unlinking it) moves the whole
        // folder — record, log, tasks, issues — in one rename. Only the parent
        // changes; the folder and record keep their names.
        const from = dirname(source);
        const to = join(toParent, basename(from));
        // A folder with no file anywhere inside (a git merge can leave `intents/IN-x/tasks/`
        // behind) holds nothing to lose: it is removed so it does not block the move.
        if (!(await isSameFile(from, to)) && (await holdsNoFile(to))) await removeEmptyTree(to);
        if ((await pathExists(to)) && !(await isSameFile(from, to))) {
          throw storeError(
            `Cannot move ${label} to ${to}: another folder is already there (${from} stays).`,
          );
        }
        await renameWithRetry(from, to);
        if (this.isMissionIntentsDir(dirname(from))) await removeIfEmpty(dirname(from));
        target = join(to, basename(source));
      } else if (file.kind === 'intent') {
        // Same parent: the intent stays in its folder under the name it has — renaming only
        // the record would leave its log, tasks and issues behind.
        target = source;
      } else if (source !== target) {
        if ((await pathExists(target)) && !(await isSameFile(source, target))) {
          throw storeError(
            `Cannot move ${label} to ${target}: another file is already there (${source} stays).`,
          );
        }
        await renameWithRetry(source, target);
        if (file.kind === 'issue') {
          try {
            await moveLogFile(logPathBeside(source), logPathBeside(target));
          } catch (err) {
            // Never leave an issue apart from its log: put the record back and fail.
            await renameWithRetry(target, source).catch(() => undefined);
            throw err;
          }
        }
        await this.pruneEmptyGroupDir(dirname(source));
      }
      await writeAtomic(target, text);
    });
    locate(file, target);
    file.area = areaOfRecord(file.kind, file.frontmatter);
    // What a re-read would return (CRLF and outer blank lines in the input are
    // not what is stored), so callers echo the stored content, not their input.
    file.content = parseContent(file.kind, normaliseBody(writtenBody));
  }

  /**
   * Delete an entity file previously located by the store — a HARD delete, mirroring the
   * provider (no soft-delete state exists anywhere in the product). The entity counter is
   * deliberately NOT rewound: numbers are identities, and reusing one would point old
   * references at a different object.
   */
  async deleteEntity(file: FoundEntity): Promise<void> {
    await this.withLock(async () => {
      const path = locationOf(file);
      await rm(path, { force: true });
      await this.pruneEmptyGroupDir(dirname(resolve(path)));
    });
  }

  /** Write a raw frontmatter+body pair to an explicit path (atomic). */
  async writeFileRecord(
    path: string,
    frontmatter: LocalRecord,
    body = '',
  ): Promise<void> {
    await writeAtomic(path, serialiseFrontmatter(frontmatter, body));
  }

  // ── Lookups ──────────────────────────────────────────────────────────────

  /**
   * Locate any entity by its entity number (`TS-a2b3c4`) or by its uuid.
   *
   * Entity numbers resolve directly from the prefix + directory layout; uuids require a
   * scan of the workspace (small by construction). Returns `undefined` when not found.
   */
  async findEntity(ref: string): Promise<FoundEntity | undefined> {
    const trimmed = ref.trim();
    const kind = kindOfEntityNumber(trimmed);
    if (kind) {
      const upper = `${trimmed.slice(0, 2).toUpperCase()}${trimmed.slice(2).toLowerCase()}`;
      return this.tryReadEntity(kind, upper);
    }
    for (const candidate of Object.keys(ENTITY_PREFIXES) as EntityKind[]) {
      const matches = await this.listEntities(candidate);
      const hit = matches.find((file) => file.frontmatter.id === trimmed);
      if (hit) return hit;
    }
    return undefined;
  }

  /** Like {@link findEntity} but throws `NOT_FOUND` instead of returning `undefined`. */
  async requireEntity(ref: string): Promise<FoundEntity> {
    const found = await this.findEntity(ref);
    if (!found) {
      throw new OrbitMapAPIError(
        `\`${ref}\` was not found in this workspace.`,
        NOT_FOUND,
        404,
      );
    }
    return found;
  }

  /**
   * All entities of one kind, sorted by entity number for stable output.
   *
   * - `area` keeps only records whose `area` field names that area (tasks, issues, vibes;
   *   ignored for the other kinds). A workspace-level issue (`area: null`) matches no area.
   * - `intent` / `mission` (tasks, issues) read only that intent's or mission's folder instead
   *   of the whole tree — the folder holds exactly the records linked to it.
   */
  async listEntities<K extends EntityKind>(
    kind: K,
    options: {
      area?: string | null;
      intent?: string | null;
      mission?: string | null;
      light?: boolean;
      numbers?: readonly string[];
    } = {},
  ): Promise<FoundEntity<K>[]> {
    const files: FoundEntity<K>[] = [];
    // A git merge can leave a task or issue in two copies of an intent folder. The paths come
    // in ranked order ({@link groupDirs}), so the first copy is the one a lookup reads; the
    // rest are skipped, or a last-wins map (the dependency graph) would see the stale one.
    const seen = new Set<string>();
    for (const path of await this.recordPaths(kind, options)) {
      if (seen.has(basename(path))) continue;
      const file = await this.readEntityAt<K>(path, kind);
      if (!file) continue;
      seen.add(basename(path));
      if (options.area && AREA_FIELD_KINDS.has(kind) && file.area !== options.area) continue;
      files.push(file);
    }
    files.sort((a, b) => basename(locationOf(a)).localeCompare(basename(locationOf(b))));
    return files;
  }

  // ── Work logs ────────────────────────────────────────────────────────────

  /**
   * The target's work log, oldest first; `[]` when it has none or the target is unknown.
   * Storage is private: a task's log is the `## Work Log` section of its file, an intent's,
   * mission's or issue's is `<NUMBER>.log.md` beside the record.
   */
  async readWorkLog(target: LogTarget): Promise<WorkLogEntry[]> {
    const number = normaliseNumber(target.ref.trim()) ?? target.ref;
    if (target.kind === 'task') {
      const file = await this.tryReadEntity('task', number);
      if (!file) return [];
      return parseWorkLog(
        parseFrontmatter(await readFile(locationOf(file), 'utf8'), locationOf(file)).body,
      );
    }
    const raw = await readTextFile(await this.workLogPath(number));
    return raw === undefined ? [] : parseWorkLog(raw);
  }

  /**
   * Append entries to the target's log under the workspace lock, in order, existing entries
   * copied verbatim. Pass the entries, or a function that gets the CURRENT entries (read under
   * the lock) and returns what to append plus a `result` — the content guard and the `log_id`
   * index are computed there, atomically. The array form resolves to the new entry count.
   * A task target must exist (`NOT_FOUND`); the other kinds create `<NUMBER>.log.md` on demand.
   * The task's frontmatter (`updated_at`) is not touched by a log append.
   */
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
    const number = normaliseNumber(target.ref.trim()) ?? target.ref;
    return this.withLock(async () => {
      let path: string;
      let frontmatter: LocalRecord | undefined;
      let text: string;
      if (target.kind === 'task') {
        const file = await this.tryReadEntity('task', number);
        if (!file) {
          throw new OrbitMapAPIError(`${number} was not found in this workspace.`, NOT_FOUND, 404);
        }
        path = locationOf(file);
        const parsed = parseFrontmatter(await readFile(path, 'utf8'), path);
        frontmatter = parsed.frontmatter;
        text = parsed.body;
      } else {
        path = await this.workLogPath(number);
        text = (await readTextFile(path)) ?? '';
      }
      const current = text.length > 0 ? parseWorkLog(text) : [];
      const planned = typeof entries === 'function' ? entries(current) : { entries, result: undefined };
      if (planned.entries.length === 0) {
        return typeof entries === 'function' ? (planned.result as T) : current.length;
      }
      const next = planned.entries.reduce((body, entry) => appendWorkLogEntry(body, entry), text);
      await writeAtomic(
        path,
        frontmatter ? serialiseFrontmatter(frontmatter, next) : `${next.replace(/\s+$/, '')}\n`,
      );
      return typeof entries === 'function' ? (planned.result as T) : current.length + planned.entries.length;
    });
  }

  // ── Documents ────────────────────────────────────────────────────────────

  /**
   * Read `docs/<slug>.md`, or `undefined` when it does not exist. A file whose frontmatter
   * `slug` is not a single safe path segment is refused with `LOCAL_STORE_ERROR`.
   */
  async findDocumentBySlug(
    slug: string,
  ): Promise<DocumentFile | undefined> {
    // `slug` is a raw user reference: anything that is not a plain file name is not a slug.
    if (!isSafePathSegment(slug)) return undefined;
    const path = this.documentPath(slug);
    // A symbolic link is not a document: it could point at any file on the machine.
    if (await isSymbolicLink(path)) return undefined;
    const raw = await readTextFile(path);
    if (raw === undefined) return undefined;
    const doc = parseDocumentFile(raw, path);
    if (!hasSafeSlug(doc.frontmatter)) {
      throw storeError(
        `Document file ${path} has an invalid slug ${JSON.stringify(doc.frontmatter.slug)} in its frontmatter: ` +
          'a slug must be a plain file name (no `/`, `\\`, `..` or control characters). Fix the frontmatter to use it.',
      );
    }
    return doc;
  }

  /** Like {@link findDocumentBySlug} but throws `NOT_FOUND` when missing. */
  async readDocument(slug: string): Promise<DocumentFile> {
    const doc = await this.findDocumentBySlug(slug);
    if (!doc) {
      throw new OrbitMapAPIError(
        `Document \`${slug}\` was not found in this workspace.`,
        NOT_FOUND,
        404,
      );
    }
    return doc;
  }

  /**
   * Every document in `docs/`, ordered by file name. A file whose frontmatter `slug` is not a
   * single safe path segment is left out: it can be neither addressed nor written safely.
   */
  async listDocuments(): Promise<DocumentFile[]> {
    const docs: DocumentFile[] = [];
    for (const path of await this.documentFilePaths()) {
      const raw = await readTextFile(path);
      if (raw === undefined) continue;
      const doc = parseDocumentFile(raw, path);
      if (hasSafeSlug(doc.frontmatter)) docs.push(doc);
    }
    return docs;
  }

  /**
   * Write a document atomically. An existing document (matched by its `id`) is rewritten in
   * the file it lives in, whatever that file is named; only a new document gets a file of its
   * own, `docs/<slug>.md`. The slug is never used as a path unless it is a safe path segment.
   */
  async writeDocument(
    frontmatter: DocumentRecord,
    body: string,
  ): Promise<DocumentFile> {
    if (!hasSafeSlug(frontmatter)) throw unsafeDocumentSlug(String(frontmatter.slug));
    let path = await this.existingDocumentFile(frontmatter);
    if (path === undefined) {
      // No file holds this document's id: it goes to the file named after its slug. A file already
      // there with ANOTHER slug is a different document (renamed by hand, or a name differing only
      // by case on some filesystems) and must not be replaced.
      path = this.documentPath(String(frontmatter.slug ?? ''));
      if (await this.holdsAnotherSlug(path, frontmatter.slug)) {
        throw storeError(
          `Cannot store document ${JSON.stringify(frontmatter.slug)}: ${path} already holds another document. ` +
            'Rename that file to match its own slug, or choose another slug.',
        );
      }
    }
    await mkdir(dirname(path), { recursive: true });
    await writeAtomic(path, serialiseFrontmatter(frontmatter, body));
    return locate({ frontmatter, body: normaliseBody(body) }, path);
  }

  /** The Markdown files of `docs/`, sorted by name. */
  private async documentFilePaths(): Promise<string[]> {
    const dir = join(this.root, DOCS_DIR);
    return (await listMarkdownFiles(dir))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => join(dir, name));
  }

  /** True when `path` is a document file whose slug is not `slug` (an unreadable one counts). */
  private async holdsAnotherSlug(path: string, slug: unknown): Promise<boolean> {
    const raw = await readTextFile(path);
    if (raw === undefined) return false;
    try {
      return parseFrontmatter<DocumentRecord>(raw, path).frontmatter.slug !== slug;
    } catch {
      return true;
    }
  }

  /**
   * The file that already holds the document `frontmatter.id`: `docs/<slug>.md` when that is
   * it, otherwise the first file in name order whose frontmatter carries the id. A hand-written
   * document without an id is matched by its slug instead. `undefined` for a new document.
   */
  private async existingDocumentFile(frontmatter: DocumentRecord): Promise<string | undefined> {
    const hasId = (id: unknown): boolean => typeof id === 'string' && id.length > 0;
    const { id, slug } = frontmatter;
    if (!hasId(id) && !slug) return undefined;
    const holdsIt = async (path: string): Promise<boolean> => {
      const raw = await readTextFile(path);
      if (raw === undefined) return false;
      try {
        const stored = parseFrontmatter<DocumentRecord>(raw, path).frontmatter;
        return hasId(id) ? stored.id === id : !hasId(stored.id) && stored.slug === slug;
      } catch {
        return false;
      }
    };
    const bySlug = typeof frontmatter.slug === 'string' && isSafePathSegment(frontmatter.slug)
      ? this.documentPath(frontmatter.slug)
      : undefined;
    if (bySlug && (await holdsIt(bySlug))) return bySlug;
    for (const path of await this.documentFilePaths()) {
      if (path !== bySlug && (await holdsIt(path))) return path;
    }
    return undefined;
  }

  // ── Internals ────────────────────────────────────────────────────────────

  /** The `tasks/` (or `issues/`) folder of every group: `inbox/`, each intent, each mission. */
  private async groupDirs(kind: EntityKind): Promise<string[]> {
    const sub = GROUP_SUBDIR[kind]!;
    const dirs = [join(this.root, INBOX_DIR, sub)];
    // The chosen intent folders come first, so a task a git merge left in two copies of an
    // intent is read from the copy its canonical path points at.
    const { chosen, others } = await this.rankedIntentDirs();
    for (const intent of [...chosen, ...others]) dirs.push(join(intent, sub));
    for (const name of (await listDirNames(join(this.root, MISSIONS_DIR))).sort()) {
      dirs.push(join(this.root, MISSIONS_DIR, name, sub));
    }
    return dirs;
  }

  /**
   * Paths of every record of `kind` (file names only, nothing parsed). Intents and missions
   * are `<dir>/<NUMBER>/<NUMBER>.md` for each sub-folder — the file may be absent.
   */
  private async recordPaths(
    kind: EntityKind,
    options: { intent?: string | null; mission?: string | null } = {},
  ): Promise<string[]> {
    let dirs: string[];
    if (GROUP_SUBDIR[kind]) {
      if (options.intent || options.mission) {
        const ref = (options.intent ?? options.mission)!;
        if (!isSafePathSegment(ref)) return [];
        dirs = [this.entityDir(kind, options.intent ? { intent: ref } : { mission: ref })];
      } else {
        dirs = await this.groupDirs(kind);
      }
    } else if (FLAT_DIR[kind]) {
      dirs = [join(this.root, FLAT_DIR[kind]!)];
    } else if (kind === 'intent') {
      // One path per intent: when a git merge left the record in two folders, the copy
      // {@link intentDir} picks is the one listed, so an intent is never listed twice.
      return (await this.rankedIntentDirs()).chosen.map((dir) => join(dir, `${basename(dir)}.md`));
    } else {
      const parent = join(this.root, FOLDER_KIND_DIR[kind]!);
      return (await listDirNames(parent))
        .filter((name) => kindOfEntityNumber(name) === kind)
        .map((name) => join(parent, name, `${name}.md`));
    }
    const paths: string[] = [];
    for (const dir of dirs) {
      for (const name of await listRecordFiles(dir)) paths.push(join(dir, name));
    }
    return paths;
  }

  /** Every path an entity number could occupy, in search order (no file is parsed). */
  private async candidatePaths(kind: EntityKind, entityNumber: string): Promise<string[]> {
    const fileName = `${entityNumber}.md`;
    if (GROUP_SUBDIR[kind]) {
      return (await this.groupDirs(kind)).map((dir) => join(dir, fileName));
    }
    if (kind === 'intent') return [join(this.intentDir(entityNumber), fileName)];
    return [this.entityPath(kind, entityNumber)];
  }

  /** `missions/MS-x/intents/` — removed once the last intent left it. */
  private isMissionIntentsDir(dir: string): boolean {
    return (
      basename(dir) === INTENTS_DIR &&
      dirname(dirname(dir)) === join(this.root, MISSIONS_DIR) &&
      kindOfEntityNumber(basename(dirname(dir))) === 'mission'
    );
  }

  /**
   * Remove an intent's or mission's `tasks/` / `issues/` folder once a move left it empty.
   * `inbox/` folders are part of the scaffold and stay.
   */
  private async pruneEmptyGroupDir(dir: string): Promise<void> {
    const group = dirname(dir);
    const parent = dirname(group);
    const isGroupSubdir =
      (parent === join(this.root, INTENTS_DIR) ||
        parent === join(this.root, MISSIONS_DIR) ||
        this.isMissionIntentsDir(parent)) &&
      (basename(dir) === TASKS_SUBDIR || basename(dir) === ISSUES_SUBDIR);
    if (!isGroupSubdir) return;
    try {
      await rmdir(dir);
    } catch {
      // Not empty (or already gone): nothing to prune.
    }
  }

  private async readEntityAt<K extends EntityKind>(
    path: string,
    kind: K,
  ): Promise<FoundEntity<K> | undefined> {
    const raw = await readTextFile(path);
    if (raw === undefined) return undefined;
    const parsed = parseFrontmatter<RecordFor<K>>(raw, path);
    const { frontmatter } = parsed;
    // Entity code sees typed content only; a task's work log goes through the log API.
    const content = parseContent(kind, parsed.body);
    return locate({ kind, area: areaOfRecord(kind, frontmatter), frontmatter, content }, path);
  }
}

// ── Where a record lives ────────────────────────────────────────────────────

/**
 * The location of a record read from disk. Records handed to entity code carry no `path`
 * (a database store has none to give); the files store keeps it under this symbol instead.
 * The property is enumerable so an object spread (`{ ...file, frontmatter }`) keeps it, but a
 * symbol key is invisible to `Object.keys`, `JSON.stringify` and `for…in`.
 */
const LOCATION = Symbol('orbitmap.files.location');

/** Attach `path` to a record as its hidden location (and return the record). */
function locate<T extends object>(record: T, path: string): T {
  Object.defineProperty(record, LOCATION, {
    value: path,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return record;
}

/**
 * The hidden location of a record this store handed out. Exported for files-mode tests and
 * tooling that inspect the file; entity code never sees it (it is not on `WorkspaceStore`).
 */
export function locationOf(record: object): string {
  const path = (record as { [LOCATION]?: unknown })[LOCATION];
  if (typeof path !== 'string') {
    throw storeError('This record was not read or created by the store, so it has no location to write to.');
  }
  return path;
}

/** Kinds whose record carries an `area` field. */
const AREA_FIELD_KINDS: ReadonlySet<EntityKind> = new Set(['task', 'issue', 'vibe']);

/** The `area` field of a task, issue or vibe; `null` for every other kind. */
function areaOfRecord(kind: EntityKind, frontmatter: LocalRecord): string | null {
  return AREA_FIELD_KINDS.has(kind) ? stringField(frontmatter, 'area') : null;
}

/** `<dir>/IS-x.md` → `<dir>/IS-x.log.md`. */
function logPathBeside(recordPath: string): string {
  return join(dirname(recordPath), `${basename(recordPath, '.md')}${LOG_SUFFIX}`);
}

/** `ts-ABC123` → `TS-abc123`: the spelling entity numbers are stored and filed under. */
function normaliseNumber(ref: string | null): string | null {
  if (!ref || !/^[A-Za-z]{2}-/.test(ref)) return ref;
  return `${ref.slice(0, 2).toUpperCase()}${ref.slice(2).toLowerCase()}`;
}

function writeConflict(label: string): OrbitMapAPIError {
  return new OrbitMapAPIError(
    `${label} was moved or removed by another command while this one ran. Nothing was written; run the command again.`,
    LOCAL_WRITE_CONFLICT,
    409,
  );
}

/** True when both paths name one file (e.g. a case-only difference on macOS or Windows). */
async function isSameFile(a: string, b: string): Promise<boolean> {
  try {
    // bigint: on Windows a file id above 2^53 would lose precision as a number.
    const [sa, sb] = await Promise.all([stat(a, { bigint: true }), stat(b, { bigint: true })]);
    return sa.dev === sb.dev && sa.ino === sb.ino && sa.ino !== 0n;
  } catch {
    return false;
  }
}

/** `rename`, retried on the errors Windows raises while another program holds the file. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 5 || !code || !RENAME_RETRY_CODES.includes(code)) {
        throw storeError(`Could not move ${from} to ${to}: ${(err as Error).message}`);
      }
      await delay(50);
    }
  }
}

/**
 * Migration move of a record file whose bytes are `content`. When `target` already exists, the
 * source is removed only if both hold the same record with the same fields and body (an earlier,
 * interrupted move); anything else stops with an error naming both files — a different record
 * under the same number (sequential numbers minted on two branches) or a copy edited on both
 * sides must be reconciled by a person, never silently dropped.
 */
async function moveRecordFile(source: string, target: string, content: string): Promise<void> {
  if (resolve(source) === resolve(target)) return;
  const existing = await readTextFile(target);
  if (existing === undefined) {
    await writeAtomic(target, content);
  } else if (!sameRecord(existing, content, target, source)) {
    throw storeError(
      `Cannot migrate ${source}: ${target} already holds a different version of that number. ` +
        'Keep one of the two files (or give one a new number), then run the command again.',
    );
  }
  await rm(source, { force: true });
}

/** Two record files with equal frontmatter and equal body. */
function sameRecord(a: string, b: string, pathA: string, pathB: string): boolean {
  const left = parseFrontmatter(a, pathA);
  const right = parseFrontmatter(b, pathB);
  return (
    left.body === right.body &&
    JSON.stringify(sortKeys(left.frontmatter)) === JSON.stringify(sortKeys(right.frontmatter))
  );
}

function sortKeys(record: LocalRecord): LocalRecord {
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
}

/**
 * Move a work-log file to `target`, merging when both exist: the entries (`### …` blocks) of the
 * source that the target lacks are appended after the target's, without the source's preamble,
 * so no entry is lost or duplicated and the target's last entry keeps its metadata line.
 */
async function moveLogFile(source: string, target: string): Promise<void> {
  // One file under two spellings (case-insensitive filesystems): nothing to move, and
  // removing the "source" would delete the only copy.
  if (resolve(source) === resolve(target) || (await isSameFile(source, target))) return;
  const raw = await readTextFile(source);
  if (raw === undefined) return;
  const existing = await readTextFile(target);
  if (existing === undefined) {
    await writeAtomic(target, raw);
  } else {
    const have = new Set(logEntryBlocks(existing));
    const missing = logEntryBlocks(raw).filter((block) => !have.has(block));
    if (missing.length > 0) {
      await writeAtomic(target, `${[existing.replace(/\s+$/, ''), ...missing].join('\n\n')}\n`);
    }
  }
  await rm(source, { force: true });
}

/** The `### <iso> · <type> · <author>` entry blocks of a work-log file, each trimmed. */
function logEntryBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (ENTRY_HEADING_RE.test(line)) {
      if (current) blocks.push(current.join('\n').trim());
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) blocks.push(current.join('\n').trim());
  return blocks;
}

/** Remove `dir` when it is empty; anything left inside (or no such folder) leaves it alone. */
async function removeIfEmpty(dir: string): Promise<void> {
  try {
    await rmdir(dir);
  } catch {
    // Not empty, or already gone.
  }
}

/**
 * Whether `dir` is a real folder (not a symlink or junction) holding folders only, at any
 * depth. A symlink anywhere inside counts as a file; nothing is followed.
 */
async function holdsNoFile(dir: string): Promise<boolean> {
  const stats = await lstat(dir).catch(() => null);
  if (!stats?.isDirectory()) return false;
  for (const entry of await safeReaddir(dir)) {
    if (!entry.isDirectory() || !(await holdsNoFile(join(dir, entry.name)))) return false;
  }
  return true;
}

/** Remove a folder {@link holdsNoFile} cleared. Only `rmdir` is used, so a file that appeared since keeps it. */
async function removeEmptyTree(dir: string): Promise<void> {
  for (const entry of await safeReaddir(dir)) {
    if (entry.isDirectory()) await removeEmptyTree(join(dir, entry.name));
  }
  await removeIfEmpty(dir);
}

/**
 * A timestamp as a string that sorts in time order (ISO 8601 UTC), or '' when it is absent or
 * not a date. YAML may hand back a string or a Date, and a hand-edited value may carry an offset.
 */
function comparableTime(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

/** Refuse a workspace written by a newer CLI. */
function assertSchemaNotTooNew(version: number): void {
  if (version > LOCAL_SCHEMA_VERSION) {
    throw new OrbitMapAPIError(
      `This workspace was written by a newer OrbitMap CLI (schema ${version}). ` +
        'Update the CLI: npm i -g orbitmap@latest',
      LOCAL_SCHEMA_TOO_NEW,
      409,
    );
  }
}

/** A record number or link joined into a path — refused when it is not one plain segment. */
function safeSegment(name: string): string {
  if (!isSafePathSegment(name)) {
    throw storeError(`\`${name}\` cannot be used as a file or folder name (an entity number or an intent/mission link is expected).`);
  }
  return name;
}

// ── Free functions ──────────────────────────────────────────────────────────

/** Errors a rename hits on Windows while an editor, antivirus or sync client holds the file. */
const RENAME_RETRY_CODES = ['EPERM', 'EBUSY', 'EACCES'];

export interface WriteAtomicOptions {
  /** Rename attempts before giving up. Default 5. */
  renameAttempts?: number;
  /** Pause between rename attempts. Default 50 ms. */
  renameDelayMs?: number;
  /** Test seam for the final rename. */
  rename?: (from: string, to: string) => Promise<void>;
}

/**
 * Atomic write: serialise to a uniquely named `<file>.<pid>.<random>.tmp` in the same
 * directory, then rename over the target (retried on EPERM/EBUSY/EACCES, which Windows
 * raises while another program has the target open). The temp file is removed on any
 * failure, so no `.tmp` litter is left behind.
 */
export async function writeAtomic(
  path: string,
  content: string,
  options: WriteAtomicOptions = {},
): Promise<void> {
  assertNotInReadTransaction();
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const attempts = options.renameAttempts ?? 5;
  const renameFile = options.rename ?? rename;
  try {
    await writeFile(tmp, content, 'utf8');
    for (let attempt = 1; ; attempt += 1) {
      try {
        await renameFile(tmp, target);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= attempts || !code || !RENAME_RETRY_CODES.includes(code)) throw err;
        await delay(options.renameDelayMs ?? 50);
      }
    }
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw storeError(`Could not write ${target}: ${(err as Error).message}`);
  }
}

/**
 * The pid-namespace identity of this process: on Linux the target of
 * `/proc/self/ns/pid` (`pid:[4026531836]`), which tells containers that share a hostname
 * apart; empty elsewhere (and when `/proc` is unreadable).
 */
export function pidNamespace(): string {
  if (process.platform !== 'linux') return '';
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return '';
  }
}

/**
 * Whether the contents of a lock file (`pid\ntimestamp\nhostname\nns\nnonce`) describe an
 * abandoned lock: it is older than {@link LOCK_STALE_MS}, or its owner is a dead process
 * (ESRCH). The pid is only trusted when the hostname AND the pid namespace both match this
 * process (on Linux the namespace must be known) — a lock synced from another machine, or
 * left by another container sharing a hostname, falls back to the age rule, as do locks
 * written in the older 2- and 3-line formats. An unreadable lock is aged by the file's mtime.
 */
export function isLockStale(content: string, mtimeMs: number, now: number): boolean {
  const [pidLine, stampLine, hostLine, nsLine, nonceLine] = content.split(/\r?\n/).map((line) => line.trim());
  const pid = /^\d+$/.test(pidLine ?? '') ? Number(pidLine) : undefined;
  const stamp = Date.parse(stampLine ?? '');
  const writtenAt = pid !== undefined && Number.isFinite(stamp) ? stamp : mtimeMs;

  if (now - writtenAt > LOCK_STALE_MS) return true;
  if (pid === undefined || hostLine !== hostname() || !nonceLine) return false;
  const ns = pidNamespace();
  if (nsLine !== ns || (process.platform === 'linux' && ns === '')) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return isErrnoCode(err, 'ESRCH');
  }
}

/**
 * The `schema_version` of a `workspace.yml`, defaulting to **1** — the version that shipped
 * before the field was ever bumped, and therefore what a missing or unusable value means.
 */
export function schemaVersionOf(workspace: WorkspaceFile): number {
  const version = Number(workspace.schema_version);
  return Number.isFinite(version) && version > 0 ? version : 1;
}

/** ISO-8601 UTC, second precision — the timestamp format used across the format. */
export function nowIso(): string {
  return `${new Date().toISOString().slice(0, 19)}Z`;
}

/** Lowercase, dash-separated slug, or `''` when nothing usable is left. */
function slugifyRaw(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/** Lowercase, dash-separated slug — used for workspace/area defaults. */
export function slugify(value: string): string {
  return slugifyRaw(value) || 'workspace';
}

/** Names Windows refuses as a file or directory name, with or without an extension. */
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** True for `con`, `nul`, `com1`… — and for `con.txt`, which Windows treats the same. */
export function isWindowsReservedName(name: string): boolean {
  return WINDOWS_RESERVED_NAME.test(name.split('.')[0] ?? '');
}

/** Append `-<suffix>` to a slug that would be an invalid file name on Windows (`con` → `con-doc`). */
export function fileSafeSlug(slug: string, suffix: string): string {
  return isWindowsReservedName(slug) ? `${slug}-${suffix}` : slug;
}

/**
 * The slug a document title is stored under: {@link slugify} without its `workspace`
 * fallback (a title of only symbols gets a collision-free `doc-<random>`), and safe as a
 * Windows file name.
 */
export function documentSlug(title: string): string {
  const slug = slugifyRaw(title);
  return slug ? fileSafeSlug(slug, 'doc') : `doc-${randomBytes(3).toString('hex')}`;
}

/**
 * True when `name` can be joined into a path as ONE segment: not empty, not `.`/`..`, no
 * `/` or `\\`, no NUL or control characters. The guard for user-supplied slugs and refs on
 * LOOKUP; it deliberately lets Windows device names and `: * ? " < > |` through so data a
 * user already has on macOS/Linux stays reachable (Windows answers those with ENOENT/EINVAL,
 * which the readers map to "not found"). New names are made safe by {@link fileSafeSlug}.
 */
export function isSafePathSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    // eslint-disable-next-line no-control-regex
    !/[\\/\u0000-\u001f]/.test(name)
  );
}

// ── Small helpers ───────────────────────────────────────────────────────────

function storeError(message: string): OrbitMapAPIError {
  return new OrbitMapAPIError(message, LOCAL_STORE_ERROR, 500);
}

/** Parse a document file and attach the path it was read from. */
function parseDocumentFile(raw: string, path: string): DocumentFile {
  const { frontmatter, body } = parseFrontmatter<DocumentRecord>(raw, path);
  return locate({ frontmatter, body }, path);
}

/** True when `path` itself is a symbolic link (its last segment; parent directories may be links). */
async function isSymbolicLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * True when a document's frontmatter `slug` is absent or a single safe path segment. A
 * document without a slug stays readable by id; a slug like `../x` is never accepted.
 */
function hasSafeSlug(frontmatter: DocumentRecord): boolean {
  const slug = (frontmatter as { slug?: unknown }).slug;
  return slug === undefined || slug === null || (typeof slug === 'string' && isSafePathSegment(slug));
}

function unsafeDocumentSlug(slug: string): OrbitMapAPIError {
  return storeError(
    `Document slug ${JSON.stringify(slug)} is not a plain file name (no \`/\`, \`\\\`, \`..\` or control characters).`,
  );
}

function where(source?: string): string {
  return source ? ` in ${source}` : '';
}

function parseYamlObject<T extends LocalRecord>(raw: string, source: string): T {
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    throw storeError(`Invalid YAML in ${source}: ${(err as Error).message}`);
  }
  if (parsed === null || parsed === undefined) return {} as T;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw storeError(`Expected a YAML mapping in ${source}.`);
  }
  return parsed as T;
}

function toYamlDocument(value: LocalRecord): string {
  let text = stringifyYaml(value, { lineWidth: 0 });
  if (!text.endsWith('\n')) text += '\n';
  return text;
}

async function readTextFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if (
      isErrnoCode(err, 'ENOENT') ||
      isErrnoCode(err, 'EISDIR') ||
      isErrnoCode(err, 'EINVAL') ||
      isErrnoCode(err, 'ENAMETOOLONG')
    ) {
      return undefined;
    }
    throw storeError(`Could not read ${path}: ${(err as Error).message}`);
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const entries = await safeReaddir(dir);
  return entries
    .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.md')
    .map((entry) => entry.name);
}

/** Record files of a folder: `*.md` without the `*.log.md` work logs that sit beside them. */
async function listRecordFiles(dir: string): Promise<string[]> {
  return (await listMarkdownFiles(dir)).filter(
    (name) => !name.toLowerCase().endsWith(LOG_SUFFIX),
  );
}

function isDirSync(path: string): boolean {
  return statSyncOrNull(path)?.isDirectory() ?? false;
}

function isFileSync(path: string): boolean {
  return statSyncOrNull(path)?.isFile() ?? false;
}

/** What {@link readTextFile} also treats as "not found": a name the filesystem cannot hold. */
const NOT_THERE_CODES = ['ENOENT', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG'];

/** Like the async helpers: only "not there" is swallowed; a permission error surfaces. */
function statSyncOrNull(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch (err) {
    if (NOT_THERE_CODES.some((code) => isErrnoCode(err, code))) return null;
    throw storeError(`Could not read ${path}: ${(err as Error).message}`);
  }
}

function listDirNamesSync(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) return [];
    throw storeError(`Could not list ${dir}: ${(err as Error).message}`);
  }
}

async function listDirNames(dir: string): Promise<string[]> {
  const entries = await safeReaddir(dir);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function safeReaddir(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) return [];
    throw storeError(`Could not list ${dir}: ${(err as Error).message}`);
  }
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === code
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((res) => {
    setTimeout(res, ms);
  });
}
