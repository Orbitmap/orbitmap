/**
 * Which directory holds which area's code — the guessing half of the workspace-first
 * `orbitmap init` (schema v2).
 *
 * A workspace groups several areas, and on this machine each of them is (usually) a
 * directory: either a subdirectory of an umbrella checkout, or the repository the user is
 * standing in. Nothing on the server records that mapping — it is per machine — so `init`
 * has to infer it and then write it down (`config.json` `areas` for in-tree directories,
 * `link.json` `areas` for the rest).
 *
 * Three signals, in decreasing order of confidence, all of them cheap and offline:
 *
 * 1. **`name`** — the directory is literally named after the area slug. Unambiguous.
 * 2. **`git-remote`** — the directory's `origin` remote is the area's `git_url`. The
 *    strongest signal there is (an area *is* a repository in the data model), and the only
 *    one that survives a renamed checkout.
 * 3. **`slugified-name`** — slugifying the directory name yields the slug (`My App` →
 *    `my-app`), i.e. the same rule the server used to make the slug in the first place.
 *
 * The git remote is read from `.git/config` rather than by spawning `git`: the CLI's tests
 * are offline and process-free by policy, a subprocess per candidate directory is the
 * slowest thing `init` could possibly do, and the file format has been stable for two
 * decades. Anything not matched by these three is asked about (or skipped) — never guessed.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

import { slugify } from './adapters/local/store.js';

/** As much of an area as the mapping needs; satisfied by `GET /areas` entries. */
export interface AreaLike {
  slug: string;
  name?: string;
  /** Repository URL recorded on the area, when the provider returns one. */
  git_url?: string | null;
}

/** Which signal produced a directory ↔ area pairing. */
export type AreaMatchKind = 'name' | 'git-remote' | 'slugified-name';

/** One inferred pairing. */
export interface AreaDirectoryMatch<T extends AreaLike = AreaLike> {
  area: T;
  /** Absolute directory. */
  dir: string;
  how: AreaMatchKind;
}

/** Directory names never worth scanning as an area checkout. */
const SKIP_DIRS = new Set([
  'node_modules',
  'vendor',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  'tmp',
  '__pycache__',
]);

/**
 * Immediate subdirectories of `root` that could plausibly be an area checkout — absolute
 * paths, sorted, dot-directories and the usual build/dependency noise removed.
 *
 * Deliberately one level deep: deeper nesting is a real layout but scanning for it turns a
 * setup command into a filesystem crawl, and the manual answer covers it in one line.
 */
export function listCandidateDirectories(root: string): string[] {
  let entries;
  try {
    entries = readdirSync(resolve(root), { withFileTypes: true });
  } catch {
    return [];
  }

  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith('.') && !SKIP_DIRS.has(name.toLowerCase()))
    .sort()
    .map((name) => join(resolve(root), name));
}

/**
 * Comparable form of a git URL: scheme, credentials, the `.git` suffix and the
 * `git@host:path` / `https://host/path` spelling difference all removed, so the two ways of
 * writing the same repository compare equal.
 */
export function normalizeGitUrl(url: string): string {
  let out = url.trim().toLowerCase();
  if (!out) return '';
  out = out.replace(/^git\+/, '');
  out = out.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  out = out.replace(/^[^/@]+@/, '');
  // scp-style `host:org/repo` → `host/org/repo`; a `:port` (digits) is left alone.
  out = out.replace(/^([^/:]+):(?!\d)/, '$1/');
  out = out.replace(/\.git$/, '');
  return out.replace(/\/+$/, '');
}

/**
 * Whether `dir` is a git checkout: a `.git` directory, or the one-line file worktrees and submodules
 * use. An EMPTY `.git` directory is no repository to git either (sandboxes mount one to keep a tool
 * from creating a repository), so it does not count. Read off the filesystem, never by spawning git.
 */
export function isGitCheckout(dir: string): boolean {
  const gitPath = join(resolve(dir), '.git');
  try {
    return statSync(gitPath).isFile() || readdirSync(gitPath).length > 0;
  } catch {
    return false;
  }
}

/**
 * The `origin` remote URL recorded in `dir`'s git config, or `undefined` when `dir` is not a
 * checkout (or has no origin). Handles the `.git`-as-a-file form that worktrees and
 * submodules use.
 */
