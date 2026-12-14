/**
 * `orbitmap init` — the "Your own Postgres (team)" path (ADR 0005 decisions 1, 4, 6).
 *
 * One connection, three outcomes by what the database holds:
 *  - empty            → create the workspace: `migrate` (owner), register the connecting login as
 *                       the first person, name the workspace, create the first area;
 *  - current          → join: the login must already be a registered, active person (a teammate
 *                       runs `orbitmap team add`); nothing is migrated;
 *  - anything else    → the `checkSchema` refusal (outdated, too new, no access, old server).
 * A folder that holds a files workspace is offered the move of its work (`init-files-move.ts`),
 * before anything is written; the folder switches to Postgres only after the move succeeded.
 * Only after the database side succeeded are project files written: `.orbitmap/config.json`
 * (mode, database key, area — no secret), the URL into `credentials.json`, `.gitignore`, skills.
 * The URL and passwords are never printed.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { OrbitMapAPIError } from '../errors.js';
import { VALIDATION_ERROR, VALIDATION_STATUS } from '../errors.js';
import { ensureGitignore, gitignoreShadowsProjectConfig } from '../doc-cache.js';
import { loadConfig, resolveAgentSetting, saveProjectConfig } from '../config.js';
import { saveDatabaseCredentials } from '../credentials.js';
import { fileSafeSlug, slugify } from '../adapters/local/store.js';
import { connectPg, describeDatabase, pinnedRead } from '../adapters/postgres/connection.js';
import {
  POSTGRES_NOT_INITIALISED,
  POSTGRES_ROLE_BOOTSTRAP_REQUIRED,
  checkSchema,
  migrate,
} from '../adapters/postgres/migrations.js';
import {
  POSTGRES_NOT_REGISTERED,
  countPeople,
  registerFirstPerson,
  validateEmail,
  validateName,
  whoAmI,
} from '../adapters/postgres/team.js';
import { DATABASE_CREDENTIALS_MISSING, agentLabel, parseDatabaseUrl, resolveDatabase, sameDatabase } from '../postgres-config.js';
import { parseDatabaseKey, readProjectConfigFile, resolveProjectConfigField } from '../project-config.js';
import { existingFilesWorkspace } from '../files-workspace.js';
import { lateChanges, moveFiles, planFilesMove, type FilesMove } from './init-files-move.js';
import { CONFIG_FILENAME, credentialsReadFilePath } from '../paths.js';
import {
  INIT_REFUSED_POSTGRES,
  LINK_FILE,
  ORBITMAP_DIR,
  findLinkFile,
  folderMode,
} from '../workspace-resolve.js';

export interface PostgresInitOptions {
  /** `--postgres [url]`: `true` = chosen without a URL, a string = the URL. */
  postgres?: boolean | string;
  /** `--database-url <url>` (alias of `--postgres <url>`). */
  databaseUrl?: string;
  /** `--member-role <name>`: the role a DBA bootstrapped for a new workspace. */
  memberRole?: string;
  workspaceName?: string;
  workspaceSlug?: string;
  /** Your name / e-mail, for the first person of a NEW workspace. */
  name?: string;
  email?: string;
  /** New workspace: name of the first area; join: the area this directory is. */
  area?: string;
  /** `--import-files`: move the work of this folder's files workspace, without the question. */
  importFiles?: boolean;
}

export interface PostgresInitDeps {
  /** A person is at a terminal: missing answers are asked instead of refused. */
  interactive: boolean;
  ask: (question: string, defaultValue?: string) => Promise<string>;
  askSecret: (question: string) => Promise<string>;
  installSkills: () => Promise<void>;
}

/** True when the flags choose the Postgres path (the interactive question is the other way in). */
export function choseServerByFlag(options: PostgresInitOptions): boolean {
  return options.postgres !== undefined && options.postgres !== false
    ? true
    : Boolean(options.databaseUrl || options.memberRole || options.importFiles);
}

