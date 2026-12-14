import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { loadConfig, type OrbitMapConfig, type OrbitMapMode } from './config.js';
import { OrbitMapAPIError } from './errors.js';
import { CONFIG_FILENAME, globalConfigReadPath, ORBITMAP_DIR } from './paths.js';
import { normaliseMode, readProjectConfigFile, resolveProjectConfigField } from './project-config.js';
import { resolveProjectField } from './paths.js';

export type { OrbitMapMode };

/** Name of the per-project OrbitMap directory (`<project>/.orbitmap`). Defined in
 *  `paths.ts` (which owns the project-config walk-up) and re-exported here, where most
 *  callers already look for it. */
export { ORBITMAP_DIR };
/** Project-local pointer at a workspace living elsewhere on disk. */
export const LINK_FILE = 'link.json';
/** Marker file that identifies a directory as a local workspace. */
export const WORKSPACE_FILE = 'workspace.yml';

/**
 * Contents of a `.orbitmap/link.json` — the **machine-specific, gitignored** half of the
 * OrbitMap files, holding everything that is a path on *this* disk.
 *
 * Two shapes, both valid, distinguished only by which fields are present:
 *
 * - **project-level**: `workspace` points at the workspace directory living
 *   elsewhere on this machine, `area` names the area this project is.
 * - **workspace-level** (schema v2): the file sits in the workspace's own `.orbitmap/` and
 *   carries {@link WorkspaceLink.areas} — the areas whose code is *not* under the workspace
 *   tree, which therefore cannot be expressed in the committable
 *   `config.json` `areas` map (see `OrbitMapConfig.areas`).
 *
 * Nothing forbids a single file from having all three fields; they are independent.
 */
export interface WorkspaceLink {
  /** Absolute path, or a path relative to the link file itself. */
  workspace?: string;
  /** Area slug within that workspace. */
  area?: string;
  /**
   * Area slug → the directory holding that area's code, for areas that live **outside the
   * workspace tree** (the inverse direction of `OrbitMapConfig.areas`, which maps
   * in-tree directory → slug).
   *
   * Values are absolute paths; a relative one is resolved against the link file's own
   * directory, exactly like {@link WorkspaceLink.workspace}. This is why the mapping is
   * split across two files: an absolute path is true only on one machine, so it must not
   * land in the committable `config.json`.
   */
  areas?: Record<string, string>;
}

/** A `link.json` that was found on disk, with the file it came from. */
export interface FoundWorkspaceLink {
  /** Absolute path of the link file. */
  file: string;
  link: WorkspaceLink;
}

/**
 * Value of the global `--workspace <path>` flag.
 *
 * Commands receive their options from Commander and cannot be changed here, so the
 * program-level flag is captured once in `src/index.ts` (preAction hook) and read back
 * by the resolver. `undefined` means "flag not given".
 */
let workspaceFlag: string | undefined;

export function setWorkspaceFlag(value?: string): void {
  workspaceFlag = value && value.length > 0 ? value : undefined;
}

export function getWorkspaceFlag(): string | undefined {
  return workspaceFlag;
}

/**
 * Value of the global `--workspace-id <slug-or-uuid>` flag.
 *
 * Deliberately a **different** flag from `--workspace <path>`, which means the local
 * workspace *directory*, and therefore local mode. `--workspace-id`
 * names a workspace in the OrbitMap backend and changes nothing about the mode; the two
 * never trade places. Captured program-level in `src/index.ts`, like `--workspace`.
 */
let workspaceIdFlag: string | undefined;

export function setWorkspaceIdFlag(value?: string): void {
  workspaceIdFlag = value && value.length > 0 ? value : undefined;
}

export function getWorkspaceIdFlag(): string | undefined {
  return workspaceIdFlag;
}

/**
 * Walk up from `startDir` to the filesystem root looking for `.orbitmap/link.json`
 * (same discovery behaviour as git). Returns the nearest one, or `undefined`.
 */
