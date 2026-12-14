/**
 * The content of a files workspace, read for the move to Postgres (`files-import.ts`).
 *
 * The originals are never touched: opening an older workspace upgrades its layout in place, so a
 * temporary copy of the store's own files is opened instead. What the files store would pass over
 * without a word (a symbolic link, a record in a folder it does not read) or refuse one file at a
 * time (broken frontmatter) is collected as a problem: the move is all or nothing, and the person
 * sees the whole list at once.
 */
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { OrbitMapAPIError } from '../../errors.js';
import { DOCUMENT_TYPES, INTENT_ROADMAP_PRIORITIES, ISSUE_STATUSES, PRIORITIES } from '../../enums.js';
import { DOC_CACHE_MANIFEST } from '../../paths.js';
import {
  DELIVERY_STATUSES,
  DOCUMENT_STATUSES,
  IDEA_STATUSES,
  INTENT_STATUSES,
  ISSUE_SEVERITIES,
  MISSION_STATUSES,
  TASK_LOG_TYPES,
  TASK_STATUSES,
  VIBE_TYPES,
} from '../local/rules.js';
import { ENTRY_HEADING_RE, WORK_LOG_HEADING_RE, WORK_LOG_NOTE } from '../local/markdown-sections.js';
import { parseWorkLog, splitTaskBody, type WorkLogEntry } from '../local/shapes.js';
import { unmappedPreamble } from '../local/store-content.js';
import {
  AREAS_DIR,
  AREA_FILE_NAME,
  DOCS_DIR,
  IDEAS_DIR,
  INBOX_DIR,
  INTENTS_DIR,
  ISSUES_SUBDIR,
  LEGACY_DOCUMENTS_DIR,
  LEGACY_ISSUES_DIR,
  LEGACY_LOGS_DIR,
  LOG_SUFFIX,
  LocalStore,
  MISSIONS_DIR,
  TASKS_SUBDIR,
  VIBES_DIR,
  WORKSPACE_FILE_NAME,
  kindOfEntityNumber,
  locationOf,
  parseFrontmatter,
} from '../local/store.js';
import {
  ENTITY_PREFIXES,
  type AreaFile,
  type DocumentRecord,
  type EntityKind,
  type FoundEntity,
  type LocalRecord,
} from '../local/types.js';

export interface SourceArea {
  /** The folder name, which is what records name the area by. */
  slug: string;
  area: AreaFile;
}

export interface SourceRecord extends FoundEntity {
  /** `TS-a2b3c4`, normalised: the file name, which is what the files store finds a record by. */
  number: string;
  /** The work log in file order (empty for ideas and vibes, which have none). */
  log: WorkLogEntry[];
}

export interface SourceDocument {
  /** File name, to name the document in a problem. */
  file: string;
  frontmatter: DocumentRecord;
  body: string;
}

/** Why a record cannot be moved. `number` is a record number, or a path inside the workspace. */
export interface ImportProblem {
  number: string;
  problem: string;
}

export type CountKey = EntityKind | 'document' | 'log';
export type ImportCounts = Record<CountKey, number>;

export interface FilesWorkspaceSource {
  workspaceId: string;
  name: string;
  areas: SourceArea[];
  records: SourceRecord[];
  documents: SourceDocument[];
  counts: ImportCounts;
  /** Files that could not be read at all; `validateFilesWorkspace` reports them with the rest. */
  unreadable: ImportProblem[];
  /** What every file held when it was read, as a hash by path; `changedFiles` compares it. */
  fingerprint: ReadonlyMap<string, string>;
}

/** The files were changed between reading them and moving them. */
export const FILES_IMPORT_CHANGED = 'FILES_IMPORT_CHANGED';

const KINDS = Object.keys(ENTITY_PREFIXES) as EntityKind[];

/** The store's own entries of a workspace root, older layouts included. Nothing else is copied. */
const STORE_DIRS = [
  AREAS_DIR,
  INTENTS_DIR,
  MISSIONS_DIR,
  INBOX_DIR,
  IDEAS_DIR,
  VIBES_DIR,
  LEGACY_ISSUES_DIR,
  LEGACY_LOGS_DIR,
] as const;
const DOCUMENT_DIRS = [DOCS_DIR, LEGACY_DOCUMENTS_DIR] as const;

