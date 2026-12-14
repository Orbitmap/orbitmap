import { randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, unlink, chmod, rename, open, stat } from 'node:fs/promises';
import {
  CREDENTIALS_FILENAME,
  resolveOrbitMapHome,
  resolveReadPath,
  resolveWritePath,
} from './paths.js';
import { OrbitMapAPIError } from './errors.js';
import { parseDatabaseKey } from './project-config.js';

// `~/.orbitmap/credentials.json` (or the XDG/`ORBITMAP_CONFIG_HOME`-relocated equivalent,
// see `paths.ts`) is never committed and never leaves the machine. It holds two independent
// top-level sections:
//
//     {
//       "agents": {                                     // one API key per agent identity
//         "my-agent": { "api_key": "orbitmap_..." }
//       },
//       "databases": {                                  // Postgres mode (ADR 0005)
//         "db.example.com:5432/team": { "url": "postgres://user:…@db.example.com:5432/team" }
//       }
//     }
//
// `agents` is keyed by an agent-name slug that a project's `.orbitmap/config.json` points at
// via its `agent` field (ADR 0002). `databases` is keyed by the NON-SECRET `database`
// identifier of the project config (`host[:port]/dbname`); its value holds the full connection
// URL (password and `sslmode=` included), the only place it may live besides
// `ORBITMAP_DATABASE_URL`.
//
// Every write rewrites only the section it changes and carries every other top-level key over
// unchanged, so keys this CLI does not know (for example an `access_token`/`refresh_token`
// session written by an older CLI) are ignored on read and preserved on write.

/** One named agent's stored credential — currently just its API key. */
export interface AgentProfileCredentials {
  api_key: string;
}

/** One team database's stored connection (Postgres mode). */
export interface DatabaseCredentials {
  /** `postgres://user:password@host:port/db[?sslmode=…]` — a secret; never print or log it. */
  url: string;
}

/**
 * The on-disk shape of `credentials.json` — see the module comment above. Unknown top-level
 * keys are carried through every write untouched.
 */
interface CredentialsFile {
  agents?: Record<string, AgentProfileCredentials>;
  databases?: Record<string, DatabaseCredentials>;
  [key: string]: unknown;
}

/**
 * Resolved lazily on every call rather than captured in a module-level constant: an env var
 * (`ORBITMAP_CONFIG_HOME`/`XDG_CONFIG_HOME`) set after this module was imported must still
 * take effect, and `config.ts` must not end up holding a second, diverging copy. The lookup
 * itself is memoised in `paths.ts`.
 */
function credentialsReadPath(): string {
  return resolveReadPath(resolveOrbitMapHome(), CREDENTIALS_FILENAME);
}

function credentialsWritePath(): string {
  return resolveWritePath(resolveOrbitMapHome(), CREDENTIALS_FILENAME);
}

export const CREDENTIALS_FILE_CORRUPT = 'CREDENTIALS_FILE_CORRUPT';

/**
 * The stored credentials. A missing (or empty) file is `{}`; a file that cannot be read or
 * parsed is a HARD error — returning `{}` there would let the next save overwrite every
 * key and database URL in it. The file is never touched on this path; the message says
 * where it is so the user can repair or remove it.
 */
async function loadCredentialsFile(): Promise<CredentialsFile> {
  const path = credentialsReadPath();
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
    throw corruptCredentials(path, 'it could not be read');
  }
  if (raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw corruptCredentials(path, 'it is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw corruptCredentials(path, 'it is not a JSON object');
  }
  return parsed as CredentialsFile;
}

function corruptCredentials(path: string, why: string): OrbitMapAPIError {
  return new OrbitMapAPIError(
    `The credentials file ${path} cannot be used: ${why}. It was left untouched so nothing in it is lost. ` +
      'Repair it (it holds your agent keys and database URLs) or move it away and run `orbitmap init` again.',
    CREDENTIALS_FILE_CORRUPT,
    400,
    { file: path },
  );
}

