/**
 * `orbitmap scan` — the first-proposal read budget as ONE offline command.
 *
 * In default permission mode every shell command an agent runs prompts the user, so the
 * "read the repository before proposing" step would cost six to ten popups: a `cat` for
 * CLAUDE.md, another for README, four `git` calls, a `ls docs/`… `scan` runs that whole
 * budget itself and prints one digest, so the first minute costs a single prompt (none on
 * Claude Code, where `init` allowlists `Bash(orbitmap *)`).
 *
 * The budget is fixed and bounded on purpose — an agent must be able to read the output in
 * full, and the command must stay under a second on a normal repository:
 *
 * 1. the CLAUDE.md chain (cwd, then parents up to the workspace root; child repositories in
 *    an umbrella checkout), 400 lines each,
 * 2. README, 200 lines,
 * 3. git status / log -30 / branches -10 / stashes -5, per repository,
 * 4. the package manifest's name and dependency keys,
 * 5. the three most relevant loose markdown notes (keyword hits × recency), 150 lines each,
 * 6. a verdict line — `Nothing to read here.` is the hand-over signal to the fallback
 *    onboarding path, `Scan complete.` otherwise.
 *
 * **This command is the documented exception to the CLI's process-free preference.** git
 * status, log, branches and stashes have no file equivalent, so `git` is spawned for them —
 * `spawnSync` with an explicit `cwd`, a short timeout and no shell; a non-zero exit means
 * "not a repository", never an error. Everything else is read from disk, including the
 * remote (`.git/config`, the way `area-directories.ts` reads it).
 *
 * Nothing here talks to the network, to the OrbitMap API, or to `~/.claude`.
 */

import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { isGitCheckout, listCandidateDirectories, readGitRemoteUrl } from '../area-directories.js';
import { CONFIG_FILENAME, ORBITMAP_DIR, globalConfigPaths } from '../paths.js';
import { formatOutput, printError } from '../output.js';

/** Line caps per section — the budget, in one place. */
const CLAUDE_MD_LINES = 400;
const README_LINES = 200;
const NOTE_LINES = 150;

/** How many child repositories of an umbrella checkout are read. */
const MAX_CHILD_REPOS = 5;

/** Notes: how many are printed, and the caps that keep the scoring cheap. */
const TOP_NOTES = 3;
const NOTE_MAX_FILE_LINES = 2000;
/** Only this many keyword-matching notes get a `git log` date; the rest cannot win anyway. */
const MAX_DATED_NOTES = 25;

/** Every `git` call is bounded — a hung git must not hang the digest. */
const GIT_TIMEOUT_MS = 5000;

/** Recency weights (days since the file's last change → multiplier). */
const RECENT_DAYS = 30;
const STALE_DAYS = 180;

/**
 * What makes a loose markdown file a *note* worth reading: planning vocabulary. Matched at a
 * word boundary with any suffix (`\w*`), so `plans`, `planning`, `tasks` and `releases`
 * count while `explanation` does not.
 */
const NOTE_KEYWORDS = [
  'plan',
  'todo',
  'roadmap',
  'backlog',
  'spec',
  'handoff',
  'decision',
  'adr',
  'proposal',
  'story',
  'epic',
  'issue',
  'bug',
  'task',
  'feature',
  'milestone',
  'sprint',
  'release',
];

/** Markdown filenames that are never notes, however many keywords they contain. */
const NOTE_EXCLUDED = /^(changelog|license)/i;

/** Path segments never scanned, mirroring `area-directories.ts`'s SKIP_DIRS reasoning. */
const NEVER_SCAN = new Set(['node_modules', 'vendor', '.claude']);

/** One file the digest carries, already capped. */
export interface ScanDocument {
  /** Path relative to the scan root, POSIX-separated (`../CLAUDE.md` for a parent's). */
  path: string;
  /** Total lines the file has on disk. */
  lines: number;
  /** True when `content` stops short of `lines`. */
  truncated: boolean;
  /** The first N lines, joined. */
  content: string;
}