/** Folders in which every Markdown file is taken for a record (in the current layout only). */
const RECORD_DIRS: ReadonlySet<string> = new Set([TASKS_SUBDIR, ISSUES_SUBDIR, IDEAS_DIR, VIBES_DIR]);

/** Folders of older layouts (and of areas), where a project may keep files of its own. */
const SHARED_DIRS: ReadonlySet<string> = new Set([LEGACY_ISSUES_DIR, LEGACY_LOGS_DIR, AREAS_DIR]);

const isMarkdown = (name: string): boolean => name.toLowerCase().endsWith('.md');
const isLog = (name: string): boolean => name.toLowerCase().endsWith(LOG_SUFFIX);

/** `TS-abc123` of `TS-abc123.md` and `TS-abc123.log.md`. */
const recordName = (file: string): string => file.slice(0, isLog(file) ? -LOG_SUFFIX.length : -'.md'.length);

/** `ts-ABC123` → `TS-abc123`. */
const normalise = (number: string): string => `${number.slice(0, 2).toUpperCase()}${number.slice(2).toLowerCase()}`;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ── Reading ─────────────────────────────────────────────────────────────────

/**
 * Read everything a files workspace holds. Throws when the workspace as a whole cannot be read
 * (a newer format, two versions of one record in an older layout); defects of single files are
 * collected in `unreadable`.
 */
