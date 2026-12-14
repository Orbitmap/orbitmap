import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  CONFIG_FILENAME,
  credentialsPath,
  globalConfigReadPath,
  globalConfigWritePath,
  ORBITMAP_DIR,
  resolveProjectField,
} from './paths.js';
import {
  parseConfig,
  readProjectConfigFile,
  parseDatabaseKey,
  resolveProjectConfigField,
  type OrbitMapConfig,
} from './project-config.js';
import { listAgentProfiles, loadAgentProfile, saveAgentProfile } from './credentials.js';

/**
 * The **global** `~/.orbitmap/config.json`: loading it, migrating it forward, saving it,
 * and resolving cloud credentials from it. The config *schema* and the project-scoped
 * `.orbitmap/config.json` walk-up live in `project-config.ts`; the paths themselves live in
 * `paths.ts`. See `docs/adr/0002-project-scoped-config.md`.
 */

export type { OrbitMapConfig, OrbitMapMode } from './project-config.js';
export { resolveProjectConfigField, type ResolvedProjectField } from './project-config.js';

/**
 * Version stamped into every config file this module writes (ADR 0002). It is also the
 * migration gate: a global config already carrying this version has been through
 * {@link migrateGlobalConfig} and is never re-examined, on this run or any later one.
 */
export const CURRENT_SCHEMA_VERSION = 1;

/** Agent profile a pre-ADR-0002 global `api_key` is migrated into. */
const LEGACY_AGENT_PROFILE = 'default';

/**
 * The only supported Agent API host. Every default in the CLI resolves here — do not
 * hardcode a base URL anywhere else, and never ship a hosting-provider origin
 * (it lets callers bypass whatever fronts the public domain).
 */
export const DEFAULT_API_HOST = 'https://app.orbitmap.ai';

/** Default Agent API base URL: {@link DEFAULT_API_HOST} + the `/api/agent` prefix. */
export const DEFAULT_API_URL = `${DEFAULT_API_HOST}/api/agent`;

/**
 * The Agent API base URL for this process: `ORBITMAP_API_URL` env → {@link DEFAULT_API_URL}.
 *
 * The single source of truth for "which host am I talking to", shared by {@link resolveAuth}
 * and by `init`, so a non-interactive `init --key …` validates the key against the same host
 * every later command in that shell will use — a hardcoded default there would validate a dev
 * key against production and fail with "Invalid API key". There is deliberately no
 * config-file override (ADR 0002) — a stale pinned host is worse than an env var the caller
 * can see.
 */
export function resolveApiUrl(): string {
  return process.env['ORBITMAP_API_URL'] || DEFAULT_API_URL;
}

// ── Raw file I/O ────────────────────────────────────────────────────────────

/** The file's JSON object exactly as written, or `undefined` when it is missing,
 *  unreadable or not a JSON object. Used to preserve keys this version does not know. */
async function readRawConfigFile(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf-8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Write JSON to `file` atomically: a sibling temp file plus a rename, which is atomic on
 * every filesystem the CLI targets. `loadConfig()` performs a write as a side effect of the
 * ADR 0002 migration, so two CLI processes starting at once can both reach this — with a
 * plain `writeFile` the loser could observe (and persist) a half-written file.
 */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  await rename(temp, file);
}

/**
 * Merge `patch` into whatever `file` already holds and write the result.
 *
 * Two rules, both about not destroying data the CLI did not write:
 *
 * - **Unknown keys survive.** The on-disk object is the base; only the keys `patch`
 *   actually sets are overwritten. A key from a future version (or a hand-written note)
 *   is never erased by a save — least of all by the migration, which is triggered by what
 *   the user experiences as a read.
 * - **`api_key` never survives.** It is the one key this module actively removes: ADR 0002
 *   moved it into `credentials.json`, and leaving a copy behind in a committable-shaped
 *   file is the failure mode the ADR exists to end.
 *
 * `fallbackFile` (optional) is read when `file` itself does not exist yet — used when the
 * global config is read from the legacy `~/.orbitmap` location but written to a relocated
 * one, so the relocated copy inherits the legacy file's unknown keys.
 */