/** The URL named by the flags, then `ORBITMAP_DATABASE_URL`; `undefined` when neither is set. */
export function explicitDatabaseUrl(
  options: PostgresInitOptions,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const flag = options.databaseUrl ?? (typeof options.postgres === 'string' ? options.postgres : undefined);
  const value = (flag ?? env['ORBITMAP_DATABASE_URL'] ?? '').trim();
  return value || undefined;
}

export interface CreateInputs {
  workspaceName: string;
  workspaceSlug: string;
  personName: string;
  personEmail: string;
  areaName: string;
  areaSlug: string;
}

function validation(message: string): OrbitMapAPIError {
  return new OrbitMapAPIError(message, VALIDATION_ERROR, VALIDATION_STATUS);
}

/**
 * Validate the answers for a NEW workspace. Name and e-mail of the first person have no default
 * (nothing safe to guess), so a run that cannot ask must pass them as flags.
 */
export function validateCreateInputs(
  raw: { workspaceName?: string; workspaceSlug?: string; name?: string; email?: string; area?: string },
  dirName: string,
): CreateInputs {
  const missing = [!raw.name?.trim() ? '--name' : '', !raw.email?.trim() ? '--email' : ''].filter(Boolean);
  if (missing.length > 0) {
    throw validation(
      `Creating a new Postgres workspace needs ${missing.join(' and ')} (the first person of the workspace) ` +
        'when no one can be asked.',
    );
  }
  const workspaceName = raw.workspaceName?.trim() || dirName;
  const workspaceSlug = raw.workspaceSlug?.trim() || slugify(workspaceName);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(workspaceSlug)) {
    throw validation(`"${workspaceSlug}" is not a valid workspace slug (lower-case letters, digits and single dashes).`);
  }
  const areaName = raw.area?.trim() || dirName;
  return {
    workspaceName,
    workspaceSlug,
    personName: validateName(raw.name!),
    personEmail: validateEmail(raw.email!),
    areaName,
    areaSlug: fileSafeSlug(slugify(areaName), 'area'),
  };
}

function refusal(message: string, details: Record<string, unknown> = {}): OrbitMapAPIError {
  return new OrbitMapAPIError(message, INIT_REFUSED_POSTGRES, 400, { mode: 'postgres', ...details });
}

/** `host[:port]/dbname` of a URL — the non-secret key that names its credentials entry. */
export function databaseKeyOf(url: string): string {
  const parts = parseDatabaseUrl(url, 'The connection URL');
  return parseDatabaseKey(`${parts.host}/${parts.name}`);
}

function printNotices(notices: readonly string[]): void {
  for (const notice of notices) {
    console.log('');
    console.log(`Notice: ${notice.split('\n').join('\n  ')}`);
  }
}

