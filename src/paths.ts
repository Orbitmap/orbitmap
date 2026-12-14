import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** Name of the per-project OrbitMap directory (`<project>/.orbitmap`). */
export const ORBITMAP_DIR = '.orbitmap';

/**
 * Filename of *both* config files — `<project>/.orbitmap/config.json` (project-scoped,
 * committable) and `~/.orbitmap/config.json` (machine-wide). Same name, different file:
 * telling them apart is the job of {@link globalConfigPaths}, which the project walk-up
 * below uses to skip the global one.
 */
export const CONFIG_FILENAME = 'config.json';

/** Filename of the machine-local secret store (`~/.orbitmap/credentials.json`). */
export const CREDENTIALS_FILENAME = 'credentials.json';

/**
 * Filename of the gitignored, machine-specific link file (`<project>/.orbitmap/link.json`).
 *
 * Duplicated from `workspace-resolve.ts`'s `LINK_FILE` rather than imported: that module
 * sits above this one, and this is a leaf.
 */
const LINK_FILENAME = 'link.json';

/**
 * The one directory holding documents, in **both** modes.
 *
 * Cloud mode: `<project>/.orbitmap/docs/` is the download cache. Local mode: the same
 * `docs/` inside the workspace directory is the domain data itself — and for the usual
 * in-project workspace (`<project>/.orbitmap`) that is literally the same path. Hence one
 * name here rather than one per layer: there is exactly ONE copy of a document on disk,
 * globally, with **no per-area subdirectories** (the data model does not record a
 * document's home area, so the directory tree must not pretend it does).
 */
export const DOCS_DIR = 'docs';

/** Pre-v2 local-workspace name of {@link DOCS_DIR}; migrated away by `LocalStore.migrate()`. */
export const LEGACY_DOCUMENTS_DIR = 'documents';

/** Cache bookkeeping inside {@link DOCS_DIR}; written in cloud mode only. */
export const DOC_CACHE_MANIFEST = '.manifest.json';

/**
 * Where the machine-wide OrbitMap files (`config.json`, `credentials.json`) live.
 *
 * `~/.orbitmap` is the default. `ORBITMAP_CONFIG_HOME` (OrbitMap-specific) and `XDG_CONFIG_HOME` (the general
 * Linux/BSD convention — see the XDG Base Directory spec) let a user relocate it; the CLI
 * still reads the legacy `~/.orbitmap` location when the new one has no file yet, so
 * existing installs keep working without a manual migration step.
 */
export interface OrbitMapHome {
  /** Directory new files are written to. */
  dir: string;
  /** Pre-XDG default (`~/.orbitmap`), read as a fallback when `dir` differs from it. */
  legacyDir: string;
  /**
   * `ORBITMAP_CONFIG_HOME` was set: the user named THE directory, so it is exclusive — reads
   * never fall back to `~/.orbitmap` (another account's/profile's credentials must not leak
   * in). The fallback is a migration aid for the default and XDG locations only.
   */
  explicit?: boolean;
}

let homeCache: { key: string; home: OrbitMapHome } | undefined;

/**
 * The resolved OrbitMap home, memoised.
 *
 * Deliberately a *function*, not a module-level constant: the CLI's own tests (and any
 * embedder) set `ORBITMAP_CONFIG_HOME`/`XDG_CONFIG_HOME` after this module has been
 * imported, and a constant captured at import time would ignore them — and would give
 * `config.ts` and `credentials.ts` two independent, silently diverging copies. The memo is keyed
 * on the inputs, so a later env change is picked up while repeat calls stay free.
 */
export function resolveOrbitMapHome(): OrbitMapHome {
  const override = process.env['ORBITMAP_CONFIG_HOME'] ?? '';
  const xdg = process.env['XDG_CONFIG_HOME'] ?? '';
  const home = homedir();
  const key = `${override}\u0000${xdg}\u0000${home}`;

  if (homeCache?.key === key) return homeCache.home;

  const legacyDir = join(home, ORBITMAP_DIR);
  const dir = override || (xdg ? join(xdg, 'orbitmap') : legacyDir);

  const resolved: OrbitMapHome = { dir, legacyDir, ...(override ? { explicit: true } : {}) };
  homeCache = { key, home: resolved };
  return resolved;
}