async function mergeIntoFile(
  file: string,
  patch: OrbitMapConfig,
  fallbackFile?: string,
  drop: readonly (keyof OrbitMapConfig)[] = [],
): Promise<void> {
  const base =
    (await readRawConfigFile(file)) ??
    (fallbackFile && fallbackFile !== file ? await readRawConfigFile(fallbackFile) : undefined) ??
    {};

  const merged: Record<string, unknown> = { ...base };
  // The one exception to "the base survives": a key the caller names as stale. A shallow
  // merge cannot express "this key no longer applies" — a patch that simply omits it keeps
  // the old value — and `init` needs exactly that when a folder moves to another workspace
  // and its old `areas` map names areas the new workspace does not have.
  for (const key of drop) delete merged[key];
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value;
  }
  delete merged['api_key'];
  // Parse-time bookkeeping, never a file key (the file keeps its own `mode`).
  delete merged['unsupported_mode'];
  merged['schema_version'] = CURRENT_SCHEMA_VERSION;

  await writeJsonAtomic(file, merged);
}

// ── Global config ───────────────────────────────────────────────────────────

let globalMigrationAttempted = false;

/** Reset the once-per-process migration latch. Tests only. */
export function resetConfigMigrationForTests(): void {
  globalMigrationAttempted = false;
}

/**
 * One-time migration of the global config to {@link CURRENT_SCHEMA_VERSION} (ADR 0002).
 *
 * Configs written before ADR 0002 hold `api_key` in plain text. It moves into
 * `~/.orbitmap/credentials.json` under the `"default"` agent profile and is deleted from
 * every config file it appears in — including the legacy `~/.orbitmap/config.json` when
 * `ORBITMAP_CONFIG_HOME`/`XDG_CONFIG_HOME` moved the *written* file elsewhere, which would
 * otherwise leave the plaintext secret sitting on disk forever under a message claiming it
 * had been moved.
 *
 * The gate is the `schema_version` stamped by {@link mergeIntoFile}: once the file carries
 * the current version, no later process looks at it again. The in-process flag only avoids
 * repeating the work (and the warning) within a single run.
 *
 * Mutates `config` in place so the caller's already-parsed object reflects the migration.
 * **On failure the legacy `api_key` is left in `config`** — `resolveAuth` falls back to it,
 * so a machine where the write cannot happen (read-only `$HOME`, `credentials.json` owned
 * by another user, a full disk) keeps working with the key it already has on disk instead
 * of reporting "Missing API key" for a key that is right there.
 */
async function migrateGlobalConfig(config: OrbitMapConfig): Promise<void> {
  if ((config.schema_version ?? 0) >= CURRENT_SCHEMA_VERSION) return;
  if (globalMigrationAttempted) return;
  globalMigrationAttempted = true;

  const legacyKey = config.api_key;
  const readPath = globalConfigReadPath();
  const writePath = globalConfigWritePath();

  try {
    if (legacyKey) await saveAgentProfile(LEGACY_AGENT_PROFILE, { api_key: legacyKey });
    delete config.api_key;

    await mergeIntoFile(writePath, config, readPath);
    // The relocated file is now authoritative, but the legacy one still holds the secret.
    if (legacyKey && readPath !== writePath) await mergeIntoFile(readPath, config);

    if (legacyKey) {
      const also = readPath !== writePath ? ` and removed from ${readPath}` : '';
      console.warn(
        `[orbitmap] Migrated the agent API key out of ${writePath}${also} into ` +
          `${credentialsPath()} (profile "${LEGACY_AGENT_PROFILE}"). ` +
          'See docs/adr/0002-project-scoped-config.md.',
      );
    }
  } catch (error) {
    // Retry on the next run; the version stamp never landed, so the gate is still open.
    globalMigrationAttempted = false;
    if (!legacyKey) return; // Nothing was at risk — only the version stamp failed to land.

    // Loud, not silent: the key stays readable this run (restored here), but the user has
    // to know their config file still holds a plaintext secret.
    config.api_key = legacyKey;
    console.warn(
      `[orbitmap] Could not migrate the agent API key out of ${readPath}: ` +
        `${error instanceof Error ? error.message : String(error)}. The key is still in ` +
        'plain text in that file and is being used from there for this run; fix the ' +
        'permissions (or set ORBITMAP_CONFIG_HOME to a writable directory) and re-run.',
    );
  }
}