export async function readFilesWorkspace(dir: string): Promise<FilesWorkspaceSource> {
  const root = resolve(dir);
  const temp = await mkdtemp(join(tmpdir(), 'orbitmap-import-'));
  const copy = join(temp, 'workspace');
  // Paths in messages name the person's files, never the copy.
  const original = (text: string): string => text.split(copy).join(root);
  try {
    const unreadable: ImportProblem[] = [];
    const fingerprint = await new LocalStore(root).withLock(async () => {
      const files = await storeFiles(root, unreadable);
      for (const file of files) {
        await mkdir(dirname(join(copy, file)), { recursive: true });
        await copyFile(join(root, file), join(copy, file));
      }
      return fingerprintOf(copy, files);
    });
    return { ...(await readCopy(copy, unreadable, original)), fingerprint };
  } catch (err) {
    if (err instanceof OrbitMapAPIError) {
      throw new OrbitMapAPIError(original(err.message), err.code, err.status, err.details);
    }
    throw new Error(original(messageOf(err)));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/**
 * Run `move` while no command can write to the files, and only if they still hold what `source`
 * was read from: a task created while the question was open must not stay behind unnoticed.
 */
export async function whileUnchanged<T>(dir: string, source: FilesWorkspaceSource, move: () => Promise<T>): Promise<T> {
  const root = resolve(dir);
  return new LocalStore(root).withLock(async () => {
    if ((await changedFiles(root, source)).length > 0) {
      throw new OrbitMapAPIError(
        `The files in ${root} changed while init was running. None of this work was moved; run init again.`,
        FILES_IMPORT_CHANGED,
        409,
      );
    }
    return move();
  });
}

/** The files that are new, different or gone since `source` was read. */
export async function changedFiles(dir: string, source: FilesWorkspaceSource): Promise<string[]> {
  const now = await fingerprintOf(dir, await storeFiles(dir, []));
  const paths = new Set([...source.fingerprint.keys(), ...now.keys()]);
  return [...paths].filter((path) => now.get(path) !== source.fingerprint.get(path)).sort();
}

async function fingerprintOf(root: string, files: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const hashes = new Map<string, string>();
  for (const file of files) {
    // A file may go between listing and reading; then it counts as gone.
    const content = await readFile(join(root, file)).catch(() => undefined);
    if (content) hashes.set(file, createHash('sha256').update(content).digest('hex'));
  }
  return hashes;
}

/** The store's own files, relative to the workspace root, sorted. Links are reported, not followed. */
async function storeFiles(root: string, problems: ImportProblem[]): Promise<string[]> {
  const files = [WORKSPACE_FILE_NAME];
  const walk = async (path: string): Promise<void> => {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      const child = join(path, entry.name);
      const wanted = isMarkdown(entry.name) || entry.name === AREA_FILE_NAME || entry.name === DOC_CACHE_MANIFEST;
      if (entry.isSymbolicLink()) {
        const target = await stat(join(root, child)).catch(() => undefined);
        if (hidesWork(path, entry.name, wanted, target?.isDirectory() === true)) {
          problems.push({
            number: child.split(sep).join('/'),
            problem: 'is a symbolic link, which is not followed; put the real file there, or remove the link',
          });
        }
      } else if (entry.isDirectory()) {
        await walk(child);
      } else if (entry.isFile() && wanted) {
        files.push(child);
      }
    }
  };
  for (const name of [...STORE_DIRS, ...DOCUMENT_DIRS]) {
    // A linked top-level folder is read through, as the files store reads it; the copy is real.
    const target = await stat(join(root, name)).catch(() => undefined);
    if (target?.isDirectory()) await walk(name);
  }
  return files.sort();
}

/** Whether a link in `folder` stands for something the files store would otherwise read. */
function hidesWork(folder: string, name: string, wanted: boolean, directory: boolean): boolean {
  const top = folder.split(sep)[0]!;
  if ((DOCUMENT_DIRS as readonly string[]).includes(top)) return wanted && folder === top;
  if (!SHARED_DIRS.has(top)) return wanted || directory;
  return directory ? top === AREAS_DIR : name === AREA_FILE_NAME || kindOfEntityNumber(recordName(name)) !== undefined;
}

async function readCopy(
  copy: string,
  unreadable: ImportProblem[],
  original: (text: string) => string,
): Promise<Omit<FilesWorkspaceSource, 'fingerprint'>> {
  const inside = (path: string): string => relative(copy, path).split(sep).join('/');
  const report = (path: string, problem: string): void => {
    unreadable.push({ number: inside(path), problem });
  };

  // The store stops at the first broken record, so broken ones are taken out of the copy first.
  const broken = new Set<string>();
  for (const path of await markdownFiles(copy, STORE_DIRS)) {
    const name = basename(path);
    if (isLog(name) || inside(path).startsWith(`${LEGACY_LOGS_DIR}/`)) continue;
    const number = basename(name, '.md');
    const kind = kindOfEntityNumber(number);
    if (!kind) {
      if (!RECORD_DIRS.has(basename(dirname(path)))) continue; // a person's own notes
      if (SHARED_DIRS.has(inside(path).split('/')[0]!) && !(await namesRecord(path))) continue;
      report(path, 'is not named by a record number (such as TS-abc123.md)');
      await rm(path);
      continue;
    }
    try {
      const { frontmatter } = parseFrontmatter(await readFile(path, 'utf8'), path);
      const own = frontmatter[`${kind}_number`];
      if (own !== undefined && own !== null && normalise(String(own)) !== normalise(number)) {
        report(path, `names itself ${String(own)} inside the file; the two must agree`);
      }
    } catch (err) {
      unreadable.push({ number, problem: original(messageOf(err)) });
      broken.add(normalise(number));
      await rm(path);
    }
  }

  const store = new LocalStore(copy);
  const workspace = await store.open();

  const areas: SourceArea[] = [];
  for (const entry of await readdir(join(copy, AREAS_DIR), { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    try {
      const area = await store.tryReadArea(entry.name);
      if (area) areas.push({ slug: entry.name, area });
    } catch (err) {
      unreadable.push({ number: `${AREAS_DIR}/${entry.name}`, problem: original(messageOf(err)) });
    }
  }
  areas.sort((a, b) => (a.slug < b.slug ? -1 : 1));

  const records: SourceRecord[] = [];
  /** Every file a record or its log was read from, by name. */
  const used = new Map<string, { path: string; text: string }>();
  for (const kind of KINDS) {
    for (const file of await store.listEntities(kind)) {
      const path = locationOf(file);
      const number = normalise(basename(path, '.md'));
      const text = await readFile(path, 'utf8');
      used.set(basename(path), { path, text });
      const body = parseFrontmatter(text, path).body;
      let log: WorkLogEntry[] = [];
      if (kind === 'task') {
        log = parseWorkLog(body);
        if (hasStrayLogText(splitTaskBody(body).workLog)) report(path, STRAY_LOG_TEXT);
      } else if (kind === 'intent' || kind === 'mission' || kind === 'issue') {
        const logPath = `${path.slice(0, -'.md'.length)}${LOG_SUFFIX}`;
        const logText = await readFile(logPath, 'utf8').catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return undefined;
          throw err;
        });
        if (logText !== undefined) {
          used.set(basename(logPath), { path: logPath, text: logText });
          log = parseWorkLog(logText);
          if (hasStrayLogText(logText)) report(logPath, STRAY_LOG_TEXT);
        }
      }
      // Text above the description heading has no field of its own; it goes on top of the description.
      const preamble = unmappedPreamble(kind, body);
      if (preamble) {
        const content = file.content as { description: string | null };
        content.description = content.description ? `${preamble}\n\n${content.description}` : preamble;
      }
      records.push({ ...file, number, log });
    }
  }

  // What the store passed over: a record in a folder it does not read, a log without its record,
  // a second, different copy left by a git merge.
  for (const path of await markdownFiles(copy, STORE_DIRS)) {
    const name = basename(path);
    const number = recordName(name);
    if (!kindOfEntityNumber(number) || broken.has(normalise(number))) continue;
    const read = used.get(name);
    if (read?.path === path) continue;
    if (read && read.text === (await readFile(path, 'utf8'))) continue;
    report(
      path,
      read
        ? `differs from ${inside(read.path)}, the copy OrbitMap uses; keep one of the two`
        : 'is in a folder where OrbitMap does not look for it; move it, or remove it',
    );
  }

  const documents = await readDocuments(copy, report, original);
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, records.filter((r) => r.kind === kind).length]));
  return {
    workspaceId: typeof workspace.workspace_id === 'string' ? workspace.workspace_id : '',
    name: String(workspace.name ?? ''),
    areas,
    records,
    documents,
    counts: {
      ...counts,
      document: documents.length,
      log: records.reduce((sum, record) => sum + record.log.length, 0),
    } as ImportCounts,
    unreadable,
  };
}

