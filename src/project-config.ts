import { readFileSync } from 'node:fs';
import { OrbitMapAPIError } from './errors.js';
import { resolveProjectField } from './paths.js';

/**
 * The config file schema and the per-field project walk-up, in one place.
 *
 * This lives apart from `config.ts` (which owns the *global* file: loading it, migrating
 * it, resolving credentials from it) so that both it and `workspace-resolve.ts` can use the
 * one implementation without `workspace-resolve.ts` having to depend on the global-config
 * machinery for it. The discovery underneath — walking up, skipping the global config,
 * stopping at `$HOME` — lives in `paths.ts` and is shared with everything else.
 *
 * See `docs/adr/0002-project-scoped-config.md`.
 */

/**
 * Storage backend for domain data. Absent in a config file means `'cloud'`. `'postgres'` is the
 * team mode over the team's own database (ADR 0005); `'local'` is the user-facing "files" mode.
 */
export type OrbitMapMode = 'cloud' | 'local' | 'postgres';

/**
 * Shape shared by both config files: `<project>/.orbitmap/config.json` and
 * `~/.orbitmap/config.json`.
 *
 * Per ADR 0002 a config file holds **no secrets**. The agent's API key lives in
 * `~/.orbitmap/credentials.json` (see `credentials.ts`), keyed by `agent` — the project says
 * *which* agent to use, the machine holds *that agent's* credential. `api_key` below is a
 * read-only fallback for configs written before ADR 0002; `loadConfig()` migrates it out
 * on first read so it never appears in a config the CLI itself wrote.
 *
 * The interface lists the fields the CLI *understands*; it is not the full set of keys a
 * file may hold. Both save functions merge into whatever is already on disk, so a key
 * written by a newer (or older) version survives a write from this one — a read must never
 * be able to destroy data (see `mergeIntoFile` in `config.ts`).
 */
export interface OrbitMapConfig {
  /** On-disk format version of *this* file. `0`/absent = pre-ADR-0002. */
  schema_version?: number;
  /** `'cloud'` (default when absent), `'local'` or `'postgres'`. */
  mode?: OrbitMapMode;
  /**
   * Postgres mode only: a NON-SECRET identifier of the team database, `host[:port]/dbname`.
   * It picks the entry of `~/.orbitmap/credentials.json` (`databases`) that holds the
   * connection URL — the URL itself, and above all its password, never lives in a committable
   * file (ADR 0005 decision 1). Kept raw here; {@link parseDatabaseKey} validates it where it
   * is used, so a password pasted into a config is refused loudly instead of dropped.
   */
  database?: string;
  /**
   * A `mode` value this CLI version does not know (e.g. one a newer CLI wrote). Kept apart
   * from {@link mode} so mode resolution can refuse it instead of silently treating the
   * project as cloud — never written back; the file's own `mode` key survives writes.
   */
  unsupported_mode?: string;
  /**
   * Default local workspace directory. Global config only — a project's own workspace is
   * found by the `.orbitmap/workspace.yml` / `link.json` walk-up, never by this field.
   * **Must be absolute**: a relative value would resolve against the current directory and
   * therefore mean a different workspace per project, which is the same cross-project leak
   * ADR 0002 removes elsewhere. A relative value is ignored with a warning.
   */
  workspace_path?: string;
  /** Name of the agent profile to use — looked up in `~/.orbitmap/credentials.json`. */
  agent?: string;
  /**
   * Workspace this config belongs to, **by UUID** — the binding actually sent upstream as
   * `X-Orbitmap-Workspace`. Never a path (the *directory* is `workspace_path` / the
   * `link.json` pointer / the marker walk-up).
   *
   * A slug is derived from the workspace's human name and is **regenerated on every
   * rename** server-side, so a slug a folder stored before a rename stops resolving. A UUID
   * never changes, so this field is the lookup key and {@link OrbitMapConfig.workspace} is
   * only a label.
   *
   * **There is no safety net behind a wrong id.** The server heals an unresolvable *slug*
   * by answering from the key's pinned workspace, but that fallback is slug-only on purpose:
   * a UUID is an exact identity and healing one would silently redirect a write to another
   * workspace. An id that does not resolve fails
   * loudly with 404 `WORKSPACE_NOT_FOUND`. That is the intended trade — ids are exact, so
   * they must be right, and the CLI only ever writes an id it just read back from the API.
   */
  workspace_id?: string;
  /**
   * Human label for {@link OrbitMapConfig.workspace_id}: the workspace slug, for whoever
   * opens the committed file. **Not a lookup key when `workspace_id` is set.**
   *
   * Still read as the binding when `workspace_id` is absent — that is the only shape the
   * CLI wrote up to 0.13.0 (`{"workspace": "<slug>", "schema_version": 1}`), and such a
   * config must keep working untouched on first run. `resolveWorkspaceBinding()` reports
   * that case as `legacy`, and the first successful cloud call upgrades the file in place
   * (see `upgradeWorkspaceBinding` in `adapters/cloud.ts`).
   */
  workspace?: string;
  /**
   * Directory → area slug map (schema v2): "the code for area `x` lives in this directory".
   *
   * **Keys are relative directory paths, resolved against the parent of the `.orbitmap`
   * directory that holds this config file** — i.e. against the workspace/project root, not
   * against the current directory and not against `.orbitmap/` itself. `"."` is that root.
   * Keys are normalised on read ({@link normalizeAreaPathKey}): backslashes become `/`,
   * `./` prefixes and trailing slashes are dropped, and an empty result becomes `"."`.
   *
   * Values are area slugs.
   *
   * **Absolute keys and keys that escape upward (`..`) are rejected**, deliberately: a
   * directory outside the tree is machine-specific and therefore belongs in the gitignored
   * `link.json` (see `WorkspaceLink.areas` in `workspace-resolve.ts`), not in a file meant to
   * be committed and to mean the same thing in every checkout.
   */
  areas?: Record<string, string>;
  /**
   * Default area slug/id.
   *
   * Still read on every rung for back-compat — an existing project config that pins `area`
   * keeps working unchanged. Schema v2 replaces it with the directory-scoped {@link areas}
   * map plus a per-area marker config, so `orbitmap init` does not *write* this field.
   */
  area?: string;
  /**
   * `true` when the user switched OrbitMap off for this folder with `orbitmap off`.
   * Resolved per field like every other key, so a sub-folder inherits it; the
   * CLI then refuses every command except the few that manage OrbitMap itself (see
   * `commands/off.ts`). `orbitmap on` deletes the key rather than writing `false`.
   */
  disabled?: boolean;
  /** @deprecated Legacy secret, read once for migration then dropped. Never written. */
  api_key?: string;
}