/** A scored note: {@link ScanDocument} plus why it was picked. */
export interface ScanNote extends ScanDocument {
  /** Keyword occurrences in the whole file. */
  hits: number;
  /** Recency multiplier: 1 (≤30 days), 0.5 (≤180), 0.25 (older). */
  weight: number;
  /** `hits × weight`, the ranking key. */
  score: number;
}

/** One repository's git state. A `null` field means the command could not be run. */
export interface ScanGit {
  /** Repository directory relative to the scan root (`.` for the root itself). */
  path: string;
  /** `origin` from `.git/config`, read as a file — never `git remote -v`. */
  remote: string | null;
  status: string | null;
  log: string | null;
  branches: string | null;
  stashes: string | null;
}

/** A package manifest, reduced to the two things a proposal needs. */
export interface ScanStack {
  /** Manifest path relative to the scan root. */
  path: string;
  /** The declared package name, when the manifest has one. */
  name: string | null;
  /** Dependency names only — never versions. */
  dependencies: string[];
}

/** The whole digest. `--json` prints exactly this object. */
export interface ScanResult {
  /** Absolute directory the scan ran in. */
  root: string;
  /** True when the root is an umbrella checkout (no `.git` of its own, `.git` in a child). */
  umbrella: boolean;
  /** Child repositories read, relative to the root; empty unless `umbrella`. */
  children: string[];
  claude_md: ScanDocument[];
  readme: ScanDocument | null;
  git: ScanGit[];
  stack: ScanStack[];
  notes: ScanNote[];
  /**
   * `'nothing-to-read'` is the hand-over signal to the fallback onboarding path: no
   * substantial document, no commit and no package manifest. A `.git` directory on its own
   * is not a signal — see the verdict block in {@link buildScan}.
   */
  verdict: 'nothing-to-read' | 'scan-complete';
  /** The exact line the human output ends with. */
  verdict_line: string;
}

export interface ScanOptions {
  json: boolean;
  /**
   * Directory to scan. Not a CLI flag — the command always scans the current directory; this
   * is the seam the tests use to point it at a fixture tree instead of the real repository.
   */
  cwd?: string;
}

/** `relative()` in the digest's own spelling: POSIX separators, `.` for the root itself. */
function relativePath(root: string, target: string): string {
  const rel = relative(root, target);
  return rel === '' ? '.' : rel.split(sep).join('/');
}