/**
 * Owner-only, for the directory and the file.
 *
 * `credentials.json` is a long-lived API key at rest. Written with no mode at all, it would
 * land at whatever the umask allows — 644 on a default macOS or Linux setup, readable by
 * every account on the machine. Modest on a personal laptop, not on a shared
 * build box, a CI runner, a multi-user container, or in any backup that preserves modes.
 */
const SECRET_FILE_MODE = 0o600;
const SECRET_DIR_MODE = 0o700;

/** Write a temp file (0600) next to the target and rename it over: readers never see a torn file. */
async function saveCredentialsFile(file: CredentialsFile): Promise<void> {
  const dir = resolveOrbitMapHome().dir;
  await mkdir(dir, { recursive: true, mode: SECRET_DIR_MODE });

  const path = credentialsWritePath();
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(file, null, 2) + '\n', { encoding: 'utf-8', mode: SECRET_FILE_MODE });
    // `mode` applies to a file being CREATED only; chmod anyway so the temp file is owner-only
    // whatever the umask or an odd filesystem did.
    await tightenSecret(temp);
    await rename(temp, path);
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    throw err;
  }
}

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 15_000;

/**
 * Run a read-modify-write of `credentials.json` under a short lock file next to it, so that two
 * CLI processes (an agent profile saved while a database connection is saved) cannot each read the old
 * content and lose the other's change. A lock older than {@link LOCK_STALE_MS} belongs to a
 * crashed process and is taken over; waiting longer than {@link LOCK_TIMEOUT_MS} is an error.
 */