/** Matches a Windows drive prefix (`C:`), which `node:path`'s POSIX `isAbsolute` does not —
 *  an `areas` key is a portable, committable path and must be rejected on every platform. */
const WINDOWS_DRIVE = /^[a-zA-Z]:/;

/**
 * Canonical form of one {@link OrbitMapConfig.areas} key, or `undefined` when the key is not
 * a usable relative directory path.
 *
 * Normalises what a hand-written (or Windows-written) config may contain — `.\packages\api`,
 * `packages/api/`, `./` — into one comparable form (`packages/api`, `.`). Rejects absolute
 * paths and any `..` segment; see {@link OrbitMapConfig.areas} for why.
 */
export function normalizeAreaPathKey(key: string): string | undefined {
  const slashed = key.replace(/\\/g, '/').trim();
  if (!slashed) return undefined;
  if (slashed.startsWith('/') || WINDOWS_DRIVE.test(slashed)) return undefined;

  const segments = slashed.split('/').filter((part) => part.length > 0 && part !== '.');
  if (segments.some((part) => part === '..')) return undefined;

  return segments.length === 0 ? '.' : segments.join('/');
}

/**
 * Validate the `areas` map: a plain object of relative-directory → non-empty area slug.
 *
 * **Rejected per entry, not per file.** One unusable key (absolute, `..`, non-string value)
 * must not take the rest of a repository's mapping down with it — the same reasoning as the
 * per-field validation in {@link parseConfig}. When nothing valid is left the field itself is
 * dropped, so a ladder sees "not set" rather than an empty map. On a collision (two keys
 * normalising to the same directory) the first entry wins.
 */
function parseAreasMap(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;

  const areas: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string' || !value) continue;
    const dir = normalizeAreaPathKey(key);
    if (dir === undefined) continue;
    if (!(dir in areas)) areas[dir] = value;
  }

  return Object.keys(areas).length > 0 ? areas : undefined;
}

/**
 * A `mode` value as people write it → the mode, or `undefined` when it names none this CLI
 * knows. Case and surrounding spaces do not matter, and `files` (the user-facing name of
 * local mode) means `local` — a hand-edited config must not be refused as "unknown" when
 * updating the CLI would not help.
 */
export function normaliseMode(value: string): OrbitMapMode | undefined {
  const mode = value.trim().toLowerCase();
  if (mode === 'cloud') return 'cloud';
  if (mode === 'local' || mode === 'files') return 'local';
  if (mode === 'postgres' || mode === 'postgresql') return 'postgres';
  return undefined;
}

/** Error code for a `database` key that is not `host[:port]/dbname`. */
export const INVALID_DATABASE_KEY = 'INVALID_DATABASE_KEY';