/** Load `~/.orbitmap/config.json` (or the XDG/legacy equivalent). Runs the one-time
 *  migration in {@link migrateGlobalConfig} as a side effect. */
export async function loadConfig(): Promise<OrbitMapConfig> {
  const raw = await readRawConfigFile(globalConfigReadPath());
  if (!raw) return {};

  const config = parseConfig(raw);
  await migrateGlobalConfig(config);
  return config;
}

/** Options for {@link saveGlobalConfig} / {@link saveProjectConfig}. */
export interface SaveConfigOptions {
  /**
   * Keys removed from the file before the patch is applied — for a value that is stale, not
   * merely unset. A key the patch also sets is written with the patch's value.
   */
  drop?: readonly (keyof OrbitMapConfig)[];
}

/**
 * Write the global `~/.orbitmap/config.json` (or its relocated equivalent).
 *
 * A **merge**, not a replace: keys already in the file that `config` does not set are kept
 * (see {@link mergeIntoFile}). Never writes `api_key` — route secrets through
 * `saveAgentProfile` in `credentials.ts` instead.
 */
export async function saveGlobalConfig(
  config: OrbitMapConfig,
  options: SaveConfigOptions = {},
): Promise<string> {
  const file = globalConfigWritePath();
  await mergeIntoFile(file, config, globalConfigReadPath(), options.drop);
  return file;
}

// ── Project config ──────────────────────────────────────────────

/**
 * Write `<dir>/.orbitmap/config.json` (`dir` defaults to `process.cwd()`) and return its
 * path. Committable — never write `api_key` or any other secret here.
 *
 * A **merge**, like {@link saveGlobalConfig}: this file is meant to be committed, so a
 * teammate re-running `orbitmap init` in a checkout must not silently drop the `mode` (or
 * any future field) the repository already agreed on — a loss that would then propagate to
 * everyone through git.
 */
export async function saveProjectConfig(
  config: OrbitMapConfig,
  dir: string = process.cwd(),
  options: SaveConfigOptions = {},
): Promise<string> {
  // A committable file: refuse a `database` that carries credentials before anything is written.
  if (config.database !== undefined) config = { ...config, database: parseDatabaseKey(config.database) };
  const file = join(resolve(dir), ORBITMAP_DIR, CONFIG_FILENAME);
  await mergeIntoFile(file, config, undefined, options.drop);
  return file;
}

// ── Auth ────────────────────────────────────────────────────────────────────

export interface ResolvedAuth {
  apiKey: string;
  apiUrl: string;
}

export interface ResolveAuthOptions {
  /** Directory the project-config walk-up starts from (defaults to `process.cwd()`). */
  cwd?: string;
  /** Pre-loaded global config, to avoid a second read of the same file. */
  config?: OrbitMapConfig;
}

/**
 * The `agent` setting: `ORBITMAP_AGENT` env → nearest project config that sets `agent` →
 * global config `agent`. `undefined` when none is set (cloud auth then falls back to the
 * `default` profile; Postgres mode records no agent-tool label).
 */
export function resolveAgentSetting(cwd: string, config: OrbitMapConfig): string | undefined {
  return (
    process.env['ORBITMAP_AGENT'] || resolveProjectConfigField('agent', cwd)?.value || config.agent || undefined
  );
}