/** Whether the frontmatter gives a record number, as a copy `TS-abc123 2.md` made by a sync tool does. */
async function namesRecord(path: string): Promise<boolean> {
  try {
    const { frontmatter } = parseFrontmatter<LocalRecord>(await readFile(path, 'utf8'), path);
    return KINDS.some((kind) => `${kind}_number` in frontmatter);
  } catch {
    return false;
  }
}

const STRAY_LOG_TEXT = 'has work-log text outside any dated entry; put it into an entry or the description, or remove it';

/** Whether a log holds text that belongs to no entry. `log` starts at its heading, or is a whole log file. */
function hasStrayLogText(log: string): boolean {
  const lines = log.split(/\r?\n/);
  const heading = lines.findIndex((line) => WORK_LOG_HEADING_RE.test(line));
  if (heading < 0) return log.trim() !== ''; // without the heading no entry is read at all
  const first = lines.findIndex((line, index) => index > heading && ENTRY_HEADING_RE.test(line));
  return lines
    .slice(0, first < 0 ? lines.length : first)
    .some((line, index) => index !== heading && line.trim() !== '' && line.trim() !== WORK_LOG_NOTE);
}

/** Whether a file says it is a document of a files workspace, not any Markdown with frontmatter. */
const isDocument = (fm: object): boolean => 'slug' in fm && 'version' in fm;

async function readDocuments(
  copy: string,
  report: (path: string, problem: string) => void,
  original: (text: string) => string,
): Promise<SourceDocument[]> {
  const downloads = await downloadedFiles(join(copy, DOCS_DIR));
  const documents: SourceDocument[] = [];
  for (const path of await markdownFiles(copy, DOCUMENT_DIRS)) {
    const listed = dirname(path) === join(copy, DOCS_DIR);
    // `docs pull` in a Postgres or cloud folder writes to this same directory. Its files are listed
    // in the manifest: copies of documents stored elsewhere, whatever their text starts with.
    const download = listed && downloads.has(basename(path));
    try {
      const document = parseFrontmatter<DocumentRecord>(await readFile(path, 'utf8'), path);
      if (listed && (!download || isDocument(document.frontmatter))) {
        documents.push({ file: basename(path), ...document });
      } else if (!listed && isDocument(document.frontmatter)) {
        report(path, `is a document in a folder where OrbitMap does not look for it; move it to ${DOCS_DIR}/, or remove it`);
      }
    } catch (err) {
      if (listed && !download) report(path, original(messageOf(err)));
    }
  }
  return documents;
}