export async function postgresInit(options: PostgresInitOptions, deps: PostgresInitDeps): Promise<void> {
  const cwd = process.cwd();
  const dirName = basename(cwd) || 'orbitmap';

  // A folder that is already a Postgres project: only the SAME database may be set up again.
  // Only the folder itself says so: ORBITMAP_MODE=postgres on a fresh folder is a first init.
  const declared = folderMode(cwd);
  const refresh = declared === 'postgres';
  const configured = resolveProjectConfigField('database', cwd);
  const configuredKey = configured ? parseDatabaseKey(configured.value) : undefined;
  if (refresh && !configuredKey) {
    throw refusal(
      'This folder is set to mode "postgres" but names no database. Set "database" (host[:port]/dbname) in ' +
        '.orbitmap/config.json, or remove the mode setting, then run `orbitmap init --postgres` again. Nothing was written.',
    );
  }

  const files = existingFilesWorkspace(cwd);
  if (options.importFiles && !files) {
    throw validation('--import-files: this folder holds no files workspace to move. Nothing was written.');
  }

  // 1. The connection URL: flags, the environment, the stored entry of this very project, a question.
  let url = explicitDatabaseUrl(options);
  const explicit = url !== undefined;
  if ((options.databaseUrl ?? (typeof options.postgres === 'string' ? options.postgres : '')).trim()) {
    // Never the URL itself: it holds the password.
    console.error(
      'Warning: the connection URL was passed on the command line, where it shows in the process list and the ' +
        'shell history. Prefer setting ORBITMAP_DATABASE_URL.',
    );
  }
  if (!url && refresh) {
    try {
      url = (await resolveDatabase({ cwd })).url;
    } catch (err) {
      // A teammate's fresh clone: the project names its database, this machine has no connection yet.
      const unknownHere = err instanceof OrbitMapAPIError && err.code === DATABASE_CREDENTIALS_MISSING;
      if (!unknownHere || !deps.interactive) throw err;
      console.log(`  This project uses the database ${configuredKey}; no connection to it is stored on this machine yet.`);
    }
  }
  if (!url && deps.interactive) {
    url = (await deps.askSecret('  Connection URL (postgres://user:password@host:5432/database)')).trim() || undefined;
  }
  if (!url) {
    throw validation(
      'No database to connect to: pass --postgres <url> (or --database-url), or set ORBITMAP_DATABASE_URL ' +
        '(preferred: a URL on the command line shows in the process list and the shell history).',
    );
  }
  const requested = databaseKeyOf(url);
  if (refresh && !sameDatabase(configuredKey!, requested)) {
    throw refusal(
      `This folder is set up on the database ${configuredKey}; the connection you gave points at ${requested}. ` +
        'init never switches a folder to another database in silence. Nothing was written.',
      { database: configuredKey, requested },
    );
  }
  // The project's own spelling names the stored entry.
  const key = refresh ? configuredKey! : requested;
  // The areas a set-up folder already maps: a new workspace for it needs them to exist.
  // (In a subfolder the map is in the config up the tree that names the database.)
  const mappedAreas = refresh ? mappedAreaSlugs([configured!.file, projectConfigPath(cwd)]) : [];

  // 2. Connect and look at what the database holds.
  const label = agentLabel(resolveAgentSetting(cwd, await loadConfig()));
  const conn = await connectPg(url);
  let areaSlug: string | undefined;
  try {
    let notices: string[] = [];
    let created: { workspaceName: string; person: string } | undefined;
    let creating = false;
    let setupOnly = false; // a workspace that was migrated but never got its first person
    let canImport = true; // the login owns the schema (a workspace it is about to create included)

    try {
      const checked = await checkSchema(conn);
      notices = checked.notices;
      canImport = checked.canMigrate;
    } catch (err) {
      if (err instanceof OrbitMapAPIError && err.code === POSTGRES_NOT_INITIALISED && err.details?.['can_migrate'] !== false) {
        creating = true;
      } else {
        throw err;
      }
    }

    if (!creating) {
      const { me, people } = await pinnedRead(conn, async () => ({
        me: await whoAmI(conn),
        people: await countPeople(conn),
      }));
      if (!me || !me.active) {
        if (!me && people === 0) {
          setupOnly = true;
          creating = true;
        } else {
          throw new OrbitMapAPIError(
            me
              ? `${me.name} is deactivated in this OrbitMap workspace. Ask a workspace admin to restore access.`
              : 'This database login is not a registered person of the workspace. Ask a teammate to run ' +
                '`orbitmap team add <your-login> --name <name> --email <email>`, then run init again.',
            POSTGRES_NOT_REGISTERED,
            403,
          );
        }
      }
    }

    // 3. The work in local files: decided before anything is written.
    const move: FilesMove = files
      ? await planFilesMove({
          files,
          cwd,
          conn,
          database: creating && !setupOnly ? undefined : { canImport },
          requested: options.importFiles === true,
          interactive: deps.interactive,
          ask: deps.ask,
        })
      : {};
    // Moved now or later, the work lands in the area the files use, so this directory stays on it.
    const filesArea = refresh ? undefined : files?.area;
    const defaultArea = filesArea ?? dirName;
    const inDatabase = move.source !== undefined || move.alreadyMoved === true;
    const keptArea = options.area ?? (inDatabase ? filesArea : undefined);

    // 4a. New workspace.
    let inputs: CreateInputs | undefined;
    if (creating) {
      const ask = async (question: string, current: string | undefined, fallback?: string): Promise<string | undefined> =>
        current || !deps.interactive ? current : await deps.ask(question, fallback);
      const nameDefault = move.source?.name || dirName;
      const raw = {
        workspaceName: await ask('  Workspace name', options.workspaceName, nameDefault),
        workspaceSlug: options.workspaceSlug,
        name: await ask('  Your name', options.name),
        email: await ask('  Your e-mail', options.email),
        area: mappedAreas[0] ?? (await ask('  First area (usually = this repository)', keptArea, defaultArea)),
      };
      if (deps.interactive && !raw.workspaceSlug) {
        raw.workspaceSlug = await deps.ask('  Workspace slug', slugify(raw.workspaceName || nameDefault));
      }
      inputs = validateCreateInputs(
        { ...raw, workspaceName: raw.workspaceName || nameDefault, area: raw.area || defaultArea },
        dirName,
      );

      if (!setupOnly) {
        try {
          const result = await migrate(conn, options.memberRole ? { memberRole: options.memberRole } : {});
          notices = result.notices;
        } catch (err) {
          if (err instanceof OrbitMapAPIError && err.code === POSTGRES_ROLE_BOOTSTRAP_REQUIRED) {
            const role = String(err.details?.['member_role']);
            const sql = String(err.details?.['sql']);
            throw new OrbitMapAPIError(
              `This login cannot create roles, and the workspace needs its member role ${role}. A database ` +
                `administrator (superuser or CREATEROLE) must run this once:\n${sql}\n` +
                `Then run \`orbitmap init --postgres --member-role ${role}\` again (same connection). Nothing was written.`,
              POSTGRES_ROLE_BOOTSTRAP_REQUIRED,
              403,
              { member_role: role, sql },
            );
          }
          throw err;
        }
      }
      await registerFirstPerson(conn, {
        name: inputs.personName,
        email: inputs.personEmail,
        workspaceName: inputs.workspaceName,
        workspaceSlug: inputs.workspaceSlug,
      }, label);
      created = { workspaceName: inputs.workspaceName, person: inputs.personName };
    }

    // 4b. The files, so that the area below is there already.
    let moved: string[] = [];
    if (move.source) {
      try {
        moved = await moveFiles(conn, move.source, files!.dir, label);
      } catch (err) {
        if (created) {
          console.error(
            `Workspace "${created.workspaceName}" was created, but the local files were not moved, and this folder is ` +
              'set up as before. Run `orbitmap init --postgres` here again to go on.',
          );
        }
        throw err;
      }
    }

    // 4c. The area this directory is (not when only refreshing a set-up folder).
    const store = await openStore(url, label);
    {
      const adapter = await adapterOver(store);
      // Also proves that the login can open the workspace.
      const existing = new Set(((await adapter.getAreas()) as { data: Array<{ slug: string }> }).data.map((a) => a.slug));
      const ensureArea = async (name: string, slug: string): Promise<void> => {
        if (existing.has(slug)) return;
        const inFiles = move.areas?.get(slug);
        await adapter.createArea({
          name: inFiles?.name || name,
          slug,
          ...(inFiles?.description ? { description: inFiles.description } : {}),
          ...(inFiles?.git_url ? { git_url: inFiles.git_url } : {}),
        });
      };
      if (!refresh) {
        const areaName =
          inputs?.areaName ??
          (deps.interactive && !keptArea ? await deps.ask('  Area for this directory', defaultArea) : keptArea?.trim() || defaultArea);
        areaSlug = inputs?.areaSlug ?? fileSafeSlug(slugify(areaName), 'area');
        await ensureArea(areaName, areaSlug);
      } else {
        for (const slug of creating ? mappedAreas : []) await ensureArea(slug, slug);
        if (inputs && mappedAreas.length === 0) await ensureArea(inputs.areaName, inputs.areaSlug);
      }
    }

    // 5. Project files — only now. The URL goes to credentials.json; the config holds the key only.
    await saveDatabaseCredentials(key, { url });
    console.log('');
    if (created) {
      console.log(`Workspace "${created.workspaceName}" created on ${describeDatabase(url)}; you are registered as ${created.person}.`);
    } else {
      console.log(`Connected to the workspace on ${describeDatabase(url)}.`);
    }
    console.log(`Stored the connection in ${credentialsReadFilePath()} (never committed).`);
    if (!refresh) {
      const existingAreas = readProjectConfigFile(projectConfigPath(cwd))?.areas ?? {};
      // The map stays when its areas are in this database: the same one as before, or moved there.
      const keepMap = configuredKey === key || inDatabase;
      const file = await saveProjectConfig(
        { mode: 'postgres', database: key, areas: { ...(keepMap ? existingAreas : {}), '.': areaSlug! } },
        cwd,
        // `area` outranks the directory map just written, so a leftover one would keep naming the old area.
        { drop: ['workspace', 'workspace_id', 'areas', 'area'] },
      );
      dropLinkedArea(cwd);
      console.log(`Wrote ${file.startsWith(cwd) ? file.slice(cwd.length + 1) : file} (mode: postgres, database: ${key}, area: ${areaSlug}).`);
      const ignored = ensureGitignore(undefined, cwd);
      if (ignored.length > 0) console.log(`Added ${ignored.join(' and ')} to .gitignore.`);
      if (gitignoreShadowsProjectConfig(cwd)) {
        console.log('Warning: .gitignore ignores the whole .orbitmap/ directory, which also hides config.json.');
      }
    } else if (explicit) {
      console.log('The project config is unchanged (same database).');
    }
    if (move.source) moved.push(...(await lateChanges(move.source, files!.dir))); // only now is this folder switched
    for (const line of [...moved, ...(move.note ? [move.note] : [])]) console.log(line);
    if (move.alreadyMoved && !refresh && !move.note) console.log('The work in the local files was moved to this database before.');
    printNotices(notices);

    await deps.installSkills();

    console.log('');
    console.log('Done. OrbitMap is running in Postgres (team) mode.');
    if (areaSlug) console.log(`  Active area       ${areaSlug}`);
    console.log('  Check the setup   orbitmap doctor');
    console.log('  Add a teammate    orbitmap team add <login> --name <name> --email <email>');
    console.log('  Start working     orbitmap start');
  } finally {
    await conn.end().catch(() => undefined);
  }
}