export function findLinkFile(
  startDir: string = process.cwd(),
): FoundWorkspaceLink | undefined {
  let dir = resolve(startDir);

  for (;;) {
    const candidate = join(dir, ORBITMAP_DIR, LINK_FILE);
    if (existsSync(candidate)) {
      const link = readLinkFile(candidate);
      if (link) return { file: candidate, link };
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Walk up from `startDir` to the filesystem root looking for a directory whose
 * `.orbitmap/` holds a `workspace.yml` — i.e. a local workspace living inside the
 * project. Returns the absolute path of that `.orbitmap` directory, or `undefined`.
 *
 * Same walk-up as {@link findLinkFile} so that a workspace discovered from a nested
 * subdirectory is both what makes the mode local and what the path ladder returns.
 */
export function findWorkspaceDir(
  startDir: string = process.cwd(),
): string | undefined {
  let dir = resolve(startDir);

  for (;;) {
    const candidate = join(dir, ORBITMAP_DIR);
    if (existsSync(join(candidate, WORKSPACE_FILE))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Parse and validate a raw `link.json` object — **per field**, like `parseConfig`: a
 * mistyped `area` must not stop the `workspace` pointer next to it from working, and a
 * single bad entry in {@link WorkspaceLink.areas} must not discard the rest of the map.
 * Unknown keys are not represented here; nothing in the CLI rewrites this file wholesale.
 */
export function parseWorkspaceLink(raw: unknown): WorkspaceLink | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const link: WorkspaceLink = {};

  if (typeof r['workspace'] === 'string' && r['workspace']) link.workspace = r['workspace'];
  if (typeof r['area'] === 'string' && r['area']) link.area = r['area'];

  const rawAreas = r['areas'];
  if (typeof rawAreas === 'object' && rawAreas !== null && !Array.isArray(rawAreas)) {
    const areas: Record<string, string> = {};
    for (const [slug, path] of Object.entries(rawAreas as Record<string, unknown>)) {
      if (!slug.trim()) continue;
      if (typeof path !== 'string' || !path) continue;
      areas[slug] = path;
    }
    if (Object.keys(areas).length > 0) link.areas = areas;
  }

  return link;
}

function readLinkFile(file: string): WorkspaceLink | undefined {
  try {
    return parseWorkspaceLink(JSON.parse(readFileSync(file, 'utf-8')) as unknown);
  } catch {
    return undefined;
  }
}

export interface ResolveOptions {
  /** Explicit `--workspace <path>`; defaults to the captured global flag. */
  workspace?: string;
  /**
   * Explicit `--workspace-id <slug-or-uuid>`; defaults to the captured global flag.
   * Identifies a workspace in the backend — unrelated to {@link ResolveOptions.workspace},
   * which is a directory on this disk.
   */
  workspaceId?: string;
  /** Explicit `--area <slug>`. */
  area?: string;
  /** Directory the resolution starts from (defaults to `process.cwd()`). */
  cwd?: string;
  /** Global config; pass explicitly to avoid touching `~/.orbitmap`. */
  config?: OrbitMapConfig;
  /** Pre-discovered link file; when omitted it is looked up from `cwd`. */
  link?: FoundWorkspaceLink | undefined;
}

/**
 * Mode resolution (ADR 0002) — **per project first, global config
 * only as a fallback**, first match wins:
 *
 * 1. `--workspace <path>` flag → local (explicit override, no further checks)
 * 2. `ORBITMAP_MODE=local|cloud|postgres` → that mode, for this invocation
 * 3. nearest `.orbitmap/config.json` **that sets `mode`** → that value **[ADR 0002]**
 * 4. local auto-detect: nearest `.orbitmap/link.json` or `.orbitmap/workspace.yml`,
 *    walking up from cwd to the filesystem root (as git looks for `.git`) → local
 * 5. global config `mode` (absent ⇒ `'cloud'`)
 *
 * A `mode` this CLI version does not know — in `ORBITMAP_MODE`, the nearest project config
 * that sets `mode`, or the global config when it is reached — is refused with
 * `UNSUPPORTED_MODE` ("update the CLI"), never read as cloud: a project a newer CLI set up
 * on another storage must not be silently written to the cloud, or re-`init`ed over.
 *
 * Rung 3 is resolved **per field** (`resolveProjectConfigField`), not "nearest file wins":
 * a `packages/api/.orbitmap/config.json` that only pins an `agent` does not shadow the
 * repository root's `mode`. See ADR 0002 §2.
 *
 * Rung 3 exists because the other per-project scoping files (link.json,
 * workspace.yml-based auto-detect) only ever declare *local* mode — without it a cloud
 * project has no file of its own to declare itself cloud in, so it would depend entirely on
 * rung 5 never being flipped by another project. `.orbitmap/config.json` gives cloud
 * projects that same voice, and it outranks rung 4 on purpose: a project that explicitly
 * declares `mode: "cloud"` must not be dragged back into local mode by a leftover
 * `link.json`/`workspace.yml` in the same directory.
 *
 * Rung 4 is what keeps *un-declared* projects independent: a directory that ran
 * `orbitmap init` → local is local from then on via its own marker file, and a directory
 * that never did keeps resolving through its own config — one project's choice can never
 * flip another's.
 */
export function resolveMode(options: ResolveOptions = {}): OrbitMapMode {
  if (options.workspace ?? workspaceFlag) return 'local';

  const rawEnv = (process.env['ORBITMAP_MODE'] ?? '').trim();
  const env = normaliseMode(rawEnv);
  if (env) return env;
  if (rawEnv) throw unsupportedModeError(rawEnv, 'the ORBITMAP_MODE environment variable');

  const cwd = resolve(options.cwd ?? process.cwd());

  // The nearest project config that sets `mode` at all — a known value or not — decides.
  const declared = resolveProjectField(cwd, (file) => {
    const config = readProjectConfigFile(file);
    return config?.mode ?? config?.unsupported_mode;
  });
  if (declared) {
    const known = normaliseMode(declared.value);
    if (known) return known;
    throw unsupportedModeError(declared.value, declared.file);
  }

  const link = options.link !== undefined ? options.link : findLinkFile(cwd);
  if (link) return 'local';
  if (findWorkspaceDir(cwd)) return 'local';

  if (options.config?.unsupported_mode) {
    throw unsupportedModeError(options.config.unsupported_mode, 'your global OrbitMap config');
  }
  return options.config?.mode ?? 'cloud';
}

/**
 * The storage mode this folder itself declares: the nearest project config that sets `mode`, else
 * the files-mode markers. `undefined` for a folder that says nothing. Neither `ORBITMAP_MODE` nor
 * the machine-wide config counts; those describe a command or a machine, not the folder.
 */
export function folderMode(cwd: string = process.cwd()): OrbitMapMode | undefined {
  const declared = resolveProjectConfigField('mode', resolve(cwd))?.value;
  if (declared) return declared;
  if (findLinkFile(cwd) || findWorkspaceDir(cwd)) return 'local';
  // A config without `mode` that names a cloud workspace is a cloud folder.
  return resolveProjectConfigField('workspace_id', resolve(cwd)) ? 'cloud' : undefined;
}

/**
 * Refuse when the nearest project config that sets `mode` names one this CLI does not know —
 * regardless of `--workspace` and `ORBITMAP_MODE`, which decide the mode of a COMMAND but must
 * not let `init` rewrite a folder a newer CLI set up.
 */
export function assertKnownProjectMode(cwd: string = process.cwd()): void {
  const declared = resolveProjectField(resolve(cwd), (file) => {
    const config = readProjectConfigFile(file);
    return config?.mode ?? config?.unsupported_mode;
  });
  if (declared && !normaliseMode(declared.value)) {
    throw unsupportedModeError(declared.value, declared.file);
  }
}

/** Error code for `init` in a folder that is set up on a team Postgres database. */
export const INIT_REFUSED_POSTGRES = 'INIT_REFUSED_POSTGRES';

/**
 * Refuse when the folder's mode resolves to `postgres`: `init` rewrites `mode`, which would
 * turn a team database folder into a cloud or files one on every path (`--local`, `--key`,
 * a scripted run, a bare Enter). Only `init --postgres` (the explicit ask, same database) passes.
 */
export function assertInitableProjectMode(
  cwd: string = process.cwd(),
  options: { postgres?: boolean } = {},
): void {
  // `init --postgres` is the explicit ask to set up (refresh) a Postgres folder; the Postgres
  // init itself refuses a different database.
  if (options.postgres) return;
  const declared = resolveProjectField(resolve(cwd), (file) => readProjectConfigFile(file)?.mode);
  if (declared?.value === 'postgres' || resolveMode({ cwd }) === 'postgres') {
    throw new OrbitMapAPIError(
      'This folder uses a team Postgres database (mode "postgres"). `orbitmap init` would rewrite ' +
        'that setting, so it does not run here. To refresh this same database (credentials, skills) run ' +
        '`orbitmap init --postgres`; people are managed with `orbitmap team`. Nothing was written.',
      INIT_REFUSED_POSTGRES,
      400,
      { mode: 'postgres' },
    );
  }
}

/** Error code for a `mode` this CLI version does not know. */
export const UNSUPPORTED_MODE = 'UNSUPPORTED_MODE';

function unsupportedModeError(mode: string, source: string): OrbitMapAPIError {
  return new OrbitMapAPIError(
    `This project uses storage mode "${mode}" (set in ${source}), which this version of the ` +
      'OrbitMap CLI does not know. Update the CLI (`npm install -g orbitmap@latest`) and run ' +
      'the command again. Nothing was read or written.',
    UNSUPPORTED_MODE,
    400,
    { mode, source },
  );
}

/**
 * Workspace directory resolution, first match wins:
 * 1. `--workspace <path>` flag
 * 2. `ORBITMAP_WORKSPACE` env var
 * 3. nearest `.orbitmap/link.json` (walking up from cwd) → its `workspace` field
 * 4. nearest `.orbitmap/workspace.yml` (walking up from cwd) → that `.orbitmap`
 * 5. the `.orbitmap/` directory of the nearest project config that sets `mode: "local"`,
 *    when that directory is itself a workspace **[ADR 0002]**
 * 6. global config `workspace_path` — **must be absolute** (a relative value is ignored
 *    with a warning; see {@link OrbitMapConfig.workspace_path})
 * 7. otherwise: `OrbitMapAPIError` with code `WORKSPACE_NOT_FOUND`
 *
 * Rung 5 is what makes a committed `{"mode": "local"}` usable on its own: without it, a
 * project config that declares local mode has nowhere to point and every command fails with
 * `WORKSPACE_NOT_FOUND`. It usually resolves to the same directory as rung 4 — the point is
 * that it does not *depend* on the auto-detect walk finding the marker first, and that it
 * anchors on the config file that made this project local rather than on the current
 * directory.
 *
 * The returned path is absolute; its existence is not verified (except for rungs 4 and 5,
 * which are defined by the marker file).
 */
export function resolveWorkspacePath(options: ResolveOptions = {}): string {
  const cwd = resolve(options.cwd ?? process.cwd());

  const flag = options.workspace ?? workspaceFlag;
  if (flag) return resolve(cwd, flag);

  const env = process.env['ORBITMAP_WORKSPACE'];
  if (env) return resolve(cwd, env);

  const found = options.link !== undefined ? options.link : findLinkFile(cwd);
  if (found && found.link.workspace) {
    const linked = found.link.workspace;
    return isAbsolute(linked) ? resolve(linked) : resolve(dirname(found.file), linked);
  }

  const local = findWorkspaceDir(cwd);
  if (local) return local;

  const declaredLocal = resolveProjectConfigField('mode', cwd);
  if (declaredLocal?.value === 'local') {
    const configDir = dirname(declaredLocal.file);
    if (existsSync(join(configDir, WORKSPACE_FILE))) return configDir;
  }

  const configured = options.config?.workspace_path;
  if (configured) {
    if (isAbsolute(configured)) return resolve(configured);
    warnRelativeWorkspacePath(configured);
  }

  throw OrbitMapAPIError.workspaceNotFound();
}

let warnedRelativeWorkspacePath = false;

/**
 * A relative global `workspace_path` is ignored, not resolved against `process.cwd()`.
 *
 * Resolving it against the current directory would make one machine-wide setting mean a
 * different workspace in every project — the same cross-project leak ADR 0002 removes from
 * `area`, and worse here because it silently points at a directory that does not exist
 * rather than at someone else's data.
 */
function warnRelativeWorkspacePath(configured: string): void {
  if (warnedRelativeWorkspacePath) return;
  warnedRelativeWorkspacePath = true;
  console.warn(
    `[orbitmap] Ignoring "workspace_path": "${configured}" in the global config — it must ` +
      'be an absolute path. A relative one would mean a different directory in every ' +
      'project. Use --workspace or ORBITMAP_WORKSPACE for a per-invocation override.',
  );
}

/**
 * Which rung of the area ladder produced a slug.
 *
 * `flag`/`env`/`link`/`project-config`/`cwd-map` are **explicit**: the user, the project's
 * own `link.json`, or the project's own `.orbitmap/config.json` named that area (directly or
 * by mapping the current directory to it), so a slug that does not exist must fail loudly.
 * `config` is the machine-wide default (the deprecated global `~/.orbitmap/config.json`
 * `area` — ADR 0002) — the weakest rung, and the only one a local workspace is allowed to
 * override or ignore (see `createLocalContext`).
 */
export type AreaSource =
  | 'flag'
  | 'env'
  | 'link'
  | 'project-config'
  | 'cwd-map'
  | 'config';

/** One entry of the directory ↔ area mapping: "the code for `area` lives in `dir`". */
export interface AreaDirectoryMapping {
  /** Area slug. */
  area: string;
  /** Absolute directory holding that area's code. */
  dir: string;
  /** Which file declared it: the committable `config.json` or the machine-local `link.json`. */
  from: 'config' | 'link';
}

/** Case-folded on Windows, whose filesystem is case-insensitive; lexical otherwise. */
function comparablePath(path: string): string {
  const out = resolve(path);
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

/**
 * True when `child` is `dir` itself or lives underneath it. Segment-wise (via `relative`)
 * rather than a string prefix, so `/repo/app` does not swallow `/repo/app-legacy`, and
 * case-folded on win32 via {@link comparablePath}, where `C:\Work\Repo` and `c:\work\repo`
 * are one directory.
 *
 * Exported because `init` asks the same question about the same paths on the write side. A
 * weaker copy — no case-fold, and a `/^[a-zA-Z]:/` test on the *relative* result standing in
 * for "different drive" — would decide that a root recorded as `C:\Work\Repo` does not
 * contain `c:\work\repo\pkg`, and `init` would silently lay down a second, competing `areas`
 * map for the same workspace. One question, one answer.
 */
export function isWithin(dir: string, child: string): boolean {
  const rel = relative(comparablePath(dir), comparablePath(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Every directory → area mapping visible from `cwd`, **deepest first** (so the first match is
 * the most specific one, exactly like the nearest-file rule everywhere else).
 *
 * Two sources, both schema v2, pointing in opposite directions on purpose:
 *
 * - `OrbitMapConfig.areas` (directory → slug) from the nearest `.orbitmap/config.json` that
 *   **sets `areas`** (per-field walk-up, ADR 0002 §2). Its keys are relative to the parent of
 *   the `.orbitmap` directory holding that file — the workspace/project root — so they mean
 *   the same thing in every checkout, which is why that file is the committable one.
 * - `WorkspaceLink.areas` (slug → directory) from the nearest `.orbitmap/link.json`, for
 *   areas whose code sits *outside* the tree. Absolute, or relative to the link file itself.
 *
 * Purely lexical: no directory is required to exist. Used both by the `cwd-map` rung of
 * {@link resolveArea} and by the `AREA_CONTEXT_REQUIRED` details, so the error always lists
 * exactly the directories that would have resolved an area.
 */
export function resolveAreaDirectoryMap(
  options: ResolveOptions = {},
): AreaDirectoryMapping[] {
  const cwd = resolve(options.cwd ?? process.cwd());
  const mappings: AreaDirectoryMapping[] = [];
  // A map declared above the workspace boundary describes another workspace's areas —
  // it must neither resolve an area nor be offered as a way out.
  const boundary = workspaceBoundary(cwd);

  const configAreas = resolveProjectConfigField('areas', cwd);
  if (configAreas && withinWorkspace(boundary, configAreas.file)) {
    // <root>/.orbitmap/config.json → <root>; `"."` is that root.
    const root = dirname(dirname(configAreas.file));
    for (const [dir, area] of Object.entries(configAreas.value)) {
      mappings.push({ area, dir: dir === '.' ? root : resolve(root, dir), from: 'config' });
    }
  }

  const found = options.link !== undefined ? options.link : findLinkFile(cwd);
  if (found?.link.areas && withinWorkspace(boundary, found.file)) {
    const linkDir = dirname(found.file);
    for (const [area, dir] of Object.entries(found.link.areas)) {
      mappings.push({
        area,
        dir: isAbsolute(dir) ? resolve(dir) : resolve(linkDir, dir),
        from: 'link',
      });
    }
  }

  // Stable sort: deeper paths first, config before link on a tie (the committed file is the
  // shared truth; the machine-local one only ever *adds* out-of-tree areas).
  return mappings
    .map((mapping, index) => ({ mapping, index }))
    .sort((a, b) => {
      const depth = b.mapping.dir.length - a.mapping.dir.length;
      return depth !== 0 ? depth : a.index - b.index;
    })
    .map((entry) => entry.mapping);
}

/**
 * Root directory of the workspace this invocation belongs to, or `undefined` when no config
 * file names one.
 *
 * The per-field walk-up (ADR 0002 §2) resolves `workspace` and `area` **independently**, which
 * is right inside one tree — a package that pins only `agent` still inherits the root's
 * `area`. Across trees it is not: a directory whose own `.orbitmap/config.json` says
 * `workspace: "beta"` nested under a checkout whose config says `area: "web"` would resolve
 * to the pair (workspace `beta`, area `web`) — an area that belongs to a *different*
 * workspace, so every command would 404 with `AREA_NOT_FOUND`.
 *
 * The file that names the workspace is therefore the boundary: an area may only be named by
 * that file or by one below it. Nothing changes for a tree where no config sets `workspace` —
 * there is no boundary to cross, and the ladder runs unbounded.
 */
function workspaceBoundary(cwd: string): string | undefined {
  // Either spelling declares the workspace: `workspace_id` is the binding, `workspace` is
  // the legacy slug-only shape (≤ 0.13.0) that has not been upgraded yet. A config that
  // names the workspace only by id must still be a boundary.
  const declared = resolveProjectWorkspaceBinding(cwd);
  // <root>/.orbitmap/config.json → <root>
  return declared ? dirname(dirname(declared.file)) : undefined;
}

/**
 * True when a `.orbitmap/<file>` may speak for the workspace rooted at `boundary` — i.e. it
 * sits at that root or below it. No boundary ⇒ every file qualifies.
 */
function withinWorkspace(boundary: string | undefined, file: string): boolean {
  if (!boundary) return true;
  return isWithin(boundary, dirname(dirname(file)));
}

/** The area whose mapped directory contains `cwd`, if any. */
export function resolveAreaFromCwd(options: ResolveOptions): string | undefined {
  const cwd = resolve(options.cwd ?? process.cwd());
  return resolveAreaDirectoryMap(options).find((mapping) => isWithin(mapping.dir, cwd))?.area;
}

/**
 * The literal `--area` / `ORBITMAP_AREA` value that means "do not narrow at all".
 *
 * Needed because narrowing is a *filter* rather than the ambient context (API 9.0.0):
 * with `ORBITMAP_AREA` exported in a shell, or a `--area` in a wrapper script, there has to
 * be a spelling of "this one command spans the whole workspace" that does not require
 * unsetting an environment variable. `--area all` is that spelling; it clears the explicit
 * narrowing and leaves the rest of the ladder (which only ever supplies the *context* area)
 * untouched.
 */
export const ALL_AREAS = 'all';

/**
 * An area slug together with the rung it came from, plus the full list the caller asked for.
 *
 * `area` is the CONTEXT area — one area, the `X-Orbitmap-Area` header, what a write lands in
 * and what a single-entity read is looked up in.
 *
 * `areas` is the LIST FILTER — every area the caller *explicitly* named, in the order typed
 * (`--area a,b` → `['a','b']`). It is empty unless someone named one: from API 9.0.0 on the
 * `X-Orbitmap-Area` header does not narrow a list, so a directory-derived area must not
 * silently narrow one either. Only the `flag` and `env` rungs (someone typed it) fill it.
 *
 * `allAreas` records an explicit {@link ALL_AREAS}: "I know something set an area, span the
 * workspace anyway".
 */
export interface ResolvedAreaSlug {
  area?: string;
  source?: AreaSource;
  /** Explicitly requested area refs — the `area_id` filter. Empty means "the whole reach". */
  areas: string[];
  /** True when the caller spelled out {@link ALL_AREAS}. */
  allAreas: boolean;
}

/**
 * Split an area reference — one ref, several comma-separated refs, or an array of either —
 * into a list of non-empty refs.
 *
 * Deliberately the same splitting rule the API applies, so `--area a,b`,
 * `ORBITMAP_AREA=a,b` and `area_id=a,b` cannot drift apart.
 */
export function splitAreaRefs(value: string | string[] | undefined | null): string[] {
  if (value === undefined || value === null) return [];

  const refs: string[] = [];
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (trimmed !== '' && !refs.includes(trimmed)) refs.push(trimmed);
    }
  }
  return refs;
}

/**
 * The explicit half of the area ladder: what `--area` / `ORBITMAP_AREA` asked for.
 *
 * Returns the refs (empty when nothing was named or when {@link ALL_AREAS} was), whether
 * `all` was spelled out, and which of the two rungs spoke.
 */
function explicitAreaRefs(options: ResolveOptions): {
  refs: string[];
  allAreas: boolean;
  source?: AreaSource;
} {
  const fromFlag = splitAreaRefs(options.area);
  const fromEnv = fromFlag.length > 0 ? [] : splitAreaRefs(process.env['ORBITMAP_AREA']);
  const refs = fromFlag.length > 0 ? fromFlag : fromEnv;

  if (refs.length === 0) return { refs: [], allAreas: false };

  const source: AreaSource = fromFlag.length > 0 ? 'flag' : 'env';

  if (refs.some((ref) => ref.toLowerCase() === ALL_AREAS)) {
    // `all` is not an area; it is the absence of narrowing. It also does not name a context
    // area, so the lower rungs keep supplying one for writes and single-entity reads.
    return { refs: [], allAreas: true, source };
  }

  return { refs, allAreas: false, source };
}

/**
 * Area resolution (ADR 0002), explicit sources only:
 * `--area` → `ORBITMAP_AREA` → `link.json.area` → nearest `.orbitmap/config.json`
 * **that sets `area`** **[ADR 0002]** → **cwd matched against the `areas` directory map**
 * (schema v2) → global config `area` (deprecated).
 *
 * The project-config rung is per-field (`resolveProjectConfigField`): a nested config that
 * sets only `agent` does not hide an `area` pinned by the repository root.
 *
 * Every file-reading rung is bounded by {@link workspaceBoundary}: the config that names the
 * `workspace` is the furthest ancestor allowed to name the area, because an area named above
 * it belongs to another workspace. The machine-wide `config` rung is left alone —
 * it is already deprecated and warns on use.
 *
 * The `cwd-map` rung is what lets one workspace cover a whole monorepo without a config file
 * in every package: the workspace's `config.json` says which directory is which area, and the
 * current directory picks one (deepest mapping wins — see {@link resolveAreaDirectoryMap}).
 * It sits *below* the `area` field on purpose, so a per-directory marker — a
 * `.orbitmap/config.json` holding nothing but `area`, which is all schema v2 needs to pin one
 * directory — still overrides the map, and every pre-v2 config that pins `area` keeps
 * behaving exactly as it did.
 *
 * The two remaining rungs — the workspace's own `workspace.yml` `default_area` (which
 * sits *between* the project config and the global config) and "workspace has exactly one
 * area → auto-select it" — require reading the workspace tree and therefore live in the
 * local adapter (`createLocalContext`); this function stays synchronous and file-store-free
 * so that cloud mode never touches a workspace file. The `source` lets the adapter tell an
 * explicit request apart from the machine-wide default.
 */
export function resolveArea(options: ResolveOptions = {}): ResolvedAreaSlug {
  const explicit = explicitAreaRefs(options);
  const filter = { areas: explicit.refs, allAreas: explicit.allAreas };

  // One explicit ref is both the filter and the context area.
  // SEVERAL refs name a filter and no context area: there is no single area to put in the
  // `X-Orbitmap-Area` header, and picking one of them silently would be a write landing
  // somewhere the caller did not name. Commands that need one area say so (see
  // `assertSingleArea` in `src/index.ts`).
  if (explicit.refs.length === 1) {
    return { area: explicit.refs[0]!, source: explicit.source!, ...filter };
  }

  if (explicit.refs.length > 1) {
    return { source: explicit.source!, ...filter };
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  // Everything below reads a file, and a file above the workspace boundary names an area of
  // a different workspace. No config sets `workspace` ⇒ no boundary ⇒ unchanged.
  const boundary = workspaceBoundary(cwd);

  const found = options.link !== undefined ? options.link : findLinkFile(cwd);
  if (found?.link.area && withinWorkspace(boundary, found.file)) {
    return { area: found.link.area, source: 'link', ...filter };
  }

  const projectArea = resolveProjectConfigField('area', cwd);
  if (projectArea && withinWorkspace(boundary, projectArea.file)) {
    return { area: projectArea.value, source: 'project-config', ...filter };
  }

  const mapped = resolveAreaFromCwd({ ...options, cwd, link: found });
  if (mapped) return { area: mapped, source: 'cwd-map', ...filter };

  // The machine-wide rung is bounded too, and for the same reason: a slug written once in
  // `~/.orbitmap/config.json` cannot be known to name an area of *this* workspace, and when a
  // project has declared which workspace it is, taking it anyway reproduces that cross-workspace
  // pairing one rung lower. Without a declared workspace it applies unbounded (deprecated, warned).
  const configured = options.config?.area;
  if (configured && !boundary) {
    warnDeprecatedGlobalArea();
    return { area: configured, source: 'config', ...filter };
  }

  return { ...filter };
}

let warnedDeprecatedGlobalArea = false;

/**
 * Warn — once per process — that the deprecated machine-wide `area` rung was used.
 *
 * Deliberately raised from the rung itself rather than from `loadConfig()`: warning on
 * every load would nag users whose global `area` is already shadowed by `ORBITMAP_AREA`, a
 * project config or a `link.json` — i.e. people who have already done what the warning
 * asks — and would fire in local mode, where the rung is usually irrelevant.
 */
function warnDeprecatedGlobalArea(): void {
  if (warnedDeprecatedGlobalArea) return;
  warnedDeprecatedGlobalArea = true;
  console.warn(
    `[orbitmap] The "area" in ${globalConfigReadPath()} is deprecated — move it to ` +
      `${ORBITMAP_DIR}/${CONFIG_FILENAME} in the project it belongs to. Still honoured ` +
      'this version; see docs/adr/0002-project-scoped-config.md.',
  );
}

/** {@link resolveArea} without the rung, for callers that need only the slug. */
export function resolveAreaSlug(options: ResolveOptions = {}): string | undefined {
  return resolveArea(options).area;
}

/**
 * Assert that an area was resolved. Adapters call this after their own last-resort
 * auto-selection; `availableAreas` (when known) is surfaced in the error details.
 *
 * Missing area context is **not** a global error — most of the CLI (missions, intents, the
 * workspace-level document tree) works without one, so `resolveWorkspaceContext` returns
 * `scope: 'workspace'` rather than throwing. Only the operations that genuinely need an area
 * come here, which is why the details carry `mapped_directories`: when an area exists but the
 * current directory is not inside it, the fix is to `cd` into one of the listed directories
 * (or pass `--area`), and the error is the only place that can say which ones those are.
 *
 * `options` scopes that lookup; omitted, it is computed from `process.cwd()` — the right
 * answer for a real invocation, and what lets callers deep in the adapters (which have no
 * `ResolveOptions` of their own) still produce a useful error.
 */
export function requireArea(
  area: string | undefined,
  availableAreas?: string[],
  options?: ResolveOptions,
): string {
  if (area) return area;

  const details: Record<string, unknown> = {};
  if (availableAreas && availableAreas.length > 0) details['available_areas'] = availableAreas;

  const mapped = resolveAreaDirectoryMap(options ?? {});
  if (mapped.length > 0) {
    details['mapped_directories'] = mapped.map(({ area: slug, dir }) => ({ area: slug, dir }));
  }

  throw OrbitMapAPIError.areaContextRequired(
    areaContextMessage(availableAreas, mapped),
    Object.keys(details).length > 0 ? details : undefined,
  );
}

/**
 * The `AREA_CONTEXT_REQUIRED` message, written around the areas of the *current* workspace.
 *
 * "Pass --area <slug>" is only useful to someone who already knows the slugs; the two places
 * that do know them are the workspace itself (`availableAreas`, handed in by the adapter)
 * and the committed `areas` map in `.orbitmap/config.json` (`mapped`). Naming them turns the
 * error into an instruction. Falls back to the generic wording when this invocation can see
 * neither — a bare cloud client outside any project directory.
 */
function areaContextMessage(
  availableAreas: string[] | undefined,
  mapped: AreaDirectoryMapping[],
): string | undefined {
  const slugs = [
    ...new Set([...(availableAreas ?? []), ...mapped.map((entry) => entry.area)]),
  ];
  if (slugs.length === 0) return undefined;

  return (
    `This command needs one area, but this directory maps to none. Areas of this ` +
    `workspace: ${slugs.join(', ')}. ${AREA_CONTEXT_WAYS_OUT}`
  );
}

/** The half of the message that is true whether or not the area slugs are known. */
const AREA_CONTEXT_WAYS_OUT =
  'Pick one with --area <slug>, cd into its directory (listed below when the project ' +
  'config maps them), or use a workspace-wide command — `orbitmap tasks` with no area ' +
  'lists every area, `orbitmap context` shows the whole workspace.';

/**
 * The same "which areas, and how to get into one" advice, for an `AREA_CONTEXT_REQUIRED`
 * that arrived **from the server**.
 *
 * The API answers with its own text ("Pass area_id parameter or set the X-Orbitmap-Area
 * header. Call GET /api/agent/areas…"), which describes the HTTP contract, not the CLI a
 * person is actually holding — passed through verbatim, a cloud user would get a worse
 * message than local mode prints. This is what the cloud adapter wraps it with. Unlike {@link requireArea} it never knows the workspace's full area list (that would
 * cost a request), so it falls back to the ways out alone, which are always actionable.
 */
export function areaContextHint(options?: ResolveOptions): {
  message: string;
  mappedDirectories: Array<{ area: string; dir: string }>;
} {
  const mapped = resolveAreaDirectoryMap(options ?? {});
  return {
    message: areaContextMessage(undefined, mapped) ?? AREA_CONTEXT_WAYS_OUT,
    mappedDirectories: mapped.map(({ area, dir }) => ({ area, dir })),
  };
}

/**
 * Which rung of the workspace-identity ladder produced the slug/uuid — mirrors
 * {@link AreaSource}, minus the rungs that only ever name an area.
 */
export type WorkspaceSource = 'flag' | 'env' | 'project-config' | 'config';

/** A workspace slug/uuid together with the rung it came from. */
export interface ResolvedWorkspaceId {
  workspace?: string;
  source?: WorkspaceSource;
  /**
   * True when the ref is a **legacy slug binding** — it came from a config file's
   * `workspace` field with no `workspace_id` next to it, i.e. the only shape the CLI wrote
   * up to 0.13.0. Such a ref still works (the server heals an unresolvable slug from the
   * key's pinned workspace), and the first successful cloud call upgrades the file to the
   * id shape. Never set for `--workspace-id` / `ORBITMAP_WORKSPACE_ID`: an explicit ref is
   * the caller's business for this invocation only, never something to persist.
   */
  legacy?: boolean;
  /** Absolute path of the config file that supplied a `project-config` ref — the file the
   *  upgrade rewrites. Absent on every other rung. */
  file?: string;
}

/**
 * The workspace binding declared by the project config walk-up, preferring the id.
 *
 * Both spellings are resolved **per field** (ADR 0002 §2) and the nearer file wins; the id
 * wins a tie, which is the normal case — `init` writes `workspace_id` and the `workspace`
 * label into the same file. Since both hits come from one ancestor chain, the deeper
 * directory is the one with the longer path.
 */
export function resolveProjectWorkspaceBinding(cwd: string): WorkspaceBindingHit | undefined {
  const byId = resolveProjectConfigField('workspace_id', cwd);
  const byLabel = resolveProjectConfigField('workspace', cwd);

  if (byId && (!byLabel || byId.file.length >= byLabel.file.length)) {
    return {
      value: byId.value,
      file: byId.file,
      legacy: false,
      // Only when the label sits in the same file: a `workspace` further up belongs to
      // whatever that file declares, and would be the wrong name for this id.
      ...(byLabel && byLabel.file === byId.file ? { label: byLabel.value } : {}),
    };
  }
  if (byLabel) {
    return { value: byLabel.value, label: byLabel.value, file: byLabel.file, legacy: true };
  }
  return undefined;
}

/** What {@link resolveProjectWorkspaceBinding} found. */
export interface WorkspaceBindingHit {
  /** The ref to send as `X-Orbitmap-Workspace`: the uuid, or a legacy slug. */
  value: string;
  /** The `workspace` label from the same file, for messages a human reads. */
  label?: string;
  /** Absolute path of the `.orbitmap/config.json` that declared it. */
  file: string;
  /** True when {@link WorkspaceBindingHit.value} came from the legacy `workspace` field. */
  legacy: boolean;
}

/**
 * Workspace **identity** resolution (schema v2), first match wins:
 * 1. `--workspace-id <slug-or-uuid>` flag
 * 2. `ORBITMAP_WORKSPACE_ID` env var
 * 3. nearest `.orbitmap/config.json` that sets `workspace_id` (the binding) or, when none
 *    does, `workspace` (the legacy slug — see {@link ResolvedWorkspaceId.legacy})
 * 4. global config `workspace_id`, then its legacy `workspace`
 *
 * Strictly separate from {@link resolveWorkspacePath}, which answers a different question —
 * *which directory on this disk* — and keeps its own ladder (`--workspace` →
 * `ORBITMAP_WORKSPACE` → `link.json` → `workspace.yml` → `workspace_path`). A slug is never a
 * path and a path is never a slug: `--workspace <path>` still means local mode and this rung
 * never touches it, `--workspace-id` never implies a mode.
 *
 * Undefined is a normal outcome (an un-migrated cloud project, or local mode, where the
 * workspace is a directory), not an error.
 */
export function resolveWorkspaceId(options: ResolveOptions = {}): ResolvedWorkspaceId {
  const flag = options.workspaceId ?? workspaceIdFlag;
  if (flag) return { workspace: flag, source: 'flag' };

  const env = process.env['ORBITMAP_WORKSPACE_ID'];
  if (env) return { workspace: env, source: 'env' };

  const cwd = resolve(options.cwd ?? process.cwd());
  const declared = resolveProjectWorkspaceBinding(cwd);
  if (declared) {
    return {
      workspace: declared.value,
      source: 'project-config',
      legacy: declared.legacy,
      file: declared.file,
    };
  }

  const globalId = options.config?.workspace_id;
  if (globalId) return { workspace: globalId, source: 'config', legacy: false };

  const configured = options.config?.workspace;
  if (configured) return { workspace: configured, source: 'config', legacy: true };

  return {};
}

/**
 * What the current invocation is scoped to.
 *
 * `'area'` when an area resolved — what area-scoped commands need. `'workspace'` when none
 * did: not an error, just a wider scope (missions, intents and workspace-level documents
 * live there). Commands that cannot work without an area call
 * {@link requireArea} and get `AREA_CONTEXT_REQUIRED`.
 */
export type ContextScope = 'area' | 'workspace';

export interface ResolvedWorkspaceContext {
  mode: OrbitMapMode;
  /** Absolute workspace directory; only resolved in local mode. */
  workspacePath?: string;
  /**
   * Workspace **identity** — slug or uuid, never a path (see {@link resolveWorkspaceId}).
   * Independent of {@link ResolvedWorkspaceContext.workspacePath}; either, both or neither
   * may be set.
   */
  workspace?: string;
  /** Which rung produced {@link ResolvedWorkspaceContext.workspace}. */
  workspaceSource?: WorkspaceSource;
  /** {@link ResolvedWorkspaceId.legacy} — the ref is a slug binding awaiting its upgrade. */
  workspaceLegacy?: boolean;
  /** {@link ResolvedWorkspaceId.file} — the config file the upgrade rewrites. */
  workspaceFile?: string;
  area?: string;
  /** Which rung of the area ladder produced {@link ResolvedWorkspaceContext.area}. */
  areaSource?: AreaSource;
  /**
   * The areas the caller EXPLICITLY named (`--area a,b`, `ORBITMAP_AREA=a,b`) — the list
   * filter, not the context. Empty means "every area the key reaches": since API 9.0.0 a
   * list is narrowed by the `area_id` parameter alone, never by the `X-Orbitmap-Area`
   * header, so {@link ResolvedWorkspaceContext.area} must not leak into one.
   */
  areas: string[];
  /** True when the caller spelled out `--area all` — narrowing explicitly cleared. */
  allAreas: boolean;
  /** `'area'` when an area resolved, `'workspace'` otherwise. Never absent. */
  scope: ContextScope;
  link?: FoundWorkspaceLink;
  config: OrbitMapConfig;
}

/**
 * Full context resolution. Loads the global config when one is not injected.
 * In cloud mode the workspace directory is not resolved (and never throws
 * `WORKSPACE_NOT_FOUND`).
 */
export async function resolveWorkspaceContext(
  options: ResolveOptions = {},
): Promise<ResolvedWorkspaceContext> {
  const config = options.config ?? (await loadConfig());
  const cwd = resolve(options.cwd ?? process.cwd());
  const link = options.link !== undefined ? options.link : findLinkFile(cwd);
  const opts: ResolveOptions = { ...options, cwd, config, link };

  const mode = resolveMode(opts);
  const { area, source: areaSource, areas, allAreas } = resolveArea(opts);
  const {
    workspace,
    source: workspaceSource,
    legacy: workspaceLegacy,
    file: workspaceFile,
  } = resolveWorkspaceId(opts);
  const scope: ContextScope = area ? 'area' : 'workspace';

  const base = {
    mode,
    workspace,
    workspaceSource,
    workspaceLegacy,
    workspaceFile,
    area,
    areaSource,
    areas,
    allAreas,
    scope,
    link,
    config,
  } satisfies ResolvedWorkspaceContext;

  if (mode !== 'local') return base;

  return { ...base, workspacePath: resolveWorkspacePath(opts) };
}