/**
 * Path to read `filename` from: the new `home.dir` location if the file exists there,
 * otherwise the legacy `~/.orbitmap` location (which may or may not exist either — callers
 * still need their own existence check). When `home.dir` and `home.legacyDir` are the same
 * (the common case — neither `ORBITMAP_CONFIG_HOME` nor `XDG_CONFIG_HOME` set) this is a
 * no-op and just returns the one path. An explicit `ORBITMAP_CONFIG_HOME` is exclusive: no
 * fallback at all.
 */
export function resolveReadPath(home: OrbitMapHome, filename: string): string {
  const primary = join(home.dir, filename);
  if (home.dir === home.legacyDir || home.explicit || existsSync(primary)) return primary;

  const legacy = join(home.legacyDir, filename);
  return existsSync(legacy) ? legacy : primary;
}

/** Path to write `filename` to: always the new `home.dir` location. */
export function resolveWritePath(home: OrbitMapHome, filename: string): string {
  return join(home.dir, filename);
}

/** Absolute path the global config is read from — the relocated one, or the legacy
 *  `~/.orbitmap/config.json` when the relocated one does not exist yet. */
export function globalConfigReadPath(): string {
  return resolveReadPath(resolveOrbitMapHome(), CONFIG_FILENAME);
}

/** Absolute path the global config is written to — always the current home, which is not
 *  necessarily where {@link globalConfigReadPath} read it from. */
export function globalConfigWritePath(): string {
  return resolveWritePath(resolveOrbitMapHome(), CONFIG_FILENAME);
}

/** Absolute path of the machine-local credential store, wherever the home now is. */
export function credentialsPath(): string {
  return resolveWritePath(resolveOrbitMapHome(), CREDENTIALS_FILENAME);
}

/** Absolute path `credentials.json` is actually read from (the legacy file only in the migration case). */
export function credentialsReadFilePath(): string {
  return resolveReadPath(resolveOrbitMapHome(), CREDENTIALS_FILENAME);
}

/**
 * Every path that is a *global* `config.json` for this machine — the current home and the
 * legacy `~/.orbitmap` one, which is still read as a fallback. The project-config walk-up
 * skips exactly these: same filename, different file, and pulling the global one in as if
 * it were a project's own is the cross-project leak ADR 0002 exists to prevent.
 */
export function globalConfigPaths(): string[] {
  const home = resolveOrbitMapHome();
  const paths = [join(home.dir, CONFIG_FILENAME)];
  if (home.legacyDir !== home.dir) paths.push(join(home.legacyDir, CONFIG_FILENAME));
  return paths;
}

/**
 * Canonical form of `path` for identity comparisons: symlinks resolved where the path
 * exists, and lower-cased on Windows, whose filesystem is case-insensitive (`C:\Users\me`
 * and `c:\users\me` are one directory). A plain `resolve()` string compare normalises
 * neither, so a `$HOME` walk-up guard built on it silently fails.
 */