/** Take a leftover `area` out of this folder's own `link.json`; it outranks the project config. */
function dropLinkedArea(cwd: string): void {
  const file = join(cwd, ORBITMAP_DIR, LINK_FILE);
  const found = findLinkFile(cwd);
  if (!found?.link.area || found.file !== file) return;
  const { area: _stale, ...rest } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  if (Object.keys(rest).length === 0) rmSync(file);
  else writeFileSync(file, `${JSON.stringify(rest, null, 2)}\n`);
}

/** Every area slug the given config files map or pin. */
function mappedAreaSlugs(files: readonly string[]): string[] {
  const slugs = files.flatMap((file) => {
    const config = readProjectConfigFile(file);
    return [...Object.values(config?.areas ?? {}), ...(config?.area ? [config.area] : [])];
  });
  return [...new Set(slugs)];
}

function projectConfigPath(cwd: string): string {
  return join(cwd, ORBITMAP_DIR, CONFIG_FILENAME);
}

async function openStore(url: string, client?: string) {
  const { PgStore } = await import('../adapters/postgres/pg-store.js');
  return new PgStore({ url, ...(client ? { client } : {}) });
}

async function adapterOver(store: Awaited<ReturnType<typeof openStore>>) {
  const { LocalAdapter } = await import('../adapters/local/adapter.js');
  return new LocalAdapter({ workspacePath: '', store });
}
