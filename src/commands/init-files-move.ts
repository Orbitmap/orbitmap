/**
 * The move of a files workspace into Postgres, as `init --postgres` offers it: what the folder
 * holds, whether it may move, the question, and the words for each outcome. The database work is
 * in `adapters/postgres/files-import.ts`.
 */
import { OrbitMapAPIError, VALIDATION_ERROR, VALIDATION_STATUS } from '../errors.js';
import type { PgConnection } from '../adapters/postgres/connection.js';
import { pinnedRead } from '../adapters/postgres/connection.js';
import {
  FILES_IMPORT_FORBIDDEN,
  importFilesWorkspace,
  wasImported,
  workspaceOwner,
} from '../adapters/postgres/files-import.js';
import {
  readFilesWorkspace,
  changedFiles,
  validateFilesWorkspace,
  whileUnchanged,
  type CountKey,
  type FilesWorkspaceSource,
  type ImportCounts,
} from '../adapters/postgres/files-import-source.js';
import type { AreaFile } from '../adapters/local/types.js';
import type { ExistingFilesWorkspace } from '../files-workspace.js';

export interface FilesMove {
  /** Present when the work is going to be moved: read and free of defects. */
  source?: FilesWorkspaceSource;
  /** The work of this workspace is in the database since an earlier run, here or in another clone. */
  alreadyMoved?: boolean;
  /** What to tell when nothing is moved although the folder holds work. */
  note?: string;
  /** The areas of the files, by slug: an area `init` creates for this directory keeps its name. */
  areas?: ReadonlyMap<string, AreaFile>;
}

const LATER = 'Nothing was moved. To move this work later, run `orbitmap init --postgres` here again.';

const WORDS: ReadonlyArray<readonly [CountKey, string, string]> = [
  ['task', 'task', 'tasks'],
  ['intent', 'intent', 'intents'],
  ['mission', 'mission', 'missions'],
  ['issue', 'issue', 'issues'],
  ['idea', 'idea', 'ideas'],
  ['vibe', 'vibe', 'vibes'],
  ['document', 'document', 'documents'],
  ['log', 'log entry', 'log entries'],
];

/** `12 tasks, 1 mission`: only what there is. */
export function describeCounts(counts: ImportCounts, options: { logs?: boolean } = {}): string {
  return WORDS.filter(([key]) => counts[key] > 0 && (key !== 'log' || options.logs))
    .map(([key, one, many]) => `${counts[key]} ${counts[key] === 1 ? one : many}`)
    .join(', ');
}

/**
 * Decide about the files of this folder. Reads and asks, writes nothing. `database` is what the
 * connection found: `undefined` when the workspace is about to be created by this login.
 */
export async function planFilesMove(params: {
  files: ExistingFilesWorkspace;
  /** The folder `init` runs in. */
  cwd: string;
  conn: PgConnection;
  database: { canImport: boolean } | undefined;
  /** `--import-files`: the answer is yes. */
  requested: boolean;
  interactive: boolean;
  ask: (question: string) => Promise<string>;
}): Promise<FilesMove> {
  const { files, conn, database, requested } = params;
  const name = files.name ?? files.dir;

  if (database && files.workspaceId && (await pinnedRead(conn, () => wasImported(conn, files.workspaceId!)))) {
    return {
      alreadyMoved: true,
      ...(requested ? { note: `The files workspace "${name}" was moved to this database before; nothing was moved again.` } : {}),
    };
  }

  let source: FilesWorkspaceSource | undefined;
  let unreadable: unknown;
  try {
    source = await readFilesWorkspace(files.dir);
  } catch (err) {
    unreadable = err; // matters only if the answer is yes
  }
  const areas = new Map(source?.areas.map(({ slug, area }) => [slug, area]));
  const held = source ? describeCounts(source.counts) : '';
  if (source && !held && source.unreadable.length === 0) {
    return { areas, ...(requested ? { note: `The files workspace "${name}" holds no work to move.` } : {}) };
  }

  if (database && !database.canImport) {
    const owner = await pinnedRead(conn, () => workspaceOwner(conn));
    const message =
      `This folder holds work that is not in Postgres yet. Only the workspace owner (login ${owner}) can move it, ` +
      'by running `orbitmap init --postgres` in this project.';
    // A script that asked for the move must not take a setup without it for success.
    if (requested) throw new OrbitMapAPIError(`${message} Nothing was written.`, FILES_IMPORT_FORBIDDEN, 403, { owner });
    return { note: message, areas };
  }

  // Everything would move, but only this folder would leave the files; the rest would go on writing to them.
  if (files.root !== params.cwd) {
    const message = `This folder is part of the files workspace "${name}". Its work is moved from the project folder: run \`orbitmap init --postgres\` in ${files.root}.`;
    if (requested) throw new OrbitMapAPIError(`${message} Nothing was written.`, VALIDATION_ERROR, VALIDATION_STATUS);
    return { note: message, areas };
  }

  if (!requested) {
    if (!params.interactive) return { note: LATER, areas };
    console.log('');
    console.log(`  This folder holds the files workspace "${name}"${held ? `: ${held}` : ''}.`);
    if (!(await askToMove(params.ask))) return { note: LATER, areas };
  }

  if (!source) throw unreadable;
  const problems = validateFilesWorkspace(source);
  if (problems.length > 0) {
    throw new OrbitMapAPIError(
      `The files workspace "${name}" cannot be moved as it is. Nothing was written. Correct this in the files ` +
        `(${files.dir}) and run init again:\n${problems.map((p) => `  ${p.number}: ${p.problem}`).join('\n')}`,
      VALIDATION_ERROR,
      VALIDATION_STATUS,
      { problems },
    );
  }
  return { source, areas };
}

/** No default: the move makes the work visible to everyone in the database. */
async function askToMove(ask: (question: string) => Promise<string>): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (
      await ask('  Move this work to Postgres? Everyone in that workspace will see it; your files stay as they are. [y/n]')
    )
      .trim()
      .toLowerCase();
    if (answer === 'y' || answer === 'yes') return true;
    if (answer === 'n' || answer === 'no') return false;
    console.log('  Please answer y or n.');
  }
  throw new Error('No answer to the question whether to move the local files. Nothing was written.');
}

/**
 * Files that changed although the move has read them already: a command that waited for the move, or
 * started before this folder was switched, still wrote to the files. Told, not repaired.
 */
export async function lateChanges(source: FilesWorkspaceSource, dir: string): Promise<string[]> {
  const late = await changedFiles(dir, source);
  if (late.length === 0) return [];
  return [
    `Warning: these files in ${dir} changed while the work was being moved, and the changes are NOT in Postgres:\n` +
      `${late.map((file) => `  ${file}`).join('\n')}\nEnter them again with the orbitmap command in this folder.`,
  ];
}

/** Move the work and return the lines that say so. */
export async function moveFiles(
  conn: PgConnection,
  source: FilesWorkspaceSource,
  dir: string,
  agentLabel: string | undefined,
): Promise<string[]> {
  const { counts, deactivatedMissions } = await whileUnchanged(dir, source, () =>
    importFilesWorkspace(conn, source, agentLabel ? { agentLabel } : {}),
  );
  return [
    `Moved to Postgres: ${describeCounts(counts, { logs: true })}. Your files are unchanged in ${dir}.`,
    ...deactivatedMissions.map(
      (number) => `${number} was active in the files and arrived as \`new\`: a workspace has one active mission.`,
    ),
  ];
}