async function downloadedFiles(docs: string): Promise<Set<string>> {
  try {
    const manifest = JSON.parse(await readFile(join(docs, DOC_CACHE_MANIFEST), 'utf8')) as Record<string, { file?: unknown }>;
    return new Set(Object.values(manifest).map((entry) => basename(String(entry?.file ?? ''))));
  } catch {
    return new Set(); // no manifest, or not one: every file is a document
  }
}

/** Every Markdown file below the given folders of `root`, sorted. */
async function markdownFiles(root: string, folders: readonly string[]): Promise<string[]> {
  const paths: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) await walk(join(dir, entry.name));
      else if (entry.isFile() && isMarkdown(entry.name)) paths.push(join(dir, entry.name));
    }
  };
  for (const folder of folders) await walk(join(root, folder));
  return paths.sort();
}

// ── Checking ────────────────────────────────────────────────────────────────

/** Work-log types of the database: what a caller writes plus what the rules write themselves. */
const LOG_TYPES: readonly string[] = [...TASK_LOG_TYPES, 'status_change', 'outcomes_change', 'membership_change'];

interface FieldSpec {
  /** Text a record must have. */
  required: readonly string[];
  /** Text a record may have. */
  text: readonly string[];
  enums: Readonly<Record<string, readonly string[]>>;
  /** Closed values that may be absent. */
  optionalEnums?: Readonly<Record<string, readonly string[]>>;
  integers: readonly string[];
  links: Readonly<Record<string, EntityKind>>;
  lists?: Readonly<Record<string, EntityKind | 'area'>>;
  area?: 'required' | 'optional';
  content?: 'required';
}

const FIELDS: Record<EntityKind, FieldSpec> = {
  task: {
    required: ['title'],
    text: ['branch_name', 'estimated_effort', 'agent_instructions'],
    enums: { status: TASK_STATUSES, priority: PRIORITIES },
    optionalEnums: { delivery_status: DELIVERY_STATUSES },
    integers: ['sort_order', 'mission_position'],
    links: { intent: 'intent', mission: 'mission', parent_task: 'task' },
    lists: { depends_on: 'task', related: 'task' },
    area: 'required',
  },
  issue: {
    required: ['title'],
    text: [],
    enums: { status: ISSUE_STATUSES, severity: ISSUE_SEVERITIES },
    optionalEnums: { delivery_status: DELIVERY_STATUSES },
    integers: ['mission_position'],
    links: { intent: 'intent', mission: 'mission', related_task: 'task', resolved_task: 'task' },
    area: 'optional',
  },
  idea: {
    required: [],
    text: ['title'],
    enums: { status: IDEA_STATUSES, priority: PRIORITIES },
    integers: ['mission_position'],
    links: { mission: 'mission' },
    lists: { areas: 'area' },
    content: 'required',
  },
  vibe: {
    required: [],
    text: ['title'],
    enums: { type: VIBE_TYPES },
    integers: [],
    links: { task: 'task' },
    area: 'required',
    content: 'required',
  },
  intent: {
    required: ['name'],
    text: ['design', 'plan'],
    enums: { status: INTENT_STATUSES },
    optionalEnums: { roadmap_priority: INTENT_ROADMAP_PRIORITIES },
    integers: ['mission_position'],
    links: { mission: 'mission' },
    lists: { areas: 'area' },
  },
  mission: {
    required: ['name'],
    text: ['outcome'],
    enums: { status: MISSION_STATUSES },
    integers: ['sort_order'],
    links: {},
  },
};

const absent = (value: unknown): boolean => value === undefined || value === null || value === '';
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** The instant a file names, or `undefined` when Postgres could not hold it. */
export function instantOf(value: unknown): Date | undefined {
  if (typeof value !== 'string' && !(value instanceof Date)) return undefined;
  const date = new Date(value);
  const year = date.getUTCFullYear();
  return Number.isNaN(date.getTime()) || year < 1 || year > 9999 ? undefined : date;
}

/** A real calendar day, `YYYY-MM-DD`. */
function isDay(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return instantOf(value)?.toISOString().slice(0, 10) === value;
}

/** Postgres text cannot hold a NUL character or half of a surrogate pair. */
function holdsUnstorableText(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\0') || /[\uD800-\uDFFF]/u.test(value);
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([key, item]) => holdsUnstorableText(key) || holdsUnstorableText(item));
}