/**
 * Resolve cloud-mode credentials. Per-field layering (ADR 0002), first match wins:
 *
 * - **API key**: `ORBITMAP_API_KEY` env → the resolved agent's profile in
 *   `~/.orbitmap/credentials.json` → a legacy `api_key` still sitting in the global config
 *   because {@link migrateGlobalConfig} could not write (see there).
 * - **agent** (which profile to use, when the key isn't given directly by env):
 *   `ORBITMAP_AGENT` env → nearest `.orbitmap/config.json` that sets `agent` → global
 *   config `agent` → `"default"`.
 * - **API URL**: `ORBITMAP_API_URL` env → {@link DEFAULT_API_URL}. There is deliberately no
 *   config-file override — a single supported host means nothing should be able to
 *   pin a stale one (see ADR 0002).
 *
 * **Area is deliberately not resolved here.** There is exactly one area ladder, `resolveArea`
 * in `workspace-resolve.ts`; a second, shorter copy here would drift from it (on the
 * `link.json` rung, for one). `createClient` applies the resolved area.
 */
export async function resolveAuth(options: ResolveAuthOptions = {}): Promise<ResolvedAuth> {
  const cwd = options.cwd ?? process.cwd();
  const config = options.config ?? (await loadConfig());

  const apiUrl = resolveApiUrl();

  let apiKey = process.env['ORBITMAP_API_KEY'];

  if (!apiKey) {
    const agent = resolveAgentSetting(cwd, config) ?? LEGACY_AGENT_PROFILE;
    try {
      apiKey = (await loadAgentProfile(agent))?.api_key;
    } catch (err) {
      // An unreadable credentials file is a hard error — unless the key is still right here in
      // an unmigrated global config (the migration could not write), which is what that
      // fallback below is for.
      if (!config.api_key) throw err;
    }
  }

  // Last resort: an unmigrated global config (the migration write failed — it warned).
  if (!apiKey) apiKey = config.api_key;

  if (!apiKey) {
    if (await nothingSetUp(cwd, config)) throw new Error(NOT_SET_UP_MESSAGE);
    throw new Error(
      'Missing API key. Set ORBITMAP_API_KEY env var or run `orbitmap init --cloud`.',
    );
  }

  return { apiKey, apiUrl };
}

/** What a command says in a folder where OrbitMap was never set up. */
export const NOT_SET_UP_MESSAGE =
  'There is no OrbitMap workspace in this folder. Run `orbitmap init` to set one up: local files or ' +
  'your own Postgres (both open source, no account), or the OrbitMap cloud (account).';

/**
 * True when nothing on this machine or up this folder's tree mentions OrbitMap: no project config
 * with any setting, no global setting, no saved agent key and no OrbitMap variable that chooses a
 * mode or an agent. Such a folder resolves to the cloud only because the cloud is the ladder's
 * fallback, so a missing key there is not a broken cloud setup but no setup at all. (A files
 * workspace marker never reaches this: it resolves the folder to files mode first.)
 */
export async function nothingSetUp(cwd: string, config: OrbitMapConfig): Promise<boolean> {
  for (const name of [
    'ORBITMAP_API_KEY',
    'ORBITMAP_API_URL',
    'ORBITMAP_MODE',
    'ORBITMAP_AGENT',
    'ORBITMAP_WORKSPACE_ID',
  ]) {
    if (process.env[name]?.trim()) return false;
  }
  const sets = (c: OrbitMapConfig | undefined): boolean =>
    c !== undefined && Object.keys(c).some((key) => key !== 'schema_version');
  if (sets(config)) return false;
  if (resolveProjectField(resolve(cwd), (file) => (sets(readProjectConfigFile(file)) ? true : undefined))) {
    return false;
  }
  try {
    return (await listAgentProfiles()).length === 0;
  } catch {
    return false; // an unreadable credentials file is something set up; the key error says more
  }
}