export function readGitRemoteUrl(dir: string): string | undefined {
  const gitPath = join(resolve(dir), '.git');
  if (!existsSync(gitPath)) return undefined;

  let configFile = join(gitPath, 'config');
  try {
    if (statSync(gitPath).isFile()) {
      const pointer = readFileSync(gitPath, 'utf-8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
      if (!pointer) return undefined;
      configFile = join(isAbsolute(pointer) ? pointer : resolve(dir, pointer), 'config');
    }
    if (!existsSync(configFile)) return undefined;

    const contents = readFileSync(configFile, 'utf-8');
    // Only the `[remote "origin"]` section: any other remote (a fork, a mirror) is a
    // different repository as far as identifying an area goes.
    const section = contents.split(/^\[/m).find((part) => /^remote\s+"origin"\]/.test(part));
    return section?.match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** True when `dir` is the checkout of `area`, by any of the three signals. */
export function matchDirectoryToArea(dir: string, area: AreaLike): AreaMatchKind | undefined {
  const name = basename(resolve(dir));
  if (name === area.slug) return 'name';

  if (area.git_url) {
    const remote = readGitRemoteUrl(dir);
    if (remote && normalizeGitUrl(remote) === normalizeGitUrl(area.git_url)) return 'git-remote';
  }

  if (slugify(name) === area.slug) return 'slugified-name';
  return undefined;
}

/**
 * Match `candidates` against `areas` in order, area by area, never handing one directory to
 * two areas: a hit is removed from the pool immediately, so a `name` hit for one area cannot
 * be stolen by a `slugified-name` hit for another. Shared by `detectAreaDirectories` and
 * `detectUnmatchedDirectories` so the consumption rule is implemented exactly once.
 */
function consumeCandidates<T extends AreaLike>(
  candidates: string[],
  areas: T[],
): { matched: Array<AreaDirectoryMatch<T>>; unmatchedAreas: T[]; remainingDirs: string[] } {
  const remaining = [...candidates];
  const matched: Array<AreaDirectoryMatch<T>> = [];
  const unmatchedAreas: T[] = [];

  for (const area of areas) {
    // The signals are tried in confidence order across *all* remaining candidates, so a
    // weak match on an early directory never beats a strong one further down the list.
    let hit: { dir: string; how: AreaMatchKind } | undefined;
    for (const how of ['name', 'git-remote', 'slugified-name'] as const) {
      const dir = remaining.find((candidate) => matchDirectoryToArea(candidate, area) === how);
      if (dir) {
        hit = { dir, how };
        break;
      }
    }

    if (!hit) {
      unmatchedAreas.push(area);
      continue;
    }
    remaining.splice(remaining.indexOf(hit.dir), 1);
    matched.push({ area, dir: hit.dir, how: hit.how });
  }

  return { matched, unmatchedAreas, remainingDirs: remaining };
}

/**
 * Guess a directory under `root` for each area, and report which areas got none.
 *
 * One directory is never handed to two areas: the candidates are consumed as they match, in
 * area order, so a `name` hit for one area cannot be stolen by a `slugified-name` hit for
 * another.
 */
export function detectAreaDirectories<T extends AreaLike>(
  root: string,
  areas: T[],
  candidates: string[] = listCandidateDirectories(root),
): { matched: Array<AreaDirectoryMatch<T>>; unmatched: T[] } {
  const { matched, unmatchedAreas } = consumeCandidates(candidates, areas);
  return { matched, unmatched: unmatchedAreas };
}

/** One candidate directory that `detectUnmatchedDirectories` could not pair with any area. */
export interface UnmatchedDirectory {
  /** Absolute directory. */
  dir: string;
  /** `basename(dir)` — the directory's own name, e.g. to name a newly created area after. */
  name: string;
}

/**
 * The inverse of `detectAreaDirectories`: given the same `root` and `areas`, which candidate
 * directories matched none of them? Uses the same one-directory-per-area consumption rule, so
 * a directory `detectAreaDirectories` claimed for one area never reappears here.
 *
 * Built for `createMissingAreas`-style callers that create one area per leftover directory —
 * `dir` to read further state from (e.g. `readGitRemoteUrl(dir)` for the new area's
 * `git_url`), `name` to name the area after.
 */
export function detectUnmatchedDirectories<T extends AreaLike>(
  root: string,
  areas: T[],
  candidates: string[] = listCandidateDirectories(root),
): UnmatchedDirectory[] {
  const { remainingDirs } = consumeCandidates(candidates, areas);
  return remainingDirs.map((dir) => ({ dir, name: basename(dir) }));
}

/** The inverse question: standing in `dir`, which of these areas is it? */
export function detectAreaForDirectory<T extends AreaLike>(
  dir: string,
  areas: T[],
): AreaDirectoryMatch<T> | undefined {
  for (const how of ['name', 'git-remote', 'slugified-name'] as const) {
    const area = areas.find((candidate) => matchDirectoryToArea(dir, candidate) === how);
    if (area) return { area, dir: resolve(dir), how };
  }
  return undefined;
}