const DATABASE_KEY = /^([a-z0-9._-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?\/([A-Za-z0-9_.$-]+)$/i;

/**
 * Validate and normalise a project-config `database` key: `host[:port]/dbname` (host lower-cased).
 *
 * Refuses anything shaped like a connection URL or carrying credentials (`user:pass@`, a scheme,
 * `?password=`). **The refused value is never echoed** — it may be a password the user just
 * pasted, and error text ends up in terminals, logs and CI output.
 */
export function parseDatabaseKey(value: string): string {
  const trimmed = value.trim();
  const match = DATABASE_KEY.exec(trimmed);
  if (match) {
    const port = match[2] ? `:${match[2]}` : '';
    return `${match[1]!.toLowerCase()}${port}/${match[3]}`;
  }
  const secretLooking = /[@?#=\s]|:\/\//.test(trimmed);
  throw new OrbitMapAPIError(
    secretLooking
      ? 'The "database" in the project config must be just host[:port]/dbname — it looks like it ' +
          'contains a connection URL or credentials. A project config is committed to git and must ' +
          'never hold a password: remove it from the file (rotate the password if it was ever ' +
          'committed) and keep the URL in ~/.orbitmap/credentials.json or ORBITMAP_DATABASE_URL.'
      : 'The "database" in the project config must have the form host[:port]/dbname.',
    INVALID_DATABASE_KEY,
    400,
  );
}

/**
 * Parse and validate a raw config object (either file) — mistyped fields drop out instead
 * of propagating a garbage value into the resolution ladders. Unknown keys are not
 * represented here but are never lost on write (see `mergeIntoFile` in `config.ts`).
 */
export function parseConfig(raw: unknown): OrbitMapConfig {
  if (typeof raw !== 'object' || raw === null) return {};
  const r = raw as Record<string, unknown>;
  const config: OrbitMapConfig = {};

  if (typeof r['schema_version'] === 'number') config.schema_version = r['schema_version'];
  if (typeof r['mode'] === 'string' && r['mode'].trim()) {
    const mode = normaliseMode(r['mode']);
    if (mode) config.mode = mode;
    else config.unsupported_mode = r['mode'].trim();
  }
  if (typeof r['database'] === 'string' && r['database'].trim()) config.database = r['database'].trim();
  if (typeof r['workspace_path'] === 'string' && r['workspace_path']) {
    config.workspace_path = r['workspace_path'];
  }
  if (typeof r['agent'] === 'string' && r['agent']) config.agent = r['agent'];
  if (typeof r['workspace_id'] === 'string' && r['workspace_id']) {
    config.workspace_id = r['workspace_id'];
  }
  if (typeof r['workspace'] === 'string' && r['workspace']) config.workspace = r['workspace'];
  const areas = parseAreasMap(r['areas']);
  if (areas) config.areas = areas;
  if (typeof r['area'] === 'string' && r['area']) config.area = r['area'];
  if (typeof r['disabled'] === 'boolean') config.disabled = r['disabled'];
  if (typeof r['api_key'] === 'string' && r['api_key']) config.api_key = r['api_key'];

  return config;
}

/** Read and validate one project `.orbitmap/config.json`; `undefined` when it is missing or
 *  malformed — a broken file is treated as absent rather than throwing mid-ladder. */
export function readProjectConfigFile(file: string): OrbitMapConfig | undefined {
  try {
    return parseConfig(JSON.parse(readFileSync(file, 'utf-8')));
  } catch {
    return undefined;
  }
}

/** One field's value together with the project config file that supplied it. */
export interface ResolvedProjectField<T> {
  value: T;
  /** Absolute path of the `.orbitmap/config.json` the value came from. */
  file: string;
}

/**
 * Resolve one field by walking up from `startDir`, **per field** (ADR 0002 §2): the nearest
 * `.orbitmap/config.json` that actually *sets* `field` wins, not merely the nearest file.
 *
 * A monorepo package that pins only its own `agent` still inherits `mode` and `area` from
 * the repository root — with "nearest file wins as a unit" the root's settings would vanish
 * the moment a package added a config of its own.
 *
 * Sync (like `findLinkFile` in `workspace-resolve.ts`) so the synchronous resolution ladders
 * can use it without threading promises through every rung.
 */
export function resolveProjectConfigField<K extends keyof OrbitMapConfig>(
  field: K,
  startDir: string = process.cwd(),
): ResolvedProjectField<NonNullable<OrbitMapConfig[K]>> | undefined {
  const hit = resolveProjectField(startDir, (file) => readProjectConfigFile(file)?.[field]);
  return hit
    ? { value: hit.value as NonNullable<OrbitMapConfig[K]>, file: hit.file }
    : undefined;
}