/** Everything the database would refuse, or that would point nowhere, in one list. */
export function validateFilesWorkspace(source: FilesWorkspaceSource): ImportProblem[] {
  const problems = [...source.unreadable];
  const add = (number: string, problem: string): void => {
    problems.push({ number, problem });
  };
  const show = (value: unknown): string => JSON.stringify(value) ?? 'none';

  if (!source.workspaceId) {
    add(WORKSPACE_FILE_NAME, 'has no workspace_id, which tells whether this workspace was moved before; add one (any UUID)');
  }

  const areas = new Set(source.areas.map((area) => area.slug));
  for (const { slug, area } of source.areas) {
    const label = `${AREAS_DIR}/${slug}`;
    if (!SLUG.test(slug)) add(label, 'has a name other than lower-case letters, digits and single dashes');
    if (area.slug !== slug) add(label, `names itself ${show(area.slug)} in ${AREA_FILE_NAME}; the two must agree`);
    if (absent(area.name)) add(label, 'has no name');
    checkDates(area, label);
    for (const field of ['name', 'description', 'git_url', 'default_branch', 'agent_instructions_template']) checkText(area, field, label);
    if (!absent(area.settings) && !isMapping(area.settings)) add(label, 'has settings that are not a mapping');
    if (holdsUnstorableText(area)) add(label, 'holds a character Postgres cannot store');
  }

  // A record that could not be read is reported once, not again for every link to it.
  const known = new Set([
    ...source.records.map((record) => record.number),
    ...source.unreadable.flatMap(({ number }) => (kindOfEntityNumber(number) ? [normalise(number)] : [])),
  ]);
  const numbers = new Set<string>();
  const randomCodes = new Map<string, string>();
  for (const record of source.records) checkRecord(record);

  const slugs = new Map<string, string>();
  for (const doc of source.documents) checkDocument(doc);
  return problems;

  function isMapping(value: unknown): boolean {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  function checkText(record: LocalRecord, field: string, label: string): void {
    const value = record[field];
    if (typeof value === 'object' && value !== null) add(label, `has a ${field} that is not text`);
  }

  function checkDates(record: LocalRecord, label: string): void {
    if (!instantOf(record['created_at'])) add(label, `has an unreadable created_at: ${show(record['created_at'])}`);
    if (!absent(record['updated_at']) && !instantOf(record['updated_at'])) {
      add(label, `has an unreadable updated_at: ${show(record['updated_at'])}`);
    }
  }

  function checkLink(label: string, field: string, value: unknown, target: EntityKind): void {
    if (typeof value !== 'string' || kindOfEntityNumber(value) !== target) {
      add(label, `has a ${field} that is not the number of ${target === 'intent' || target === 'issue' || target === 'idea' ? 'an' : 'a'} ${target}: ${show(value)}`);
    } else if (normalise(value) === label) {
      add(label, `names itself in ${field}`);
    } else if (!known.has(normalise(value))) {
      add(label, `links to ${value} (${field}), which does not exist`);
    }
  }

  function checkRecord(record: SourceRecord): void {
    const { kind, number } = record;
    const spec = FIELDS[kind];
    const fm = record.frontmatter as unknown as LocalRecord;
    const code = number.slice(3);

    if (kindOfEntityNumber(number) !== kind) add(number, `is in a folder for ${kind}s`);
    if (!/^[a-z0-9]{6}$/.test(code)) add(number, 'has a number that is not six letters and digits');
    if (numbers.has(number)) add(number, 'is the number of two files');
    numbers.add(number);
    if (!code.startsWith('0')) {
      const other = randomCodes.get(code);
      if (other && other !== number) add(number, `has the same code as ${other}`);
      else randomCodes.set(code, number);
    }

    for (const field of spec.required) if (absent(fm[field]) || String(fm[field]).trim() === '') add(number, `has no ${field}`);
    for (const field of [...spec.required, ...spec.text]) checkText(fm, field, number);
    for (const [field, allowed] of Object.entries(spec.enums)) {
      if (!allowed.includes(fm[field] as string)) add(number, `has an unknown ${field}: ${show(fm[field])}`);
    }
    for (const [field, allowed] of Object.entries(spec.optionalEnums ?? {})) {
      if (!absent(fm[field]) && !allowed.includes(fm[field] as string)) add(number, `has an unknown ${field}: ${show(fm[field])}`);
    }
    for (const field of spec.integers) {
      const value = fm[field];
      if (!absent(value) && (!Number.isInteger(value) || Math.abs(value as number) > 2_147_483_647)) {
        add(number, `has a ${field} that is not a whole number: ${show(value)}`);
      }
    }
    checkDates(fm, number);

    for (const [field, target] of Object.entries(spec.links)) {
      if (!absent(fm[field])) checkLink(number, field, fm[field], target);
    }
    for (const [field, target] of Object.entries(spec.lists ?? {})) {
      const value = fm[field];
      if (absent(value)) continue;
      if (!Array.isArray(value)) {
        add(number, `has ${field} that is not a list`);
        continue;
      }
      for (const item of value as unknown[]) {
        if (target !== 'area') checkLink(number, field, item, target);
        else checkArea(number, item);
      }
    }
    if (spec.area && !absent(fm['area'])) checkArea(number, fm['area']);
    else if (spec.area === 'required') add(number, 'has no area');

    const content = record.content as Record<string, string | null>;
    if (spec.content && !content['content']?.trim()) add(number, 'has no content');
    if (!absent(fm['metadata']) && !isMapping(fm['metadata'])) add(number, 'has metadata that is not a mapping');
    if (!absent(fm['intent']) && !absent(fm['mission']) && kind !== 'intent') {
      add(number, 'is linked to an intent and to a mission; only one of the two is possible');
    }
    if (kind === 'issue' && !absent(fm['delivery_status']) && fm['status'] !== 'resolved') {
      add(number, 'has a delivery_status without being resolved');
    }
    if (kind === 'mission') {
      for (const field of ['start_date', 'end_date']) {
        if (!absent(fm[field]) && !isDay(fm[field])) add(number, `has an unreadable ${field}: ${show(fm[field])}`);
      }
      if (isDay(fm['start_date']) && isDay(fm['end_date']) && String(fm['end_date']) < String(fm['start_date'])) {
        add(number, 'ends before it starts');
      }
    }
    if (holdsUnstorableText([fm, content])) add(number, 'holds a character Postgres cannot store');

    record.log.forEach((entry, index) => {
      const label = `has a work-log entry (number ${index + 1})`;
      if (!LOG_TYPES.includes(entry.type)) add(number, `${label} of an unknown type: ${show(entry.type)}`);
      if (!entry.content.trim()) add(number, `${label} without text`);
      if (!instantOf(entry.created_at)) add(number, `${label} with an unreadable date: ${show(entry.created_at)} (a line in a text that starts with "### " and a date counts as a new entry)`);
      if (holdsUnstorableText([entry.content, entry.metadata])) add(number, `${label} with a character Postgres cannot store`);
    });
  }

  function checkArea(number: string, value: unknown): void {
    if (typeof value !== 'string' || !areas.has(value)) add(number, `is in the area ${show(value)}, which does not exist`);
  }

  function checkDocument({ file, frontmatter: fm, body }: SourceDocument): void {
    const label = `${DOCS_DIR}/${file}`;
    const slug = (fm as LocalRecord)['slug'];
    if (typeof slug !== 'string' || !SLUG.test(slug)) {
      add(label, `has a slug other than lower-case letters, digits and single dashes: ${show(slug)}`);
    } else if (slugs.has(slug)) {
      add(label, `has the same slug as ${slugs.get(slug)}: ${slug}`);
    } else {
      slugs.set(slug, label);
    }
    if (absent(fm.title)) add(label, 'has no title');
    for (const field of ['title', 'context', 'source_path']) checkText(fm, field, label);
    if (!(DOCUMENT_TYPES as readonly string[]).includes(fm.type)) add(label, `has an unknown type: ${show(fm.type)}`);
    if (!(DOCUMENT_STATUSES as readonly string[]).includes(fm.status)) add(label, `has an unknown status: ${show(fm.status)}`);
    if (!Number.isInteger(fm.version) || fm.version < 1 || fm.version > 2_147_483_647) {
      add(label, `has a version that is not a positive whole number: ${show(fm.version)}`);
    }
    checkDates(fm, label);
    if (holdsUnstorableText([fm, body])) add(label, 'holds a character Postgres cannot store');
  }
}