/** File contents, or `undefined` when the path is missing, a directory, or unreadable. */
function readTextFile(file: string): string | undefined {
  try {
    if (!statSync(file).isFile()) return undefined;
    return readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
}

/** Split into lines without the phantom empty line a trailing newline produces. */
function toLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Read `file` capped at `maxLines`, or `undefined` when it cannot be read. */
function toDocument(root: string, file: string, maxLines: number): ScanDocument | undefined {
  const text = readTextFile(file);
  if (text === undefined) return undefined;
  const lines = toLines(text);
  const kept = lines.slice(0, maxLines);
  return {
    path: relativePath(root, file),
    lines: lines.length,
    truncated: lines.length > kept.length,
    content: kept.join('\n'),
  };
}

/** A plain JSON object from `file`, or `undefined` when it is missing or not one. */
function readJsonObject(file: string): Record<string, unknown> | undefined {
  const text = readTextFile(file);
  if (text === undefined) return undefined;
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    return raw as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** True when any segment of `dir` is one we never read from (`.claude` above all). */
function isNeverScanned(dir: string): boolean {
  return resolve(dir)
    .split(sep)
    .some((segment) => NEVER_SCAN.has(segment));
}

/**
 * The workspace root at or above `start`: the nearest `.orbitmap/config.json` that declares
 * a `workspace` or a `mode`. The machine-wide config (`~/.orbitmap/config.json`) is skipped —
 * same filename, different file, and treating it as a root would walk the CLAUDE.md chain up
 * through the user's home directory (`paths.ts` skips it for the same reason).
 */
export function findScanWorkspaceRoot(start: string): string | undefined {
  const globals = new Set(globalConfigPaths().map((path) => resolve(path)));

  let dir = resolve(start);
  for (;;) {
    const file = join(dir, ORBITMAP_DIR, CONFIG_FILENAME);
    if (!globals.has(resolve(file))) {
      const config = readJsonObject(file);
      if (config && (typeof config['workspace'] === 'string' || typeof config['mode'] === 'string')) {
        return dir;
      }
    }

    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The child repositories of an umbrella checkout — immediate subdirectories that are
 * checkouts themselves, capped at {@link MAX_CHILD_REPOS}. Empty when the root is itself a
 * repository: a repo with submodules is one project, not an umbrella.
 */
export function findChildRepositories(root: string): string[] {
  if (isGitCheckout(root)) return [];
  // Recency decides WHICH repositories make the cap: an umbrella with more children than
  // the cap should show the repositories being worked on, not the first five alphabetically.
  // It must not decide the ORDER of what is shown — commit times have one-second resolution,
  // so repositories created moments apart would swap places from one run to the next. The
  // selected few are therefore returned sorted by path (equal timestamps tie-break by path too).
  return listCandidateDirectories(root)
    .filter((dir) => isGitCheckout(dir) && !isNeverScanned(dir))
    .map((dir) => ({ dir, ts: Number(git(dir, ['log', '-1', '--format=%ct']) ?? 0) }))
    .sort((a, b) => b.ts - a.ts || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))
    .slice(0, MAX_CHILD_REPOS)
    .map((entry) => entry.dir)
    .sort();
}

/** Run one `git` subcommand in `dir`; `null` when git is missing, slow or says "not a repo". */
function git(dir: string, args: string[]): string | null {
  try {
    const result = spawnSync('git', args, {
      cwd: dir,
      encoding: 'utf-8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
    return result.stdout.replace(/\s+$/, '');
  } catch {
    return null;
  }
}

/** The first `max` lines of a git command's output — `| head -N` without a shell. */
function headLines(output: string | null, max: number): string | null {
  if (output === null) return null;
  return toLines(output).slice(0, max).join('\n');
}

/** The four git reads plus the remote, for one repository. */
function scanGit(root: string, dir: string): ScanGit {
  return {
    path: relativePath(root, dir),
    remote: readGitRemoteUrl(dir) ?? null,
    status: git(dir, ['status', '--short']),
    log: git(dir, ['log', '--oneline', '-30']),
    branches: headLines(git(dir, ['branch', '-a', '--sort=-committerdate']), 10),
    stashes: headLines(git(dir, ['stash', 'list']), 5),
  };
}

/** Dependency names, deduplicated, order preserved. */
function dependencyKeys(manifest: Record<string, unknown>, fields: string[]): string[] {
  const names: string[] = [];
  for (const field of fields) {
    const block = manifest[field];
    if (typeof block !== 'object' || block === null || Array.isArray(block)) continue;
    for (const name of Object.keys(block)) {
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

/**
 * `line` with its quoted strings removed, so a `]` *inside* a requirement (`"mcp[cli]"`)
 * cannot be mistaken for the end of the array that holds it.
 */
function outsideStrings(line: string): string {
  return line.replace(/(["'])(?:\\.|(?!\1).)*\1/g, '');
}

/** `mcp[cli]>=1.2` → `mcp`: the distribution name, without extras, markers or versions. */
function pythonDependencyName(requirement: string): string | undefined {
  const name = requirement.trim().split(/[[<>=!~;(\s]/)[0];
  return name ? name.trim() : undefined;
}

/**
 * Best-effort `pyproject.toml` reading: the project name, PEP 621 `dependencies` /
 * `optional-dependencies`, and Poetry's `[tool.poetry…dependencies]` tables.
 *
 * A line scanner rather than a TOML parser on purpose — `scan` must not add a dependency to
 * the CLI, and the digest needs names, not a faithful parse. Anything exotic simply yields
 * fewer names; it never throws.
 */
export function parsePyprojectToml(text: string): { name: string | null; dependencies: string[] } {
  let name: string | null = null;
  const dependencies: string[] = [];
  const add = (value: string | undefined): void => {
    if (value && !dependencies.includes(value)) dependencies.push(value);
  };

  let section = '';
  let collecting = false;

  for (const line of toLines(text)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const header = trimmed.match(/^\[+([^\]]+)\]+$/);
    if (header) {
      section = (header[1] ?? '').trim();
      collecting = false;
      continue;
    }

    if (collecting) {
      for (const quoted of trimmed.matchAll(/["']([^"']+)["']/g)) add(pythonDependencyName(quoted[1] ?? ''));
      if (outsideStrings(trimmed).includes(']')) collecting = false;
      continue;
    }

    if ((section === 'project' || section === 'tool.poetry') && name === null) {
      const found = trimmed.match(/^name\s*=\s*["']([^"']+)["']/);
      if (found) name = found[1] ?? null;
    }

    // An array of requirement strings: `dependencies = [...]`, and every array inside an
    // optional-dependencies / dependency-groups table.
    const isArrayField =
      /^dependencies\s*=\s*\[/.test(trimmed) ||
      (/(optional-dependencies|dependency-groups)$/.test(section) && /^[^=]+=\s*\[/.test(trimmed));
    if (isArrayField) {
      for (const quoted of trimmed.matchAll(/["']([^"']+)["']/g)) add(pythonDependencyName(quoted[1] ?? ''));
      collecting = !outsideStrings(trimmed).includes(']');
      continue;
    }

    // Poetry's table form: `httpx = "^0.27"` under `[tool.poetry.dependencies]`.
    if (/^tool\.poetry(\..*)?\.dependencies$/.test(section)) {
      const key = trimmed.match(/^([A-Za-z0-9_.\-]+)\s*=/);
      if (key) add(key[1]);
    }
  }

  return { name, dependencies };
}

/** The manifests present at `root`, each reduced to name + dependency names. */
function scanStack(root: string): ScanStack[] {
  const stack: ScanStack[] = [];

  const npm = readJsonObject(join(root, 'package.json'));
  if (npm) {
    stack.push({
      path: 'package.json',
      name: typeof npm['name'] === 'string' ? npm['name'] : null,
      dependencies: dependencyKeys(npm, [
        'dependencies',
        'devDependencies',
        'peerDependencies',
        'optionalDependencies',
      ]),
    });
  }

  const composer = readJsonObject(join(root, 'composer.json'));
  if (composer) {
    stack.push({
      path: 'composer.json',
      name: typeof composer['name'] === 'string' ? composer['name'] : null,
      dependencies: dependencyKeys(composer, ['require', 'require-dev']),
    });
  }

  const pyproject = readTextFile(join(root, 'pyproject.toml'));
  if (pyproject !== undefined) {
    stack.push({ path: 'pyproject.toml', ...parsePyprojectToml(pyproject) });
  }

  return stack;
}

/** Markdown files at `root` and one level into `docs/`, minus the never-a-note ones. */
function noteCandidates(root: string): string[] {
  const files: string[] = [];

  for (const dir of [root, join(root, 'docs')]) {
    if (isNeverScanned(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      if (NOTE_EXCLUDED.test(entry.name)) continue;
      files.push(join(dir, entry.name));
    }
  }

  return files.sort();
}

/** How many planning keywords `text` contains. */
export function countNoteKeywords(text: string): number {
  const pattern = new RegExp(`\\b(?:${NOTE_KEYWORDS.join('|')})\\w*`, 'gi');
  return [...text.matchAll(pattern)].length;
}

/** Recency multiplier for a last-changed timestamp in milliseconds. */
export function recencyWeight(changedAtMs: number, now: number = Date.now()): number {
  const days = (now - changedAtMs) / 86_400_000;
  if (days <= RECENT_DAYS) return 1;
  if (days <= STALE_DAYS) return 0.5;
  return 0.25;
}

/**
 * When `file` last changed: its last commit date when git tracks it, its mtime otherwise.
 *
 * A committed file's mtime is the checkout date — the same for every file in a fresh clone —
 * so the commit date is the only recency signal that survives cloning. An untracked file has
 * no commit, and there the mtime is exactly right.
 */
function lastChangedMs(repo: string | undefined, file: string): number {
  if (repo) {
    const committed = git(repo, ['log', '-1', '--format=%ct', '--', relative(repo, file)]);
    const seconds = Number.parseInt((committed ?? '').trim(), 10);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  }
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * The top three notes by `keyword hits × recency`.
 *
 * `alreadyRead` holds the files the digest already prints in full (the CLAUDE.md chain, the
 * README): re-printing them as "notes" would spend the whole notes budget on text that is
 * already in the output, and on a typical repository they would take all three slots.
 *
 * Only keyword-matching files get a date, and at most {@link MAX_DATED_NOTES} of them: a
 * zero-hit file scores zero whatever its age, so it can never place.
 */
function scanNotes(root: string, alreadyRead: Set<string>, now: number): ScanNote[] {
  const repo = isGitCheckout(root) ? root : undefined;

  const scored: Array<{ file: string; hits: number; lines: string[] }> = [];
  for (const file of noteCandidates(root)) {
    if (alreadyRead.has(resolve(file))) continue;
    const text = readTextFile(file);
    if (text === undefined) continue;
    const lines = toLines(text);
    if (lines.length > NOTE_MAX_FILE_LINES) continue;
    const hits = countNoteKeywords(text);
    if (hits === 0) continue;
    scored.push({ file, hits, lines });
  }

  return scored
    .sort((a, b) => b.hits - a.hits || a.file.localeCompare(b.file))
    .slice(0, MAX_DATED_NOTES)
    .map((entry) => {
      const weight = recencyWeight(lastChangedMs(repo, entry.file), now);
      const kept = entry.lines.slice(0, NOTE_LINES);
      return {
        path: relativePath(root, entry.file),
        lines: entry.lines.length,
        truncated: entry.lines.length > kept.length,
        content: kept.join('\n'),
        hits: entry.hits,
        weight,
        score: Math.round(entry.hits * weight * 100) / 100,
      };
    })
    .sort((a, b) => b.score - a.score || b.hits - a.hits || a.path.localeCompare(b.path))
    .slice(0, TOP_NOTES);
}

/**
 * Is this document more than a build-commands section? The hand-over heuristic:
 * fewer than 15 non-blank lines, or nothing but headings and fenced code, means
 * there is nothing here to propose from.
 */
export function isSubstantialDocument(content: string): boolean {
  const lines = toLines(content);
  if (lines.filter((line) => line.trim() !== '').length < 15) return false;

  let fenced = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (/^(```|~~~)/.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || trimmed.startsWith('#')) continue;
    return true;
  }
  return false;
}

/**
 * The marker-delimited block `orbitmap init` / `setup-agent` write into `CLAUDE.md` /
 * `AGENTS.md`.
 *
 * Spelled out here rather than imported from `src/agent-instructions.ts`: that module is
 * ~1700 lines of skill bodies held as string constants, and `scan` is a per-invocation CLI
 * command whose whole point is to stay cheap and offline. The canonical spelling of the two
 * markers lives there (`MARKER_START_PREFIX`, `MARKER_END`) — a change to either belongs in
 * both places. The prefix is matched without the version, exactly as `writeBlock` does, so
 * every generation of installed block is recognised; the `$` alternative covers a block cut
 * in half by the {@link CLAUDE_MD_LINES} cap.
 */
const ORBITMAP_BLOCK = /<!-- ORBITMAP_START[\s\S]*?(?:<!-- ORBITMAP_END -->|$)/g;

/**
 * `content` with OrbitMap's own instruction block removed.
 *
 * The block is ~16 non-blank lines of prose, so a `CLAUDE.md` holding nothing else reads as
 * a substantial document to {@link isSubstantialDocument} — and the CLI would then be
 * treating what it wrote itself as the project's own documentation. Nothing OrbitMap
 * installed says anything about what this repository is for, so it is not evidence.
 */
export function withoutOrbitMapBlock(content: string): string {
  return content.replace(ORBITMAP_BLOCK, '');
}

/** The README at `root`, whatever case it is spelled in. */
function findReadme(root: string): string | undefined {
  try {
    const entry = readdirSync(root, { withFileTypes: true }).find(
      (candidate) => candidate.isFile() && /^readme\.md$/i.test(candidate.name),
    );
    return entry ? join(root, entry.name) : undefined;
  } catch {
    return undefined;
  }
}

/** Run the whole budget against `cwd` and return the digest. Pure: prints nothing. */
export function buildScan(cwd: string = process.cwd(), now: number = Date.now()): ScanResult {
  const root = resolve(cwd);
  const children = findChildRepositories(root);
  const umbrella = children.length > 0;

  // 1. CLAUDE.md — cwd first, then parents up to the workspace root, then (umbrella only)
  //    each child repository's. Never anything inside a `.claude` directory.
  const stop = findScanWorkspaceRoot(root);
  const home = resolve(homedir());
  const claudeDirs: string[] = [];
  let dir = root;
  for (;;) {
    // No workspace root above: stop before the home directory. `~/CLAUDE.md` is a personal
    // file, not product context, and a scan run from a scratch folder must never quote it.
    if (!stop && dir === home) break;
    claudeDirs.push(dir);
    if (stop && dir === stop) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  claudeDirs.push(...children);

  const claudeMd: ScanDocument[] = [];
  const alreadyRead = new Set<string>();
  for (const candidate of claudeDirs) {
    if (isNeverScanned(candidate)) continue;
    const file = join(candidate, 'CLAUDE.md');
    const document = toDocument(root, file, CLAUDE_MD_LINES);
    if (!document) continue;
    claudeMd.push(document);
    alreadyRead.add(resolve(file));
  }

  // 2. README, root only — a child repository's README is one `cat` away once the agent
  //    knows which child matters, and four of them would blow the budget.
  const readmeFile = findReadme(root);
  const readme = readmeFile ? (toDocument(root, readmeFile, README_LINES) ?? null) : null;
  if (readmeFile && readme) alreadyRead.add(resolve(readmeFile));

  // 3. Git — the root repository, or every child repository of an umbrella.
  const repositories = umbrella ? children : isGitCheckout(root) ? [root] : [];
  const gitBlocks = repositories.map((repository) => scanGit(root, repository));

  const result: ScanResult = {
    root,
    umbrella,
    children: children.map((child) => relativePath(root, child)),
    claude_md: claudeMd,
    readme,
    git: gitBlocks,
    stack: scanStack(root),
    notes: scanNotes(root, alreadyRead, now),
    verdict: 'scan-complete',
    verdict_line: 'Scan complete.',
  };

  // 6. Verdict — the hand-over rule, consumed by the fallback onboarding path.
  //
  // SUBSTANCE, NOT PRESENCE. A rule of `gitBlocks.length === 0 && !hasReadableDoc` would
  // read any `.git` directory as "something to read": a folder someone had only run
  // `git init` in would come back `scan-complete`, the server would never seed the fallback
  // demo, and the account would finish onboarding with zero missions and zero intents. An
  // initialised repository with no commits is exactly the "too little to read" case
  // the fallback exists for.
  //
  // Three signals, any ONE of which means there is something here to propose from:
  //   1. a substantial CLAUDE.md or README — minus OrbitMap's own block, which the CLI
  //      wrote itself and which says nothing about this project,
  //   2. at least one commit — `git log --oneline -30` exits non-zero in a repository with
  //      no commits, so `scanGit` stores `null`: that is the tell, not the `.git` directory,
  //   3. a detected stack — a package manifest is a project even before its first commit.
  //
  // None of the three → `nothing-to-read`. A repository WITH commits but no documents still
  // reads `scan-complete` (the regular proposal path), which is the regression this rule must not
  // cause. A null `log` cannot distinguish "no commits" from "git would not run at all", and
  // this treats both as no history: the cost of the second is a demo prepared alongside a
  // real area on an otherwise-empty workspace, against the cost of the first, which is the
  // dead-end onboarding above.
  const hasReadableDoc = [...claudeMd, ...(readme ? [readme] : [])].some((document) =>
    isSubstantialDocument(withoutOrbitMapBlock(document.content)),
  );
  const hasCommits = gitBlocks.some((block) => (block.log ?? '').trim() !== '');
  const hasStack = result.stack.length > 0;
  if (!hasReadableDoc && !hasCommits && !hasStack) {
    result.verdict = 'nothing-to-read';
    result.verdict_line = 'Nothing to read here.';
  }

  return result;
}

/** A document with its heading, as printed. */
function documentLines(document: ScanDocument, extra = ''): string[] {
  // Counted on the printed text, not via `toLines` — a blank final line is still a line
  // that was printed, and reporting "first 199 of 759" for a 200-line cap reads as a bug.
  const printed = document.content === '' ? 0 : document.content.split('\n').length;
  const shown = document.truncated
    ? `first ${printed} of ${document.lines} lines`
    : `${document.lines} lines`;
  return [`----- ${document.path} (${shown}${extra}) -----`, '', document.content];
}

/** `status:` / `recent commits:` … with the command's output indented under it. */
function gitFieldLines(label: string, value: string | null, whenEmpty: string): string[] {
  if (value === null) return [`${label}: (unavailable)`];
  if (value.trim() === '') return [`${label}: ${whenEmpty}`];
  return [`${label}:`, ...toLines(value).map((line) => `  ${line}`)];
}

/** One repository's git block. */
function gitBlockLines(block: ScanGit): string[] {
  return [
    `----- ${block.path}${block.remote ? ` (origin: ${block.remote})` : ''} -----`,
    '',
    ...gitFieldLines('status', block.status, 'clean'),
    '',
    ...gitFieldLines('recent commits', block.log, 'none'),
    '',
    ...gitFieldLines('branches', block.branches, 'none'),
    '',
    ...gitFieldLines('stashes', block.stashes, 'none'),
  ];
}

/**
 * The human-readable digest — plain section headings, nothing an agent has to parse.
 *
 * The headings are ruled (`===== Git =====`, `----- docs/plan.md (…) -----`) rather than
 * markdown, because every file the digest quotes is itself markdown: a `## Git` heading of
 * our own would be indistinguishable from a `## Git` heading inside a quoted CLAUDE.md.
 *
 * Sections are joined by exactly one blank line and file contents are printed verbatim, so
 * nothing here rewrites what the files say.
 */
export function renderScan(result: ScanResult): string {
  const blocks: string[][] = [];

  const header = [`SCAN ${result.root}`];
  if (result.umbrella) {
    const word = result.children.length === 1 ? 'repository' : 'repositories';
    header.push(`Umbrella checkout — ${result.children.length} child ${word}: ${result.children.join(', ')}`);
  }
  blocks.push(header);

  const section = (title: string, parts: string[][], empty: string): void => {
    blocks.push([`===== ${title} =====`]);
    if (parts.length === 0) blocks.push([empty]);
    else for (const part of parts) blocks.push(part);
  };

  section(
    'CLAUDE.md',
    result.claude_md.map((document) => documentLines(document)),
    'No CLAUDE.md found.',
  );
  section('README', result.readme ? [documentLines(result.readme)] : [], 'No README found.');
  section('Git', result.git.map(gitBlockLines), 'No git repository here.');
  section(
    'Stack',
    result.stack.map((entry) => [
      `----- ${entry.path}${entry.name ? ` — ${entry.name}` : ''} -----`,
      '',
      `dependencies (${entry.dependencies.length}): ${entry.dependencies.join(', ') || 'none declared'}`,
    ]),
    'No package manifest found.',
  );
  section(
    'Notes',
    result.notes.map((note) =>
      documentLines(note, `, score ${note.score} = ${note.hits} hits × ${note.weight}`),
    ),
    'No notes matched.',
  );

  blocks.push([result.verdict_line]);
  return blocks.map((block) => block.join('\n')).join('\n\n') + '\n';
}

/**
 * `orbitmap scan` — print the digest for the current directory.
 *
 * Offline and read-only: no adapter, no API call, no network. The only subprocess is `git`
 * (see the file header).
 */
export async function scanCommand(options: ScanOptions): Promise<void> {
  try {
    const result = buildScan(options.cwd ?? process.cwd());

    if (options.json) {
      console.log(formatOutput(result, true));
      return;
    }

    console.log(renderScan(result));
  } catch (error) {
    printError(error, options.json);
  }
}