function canonical(path: string): string {
  let out = resolve(path);
  try {
    out = realpathSync.native(out);
  } catch {
    // Does not exist (yet) — the lexical form is the best we can do, and is enough:
    // a path that does not exist cannot be a config file we would have read anyway.
  }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

/**
 * True when `orbitmapDir` is an OrbitMap *home* rather than a project's `.orbitmap/`.
 *
 * `credentials.json` is the machine-local secret store. The CLI only ever writes it into
 * the resolved home ({@link resolveOrbitMapHome}) and never into a project directory, so
 * finding one next to a `config.json` means that directory is a home — whatever the current
 * `$HOME` happens to say.
 *
 * That distinction cannot be made from the path alone once `$HOME` is not what it was when
 * the home was created: an overridden `HOME`/`USERPROFILE` (CI, `sudo`, a roaming profile,
 * a test harness) leaves the real `~/.orbitmap/config.json` sitting on the walk-up path as
 * an ordinary ancestor directory. Skipping it is always the safe direction — the worst case
 * is that a rung falls through to the next one, never that one project's settings leak into
 * another.
 */
function isOrbitMapHomeDir(orbitmapDir: string): boolean {
  return existsSync(join(orbitmapDir, CREDENTIALS_FILENAME));
}

/**
 * Every existing `<dir>/.orbitmap/config.json` from `startDir` up to the user's home
 * directory, **nearest first** — the same discovery behaviour as git looking for `.git`.
 *
 * This is the single implementation of the project-config walk-up; `project-config.ts`
 * layers per-field resolution on top of it (ADR 0002 §2) and both `config.ts` and
 * `workspace-resolve.ts` go through that, so a fix here applies to every ladder at once.
 *
 * Three invariants keep the global config out of the result:
 *
 * - **Any candidate equal to a {@link globalConfigPaths} entry is skipped.** That is the
 *   real invariant — it holds regardless of where the global config actually lives, so it
 *   also covers `ORBITMAP_CONFIG_HOME`/`XDG_CONFIG_HOME` relocating it somewhere in the
 *   middle of the walk.
 * - **Any candidate sitting next to a `credentials.json` is skipped** — see
 *   {@link isOrbitMapHomeDir}, which catches a home the current `$HOME` no longer names.
 * - **The walk stops at `$HOME`.** Nothing above a user's home is that user's project.
 *   Compared canonically ({@link canonical}) rather than as raw strings, so a symlinked
 *   `$HOME` (`/home/u` → `/data/home/u`) or a Windows case difference does not sail past it.
 *   An exact `===` on `resolve()`d strings fails on both, silently handing the global
 *   config back as if it were a project's own.
 */
export function findProjectConfigFiles(startDir: string = process.cwd()): string[] {
  const found: string[] = [];
  const globals = new Set(globalConfigPaths().map(canonical));
  const homeStop = canonical(homedir());
  const seenFiles = new Set<string>();
  const seenStarts = new Set<string>();

  // Directories whose walk-up still has to run: `startDir` first, then any workspace root a
  // `link.json` back-pointer found along the way names (see the doc comment above).
  const queue: string[] = [resolve(startDir)];

  while (queue.length > 0) {
    const start = queue.shift() as string;
    if (seenStarts.has(canonical(start))) continue;
    seenStarts.add(canonical(start));

    let dir = start;
    for (;;) {
      const orbitmapDir = join(dir, ORBITMAP_DIR);
      const candidate = join(orbitmapDir, CONFIG_FILENAME);
      if (
        existsSync(candidate) &&
        !globals.has(canonical(candidate)) &&
        !isOrbitMapHomeDir(orbitmapDir)
      ) {
        const key = canonical(candidate);
        if (!seenFiles.has(key)) {
          seenFiles.add(key);
          found.push(candidate);
        }
      }

      // An out-of-tree area cannot reach its workspace root by walking up; its machine-local
      // `link.json` says where the root is, so the walk hops there and continues rather than
      // ending with `agent`/`mode`/`workspace` unresolved.
      const pointer = workspacePointer(orbitmapDir);
      if (pointer && !seenStarts.has(canonical(pointer))) queue.push(pointer);

      if (canonical(dir) === homeStop) break;

      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  return found;
}

/**
 * The nearest directory at or above `startDir` that owns an `.orbitmap/` — the project (or
 * workspace) root the doc cache and the `.gitignore` entries belong to. `undefined` when the
 * walk finds none.
 *
 * The same walk and the same guards as {@link findProjectConfigFiles}, for the same reasons:
 * an OrbitMap *home* is never a project (a relocated or mis-`$HOME`-ed `~/.orbitmap` sits on
 * the walk path as an ordinary ancestor), and nothing above the user's home is that user's
 * project. Only the *directory* is required to exist here — a project that has never had a
 * `config.json` still owns its `.orbitmap/link.json` or `.orbitmap/docs/`.
 *
 * Resolving the root this way, rather than joining `.orbitmap/docs` onto `process.cwd()`,
 * keeps a command from scattering a fresh copy of every document into every subdirectory it
 * happens to run from.
 *
 * **One workspace = one directory = one `.orbitmap`.** The walk is not a search for any
 * `.orbitmap` that happens to look like a workspace: it stops at the first ancestor that
 * declares one ({@link declaresWorkspace}) and returns it, or follows an explicit
 * back-pointer ({@link workspacePointer}) when the area lives outside the tree. Climbing
 * past the first declaration would hand the deepest directory to the *furthest* ancestor
 * declaring a workspace — by construction not its owner — so two workspaces side by side
 * under a third would pool their documents into the outermost one's flat `<slug>.md`
 * namespace and overwrite each other.
 */
export function findProjectOrbitMapDir(
  startDir: string = process.cwd(),
): string | undefined {
  const globals = new Set(globalConfigPaths().map(canonical));
  const homeStop = canonical(homedir());

  let nearest: string | undefined;

  let dir = resolve(startDir);
  for (;;) {
    const orbitmapDir = join(dir, ORBITMAP_DIR);
    if (
      existsSync(orbitmapDir) &&
      !isOrbitMapHomeDir(orbitmapDir) &&
      !globals.has(canonical(join(orbitmapDir, CONFIG_FILENAME)))
    ) {
      nearest ??= dir;

      // A back-pointer wins outright: this directory has been told, in writing, where its
      // workspace lives, so there is nothing left to search for.
      const pointer = workspacePointer(orbitmapDir);
      if (pointer) return pointer;

      // The FIRST declaring config is the owner. Climbing further would hand `startDir`
      // to whichever unrelated ancestor happens to declare a workspace too — by
      // definition not the one that owns it.
      if (declaresWorkspace(orbitmapDir)) return dir;
    }

    if (canonical(dir) === homeStop) break;

    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return nearest;
}

/** Parse a JSON file into a plain object, or `undefined` when it is missing/unreadable. */
function readJsonObject(file: string): Record<string, unknown> | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    return raw as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * The workspace **directory** this `.orbitmap/` points at, when it points at one elsewhere.
 *
 * An area directory living outside the workspace tree cannot reach the workspace root by
 * walking up — there is nothing above it but unrelated directories. `init` therefore writes
 * `{"workspace": "<path>"}` into that area's own machine-local `link.json` (the same field,
 * the same meaning, as in local mode: *where* the workspace is). Following it is what keeps
 * such an area sharing the one global `docs/` instead of quietly starting a second copy.
 *
 * Accepts either the workspace root or its `.orbitmap/` directory — `resolveWorkspacePath`
 * hands back the latter for a `workspace.yml`-marked local workspace, so both spellings of
 * "the workspace is over there" exist in the wild, and both must mean the same directory
 * here. Relative paths resolve against the link file, exactly as in `resolveWorkspacePath`.
 */
function workspacePointer(orbitmapDir: string): string | undefined {
  const link = readJsonObject(join(orbitmapDir, LINK_FILENAME));
  const target = link?.['workspace'];
  if (typeof target !== 'string' || !target) return undefined;

  const resolved = resolve(orbitmapDir, target);
  return basename(resolved) === ORBITMAP_DIR ? dirname(resolved) : resolved;
}

/**
 * Does this `.orbitmap/` belong to a *workspace* root rather than an area directory?
 *
 * The distinction is **location**, not identity. An out-of-tree area marker also carries a
 * `workspace` field, because it needs the slug for the `X-Orbitmap-Workspace` header and has
 * no root config to inherit it from — but naming your workspace is not the same as being its
 * root, and reading it as one would give that directory its own second copy of every document.
 * A file that pins an `area` is a marker, full stop; a root is what maps `areas` (or names a
 * workspace without claiming to be an area). Read directly rather than through
 * `project-config.ts`, which sits above this module.
 *
 * `link.json` is deliberately *not* enough on its own: its `workspace` field is a pointer at
 * a workspace somewhere else (see {@link workspacePointer}) — the opposite of being one. Only
 * its `areas` map, which lists the out-of-tree areas *of this workspace*, marks a root.
 */
function declaresWorkspace(orbitmapDir: string): boolean {
  const link = readJsonObject(join(orbitmapDir, LINK_FILENAME));
  if (isPlainObject(link?.['areas'])) return true;

  const raw = readJsonObject(join(orbitmapDir, CONFIG_FILENAME));
  if (!raw) return false;
  if (isPlainObject(raw['areas'])) return true;
  // `typeof null === 'object'` would make `"areas": null` a workspace root; hence the
  // explicit shape check above and the `area`-marker exclusion here.
  //
  // Either spelling of the binding counts: `workspace_id` is what a config
  // written from 0.14.0 on is bound by, and the `workspace` slug beside it is a label. A
  // workspace whose slug is missing would otherwise leave a root the CLI stops recognising.
  if (typeof raw['area'] === 'string') return false;

  return typeof raw['workspace_id'] === 'string' || typeof raw['workspace'] === 'string';
}

/** A non-null, non-array object — what an `areas` map has to be to mean anything. */
function isPlainObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Per-field walk-up: hand each project config file, nearest first, to `read` and return the
 * first defined value together with the file it came from.
 *
 * "Nearest file that *sets this field* wins" — not "nearest file wins for everything".
 * A monorepo package can set `agent` in its own `.orbitmap/config.json` and still inherit
 * `mode`/`area` from the repository root, which is the per-field layering ADR 0002 §2
 * promises (the `npm`/`git config` model).
 */
export function resolveProjectField<T>(
  startDir: string,
  read: (file: string) => T | undefined,
): { value: T; file: string } | undefined {
  for (const file of findProjectConfigFiles(startDir)) {
    const value = read(file);
    if (value !== undefined) return { value, file };
  }
  return undefined;
}