async function withCredentialsLock<T>(work: () => Promise<T>): Promise<T> {
  const dir = resolveOrbitMapHome().dir;
  await mkdir(dir, { recursive: true, mode: SECRET_DIR_MODE });
  const lock = `${credentialsWritePath()}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  for (;;) {
    try {
      const handle = await open(lock, 'wx', SECRET_FILE_MODE);
      await handle.writeFile(String(process.pid));
      await handle.close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      try {
        const age = Date.now() - (await stat(lock)).mtimeMs;
        if (age > LOCK_STALE_MS) {
          await unlink(lock).catch(() => undefined);
          continue;
        }
      } catch {
        continue; // released between the open and the stat — retry at once
      }
      if (Date.now() > deadline) {
        throw new OrbitMapAPIError(
          `Another OrbitMap process is updating ${credentialsWritePath()} (lock file ${lock}). ` +
            'If none is running, delete the lock file and try again.',
          'CREDENTIALS_LOCKED',
          409,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 15 + Math.random() * 25));
    }
  }

  try {
    return await work();
  } finally {
    await unlink(lock).catch(() => undefined);
  }
}

/** Load, change and save the credentials file as one locked step. */
async function updateCredentials(change: (file: CredentialsFile) => CredentialsFile | Promise<CredentialsFile>): Promise<void> {
  await withCredentialsLock(async () => {
    await saveCredentialsFile(await change(await loadCredentialsFile()));
  });
}

/**
 * Narrow `path` to owner-only, where that means anything.
 *
 * Windows has no POSIX modes and `chmod` there is a near no-op on a file (it can only
 * toggle the read-only bit), so this skips it rather than pretending. The permissions
 * problem it solves is a Unix one; NTFS ACLs would be a different change.
 */
async function tightenSecret(path: string): Promise<void> {
  if (process.platform === 'win32') return;

  try {
    await chmod(path, SECRET_FILE_MODE);
  } catch {
    // A file we cannot chmod — an exotic filesystem, a read-only mount — must not fail the
    // write that already succeeded. The key is saved; its mode is the lesser guarantee.
  }
}

/** Look up one agent's stored API key by profile name (the `agent` field in a config file). */
export async function loadAgentProfile(name: string): Promise<AgentProfileCredentials | undefined> {
  const file = await loadCredentialsFile();
  return file.agents?.[name];
}

/**
 * The names of every stored agent profile (`credentials.json` `agents`) that holds an API
 * key, in file order. Names only — callers load the key with {@link loadAgentProfile}.
 */
export async function listAgentProfiles(): Promise<string[]> {
  const file = await loadCredentialsFile();
  const agents = file.agents;
  if (typeof agents !== 'object' || agents === null) return [];
  return Object.entries(agents)
    .filter(([, creds]) => typeof creds?.api_key === 'string' && creds.api_key !== '')
    .map(([name]) => name);
}

/** Store (or overwrite) one agent's API key under `name`. */
export async function saveAgentProfile(name: string, creds: AgentProfileCredentials): Promise<void> {
  await updateCredentials((file) => ({ ...file, agents: { ...file.agents, [name]: creds } }));
}

// ── Postgres mode: one connection URL per database key ──

function rawDatabaseEntries(file: CredentialsFile): Record<string, DatabaseCredentials> {
  const databases = file.databases;
  return typeof databases === 'object' && databases !== null && !Array.isArray(databases) ? databases : {};
}

/** The stored key in its canonical form, or `undefined` when it is not a valid `host[:port]/dbname`. */
function canonicalDatabaseKey(key: string): string | undefined {
  try {
    return parseDatabaseKey(key);
  } catch {
    return undefined;
  }
}

/**
 * The entries by canonical key (`Host:5432/db` and `host:5432/db` are one database). A key
 * that is not a valid database key is skipped, never fatal: a hand-edited file must not break
 * every command. {@link saveDatabaseCredentials} keeps such entries in the file untouched.
 */
function databaseEntries(file: CredentialsFile): Record<string, DatabaseCredentials> {
  const out: Record<string, DatabaseCredentials> = {};
  for (const [key, entry] of Object.entries(rawDatabaseEntries(file))) {
    const name = canonicalDatabaseKey(key);
    if (name !== undefined && !Object.prototype.hasOwnProperty.call(out, name)) out[name] = entry;
  }
  return out;
}

/** The raw entries without the one(s) that name `name` once canonicalised (other keys stay as written). */
function entriesWithout(file: CredentialsFile, name: string): Record<string, DatabaseCredentials> {
  return Object.fromEntries(Object.entries(rawDatabaseEntries(file)).filter(([key]) => canonicalDatabaseKey(key) !== name));
}

/** The stored connection for a `database` key (see {@link parseDatabaseKey}), if any. */
export async function loadDatabaseCredentials(key: string): Promise<DatabaseCredentials | undefined> {
  const entries = databaseEntries(await loadCredentialsFile());
  const name = parseDatabaseKey(key);
  const entry = Object.prototype.hasOwnProperty.call(entries, name) ? entries[name] : undefined;
  return typeof entry?.url === 'string' && entry.url !== '' ? entry : undefined;
}

/** Store (or overwrite) the connection URL for a `database` key. The file is written `0600`. */
export async function saveDatabaseCredentials(key: string, creds: DatabaseCredentials): Promise<void> {
  const name = parseDatabaseKey(key);
  await updateCredentials((file) => ({
    ...file,
    databases: { ...entriesWithout(file, name), [name]: { url: creds.url } },
  }));
}

/** Remove the stored connection for a `database` key; `false` when there was none. */
export async function deleteDatabaseCredentials(key: string): Promise<boolean> {
  const name = parseDatabaseKey(key);
  return withCredentialsLock(async () => {
    const file = await loadCredentialsFile();
    if (!Object.prototype.hasOwnProperty.call(databaseEntries(file), name)) return false;
    const entries = entriesWithout(file, name);
    const { databases: _databases, ...rest } = file;
    await saveCredentialsFile(Object.keys(entries).length > 0 ? { ...rest, databases: entries } : rest);
    return true;
  });
}

/** The `database` keys that have a stored connection (names only — never the URLs). */
export async function listDatabaseCredentialKeys(): Promise<string[]> {
  return Object.entries(databaseEntries(await loadCredentialsFile()))
    .filter(([, creds]) => typeof creds?.url === 'string' && creds.url !== '')
    .map(([key]) => key);
}
