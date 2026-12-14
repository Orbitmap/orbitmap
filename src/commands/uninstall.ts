import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import { MARKER_START_PREFIX, MARKER_END } from '../agent-instructions.js';
import {
  CONFIG_FILENAME,
  CREDENTIALS_FILENAME,
  DOCS_DIR,
  ORBITMAP_DIR,
  resolveOrbitMapHome,
} from '../paths.js';
import { readProjectConfigFile } from '../project-config.js';
import { printError } from '../output.js';
import { folderMode, LINK_FILE, WORKSPACE_FILE, type OrbitMapMode } from '../workspace-resolve.js';
import {
  AGENT_MENU_ORDER,
  CLAUDE_ALLOWLIST_ENTRY,
  detectInstall,
  projectScopeIsUserScope,
  removalMessage,
  removeBlock,
  removeInstall,
  removeOrbitmapAllowlistEntry,
  resolveAllowlistSettingsPath,
  resolveInstallTarget,
  type AgentType,
  type InstallTarget,
  type StaleProjectInstall,
} from './setup-agent.js';
import { OFF_FILES, OFF_MARKERS } from './off.js';

/**
 * `orbitmap uninstall` — the mirror image of `init` + `setup-agent`.
 *
 * Setup writes into the repository AND the home directory, and without this command
 * reversing it would be eight manual steps, two of them hand-edits of files
 * the user also owns. The rules that make those hand-edits fiddly are exactly the rules this
 * command must not get wrong, so it does not reimplement any of them — the skill directories
 * are found by name, our marker block is cut out of the agent config file (and the file
 * deleted only when the block was all of it), our hook entry is lifted out of `settings.json`
 * leaving every other key verbatim, and `.claude/` is pruned only while already empty. All of
 * that lives in `setup-agent.ts` ({@link detectInstall} / {@link removeInstall}) and is called
 * from here.
 *
 * **There is no network in this command.** In cloud mode the workspace and its areas,
 * missions, intents, tasks, issues and documents are server-side and untouchable from here;
 * `orbitmap init --cloud` reconnects to all of it. There is no adapter, no client and no `fetch` in
 * this file. In files mode the workspace is a directory on this disk (often `.orbitmap/`
 * itself), so the same promise is kept by {@link holdsWorkspace}: no directory holding a
 * `workspace.yml` is ever deleted, and the manifest lists each one as kept.
 */
export interface UninstallOptions {
  /** Remove the repository half only, without asking. */
  project?: boolean;
  /** Remove both halves, without asking. */
  all?: boolean;
  /** Skip the confirmation (not the scope question — that is a separate choice). */
  yes?: boolean;
  /** Test seam: the repository to work on. Defaults to `process.cwd()`. */
  cwd?: string;
  /**
   * Test seam: the home directory the machine half lives under. Defaults to `os.homedir()`,
   * and when it is passed explicitly the OrbitMap home is `<homeDir>/.orbitmap` and nothing
   * else — a test must never be able to reach the developer's real credentials.
   */
  homeDir?: string;
  /**
   * Test seam: the environment agent-home variables (`CODEX_HOME`) are read from.
   * Defaults to `process.env` — but to an EMPTY environment when `homeDir` is passed
   * explicitly, for the same reason as above: a sandboxed run must never find, and then
   * remove, the developer's real Codex install through their exported `CODEX_HOME`.
   */
  env?: NodeJS.ProcessEnv;
}

type Scope = 'project' | 'all';

// ── What is installed ──────────────────────────────────────────────────────────

/** One agent's install at one scope, with the target that located it. */
interface AgentInstall {
  agent: AgentType;
  target: InstallTarget;
  install: StaleProjectInstall;
}

interface ProjectHalf {
  root: string;
  /** `<root>/.orbitmap`, when it exists and is NOT a files workspace (it is removed). */
  orbitmapDir: string | null;
  /**
   * `.orbitmap/` directories (the root one, area markers) that hold a files-mode workspace
   * — a `workspace.yml` anywhere inside. In files mode that directory IS the workspace:
   * every task, intent, mission, issue, idea, vibe, work log and document.
   * Uninstall never deletes them; they are listed as kept, so the user decides.
   */
  kept: string[];
  /**
   * The workspace a removed `<root>/.orbitmap/link.json` points at, outside that directory.
   * Never touched, but the pointer goes with the link file, so the closing lines name the
   * path and how to reconnect to it.
   */
  linkedWorkspace: { dir: string; area?: string } | null;
  /** The folder's own mode, read before its config is removed. */
  mode: OrbitMapMode | undefined;
  /**
   * The per-area marker directories an umbrella `init` wrote BELOW the root —
   * `<root>/<dir>/.orbitmap`, one per entry in the root config's `areas` map.
   * Only those: a `.orbitmap/` this workspace never claimed is another project's
   * and is not ours to delete.
   */
  areaMarkers: string[];
  /** `<root>/.mcp.json`, when it carries our server entry. */
  mcp: { file: string; sole: boolean } | null;
  /** `<root>/.gitignore`, when it carries any line this CLI wrote. */
  gitignore: { file: string; lines: string[]; removable: string[] } | null;
  /**
   * `<root>/.claude/settings.json`, when it carries the Bash allowlist entry
   * Always the project file — `setup-agent` writes it there regardless of
   * `--scope` — so it is detected here, independently of `agents` below (which reflects
   * only skills/config/hook installs at THIS scope) and never as part of a user-scope
   * agent's install.
   */
  claudeAllowlist: string | null;
  /** `<root>/CLAUDE.md` / `<root>/AGENTS.md` that carry the `orbitmap off` block. */
  offBlocks: string[];
  agents: AgentInstall[];
}

interface MachineHalf {
  /** Existing OrbitMap home directories (`~/.orbitmap`, or a relocated one), removed whole. */
  dirs: string[];
  /**
   * Home directories that also hold a files workspace (`init --local` run in `~`). Only
   * `credentials.json` is removed from them; the records and their config stay.
   */
  keptDirs: string[];
  /** The `credentials.json` inside a kept home directory — still removed: it is the API key. */
  keptCredentials: string[];
  /** What the `credentials.json` files to be removed hold. */
  stored: StoredCredentials;
  agents: AgentInstall[];
}

/** What a set of `credentials.json` files holds: agent keys (and tokens), database connections. */
interface StoredCredentials {
  key: boolean;
  database: boolean;
}

/**
 * Read by kind: an agent key and a Postgres connection share `credentials.json`, and each needs
 * its own advice. An entry of any other kind, or a file that cannot be read, counts as a key.
 */
function storedCredentials(files: readonly string[]): StoredCredentials {
  const stored: StoredCredentials = { key: false, database: false };
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    let content: Record<string, unknown>;
    try {
      content = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    } catch {
      stored.key = true;
      continue;
    }
    for (const [name, value] of Object.entries(content ?? {})) {
      const filled = typeof value === 'object' && value !== null ? Object.keys(value).length > 0 : Boolean(value);
      if (!filled) continue;
      if (name === 'databases') stored.database = true;
      else stored.key = true;
    }
  }
  return stored;
}

/**
 * The OrbitMap home directories to remove.
 *
 * With an explicit `homeDir` (tests, embedders) this is `<homeDir>/.orbitmap` and nothing
 * else — deliberately NOT `resolveOrbitMapHome()`, which reads the process's real
 * `$HOME`/`XDG_CONFIG_HOME` and would let a sandboxed test delete the developer's own
 * credentials. Without one it is the resolved home plus the legacy `~/.orbitmap` the CLI
 * still reads as a fallback, because both are OrbitMap's and both must go.
 */
function orbitmapHomeDirs(homeDir: string | undefined): string[] {
  if (homeDir !== undefined) return [path.join(homeDir, ORBITMAP_DIR)];
  const home = resolveOrbitMapHome();
  return home.dir === home.legacyDir ? [home.dir] : [home.dir, home.legacyDir];
}

/**
 * The `.mcp.json` file earlier releases wrote an `orbitmap` MCP server entry into (and
 * gitignored). This CLI no longer writes it; `uninstall` still removes what those releases left.
 */
const MCP_FILE = '.mcp.json';

/**
 * The `.gitignore` lines this CLI writes (`ensureGitignore`'s defaults), plus `.mcp.json` and the
 * pre-ADR-0002 blanket `.orbitmap/` that older versions wrote.
 *
 * Matching is exact on the trimmed line, so a user's own `.orbitmap/config.json` negation
 * or a commented variant is never touched.
 */
const ORBITMAP_GITIGNORE_LINES: readonly string[] = [
  `${ORBITMAP_DIR}/${DOCS_DIR}/`,
  `${ORBITMAP_DIR}/${LINK_FILE}`,
  // Legacy, pre-ADR-0002 installs.
  `${ORBITMAP_DIR}/`,
];

/**
 * The removable lines for one repository.
 *
 * `.mcp.json` is ours to un-ignore only when the file is ours (it carries our server entry)
 * or absent. A `.mcp.json` that exists without an `orbitmap` entry belongs to the user's
 * editor, and so does the line that keeps it out of git.
 */
function gitignoreLinesFor(root: string): string[] {
  const mcpFile = path.join(root, MCP_FILE);
  const mcpIsOursOrGone = !fs.existsSync(mcpFile) || detectMcp(root) !== null;
  return mcpIsOursOrGone
    ? [...ORBITMAP_GITIGNORE_LINES, MCP_FILE]
    : [...ORBITMAP_GITIGNORE_LINES];
}

/**
 * The repository this command is about: the nearest directory at or above `cwd` that owns an
 * `.orbitmap/`, a `.mcp.json` or a project-scope agent install — else `cwd` itself.
 *
 * A plain lexical walk, stopping at the home directory and skipping any `.orbitmap/` that is
 * an OrbitMap *home* (it holds `credentials.json`). Deliberately NOT `findProjectOrbitMapDir`:
 * that one follows a `link.json` back-pointer into the workspace's own checkout, which is the
 * right answer for "where do this area's documents live" and a data-loss hazard for "which
 * `.orbitmap/` may I delete".
 */
function findProjectRoot(cwd: string, homeDir: string): string {
  const stop = path.resolve(homeDir);
  let dir = path.resolve(cwd);
  for (;;) {
    const orbitmapDir = path.join(dir, ORBITMAP_DIR);
    const isHome = fs.existsSync(path.join(orbitmapDir, CREDENTIALS_FILENAME));
    if ((fs.existsSync(orbitmapDir) && !isHome) || fs.existsSync(path.join(dir, MCP_FILE))) {
      return dir;
    }
    if (path.resolve(dir) === stop) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(cwd);
}

/** Every agent with an install at `scope`, in menu order. */
function detectAgentInstalls(
  cwd: string,
  scope: 'project' | 'user',
  homeDir: string,
  env: NodeJS.ProcessEnv,
): AgentInstall[] {
  const found: AgentInstall[] = [];
  for (const agent of AGENT_MENU_ORDER) {
    const install = detectInstall(cwd, agent, scope, homeDir, env);
    if (!install) continue;
    found.push({ agent, install, target: resolveInstallTarget(agent, scope, cwd, homeDir, env) });
  }
  return found;
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Our `orbitmap` entry in `<root>/.mcp.json`, and whether it is the file's whole content. */
function detectMcp(root: string): { file: string; sole: boolean } | null {
  const file = path.join(root, MCP_FILE);
  if (!fs.existsSync(file)) return null;
  const config = readJsonObject(file);
  if (!config) return null;
  const servers = config['mcpServers'];
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) return null;
  const map = servers as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(map, 'orbitmap')) return null;
  const otherKeys = Object.keys(config).filter((k) => k !== 'mcpServers');
  return { file, sole: Object.keys(map).length === 1 && otherKeys.length === 0 };
}

/**
 * The Bash allowlist entry in `<root>/.claude/settings.json`, if present.
 * Narrow like every other detector here: only a file that actually contains OUR exact
 * entry counts, so a user's own `permissions.allow` list is invisible to this.
 */
function detectClaudeAllowlist(root: string): string | null {
  const file = resolveAllowlistSettingsPath(root);
  const config = readJsonObject(file);
  if (!config) return null;
  const permissions = config['permissions'];
  if (typeof permissions !== 'object' || permissions === null || Array.isArray(permissions)) {
    return null;
  }
  const allow = (permissions as Record<string, unknown>)['allow'];
  if (!Array.isArray(allow) || !allow.includes(CLAUDE_ALLOWLIST_ENTRY)) return null;
  return file;
}

/** Every OrbitMap line present in `<root>/.gitignore`, with the set that may be removed. */
function detectGitignore(root: string): { file: string; lines: string[]; removable: string[] } | null {
  const file = path.join(root, '.gitignore');
  if (!fs.existsSync(file)) return null;
  const removable = gitignoreLinesFor(root);
  const lines = fs
    .readFileSync(file, 'utf-8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => removable.includes(line));
  return lines.length === 0 ? null : { file, lines, removable };
}

/** The agent config files in `root` that carry the `orbitmap off` block. */
function detectOffBlocks(root: string): string[] {
  return OFF_FILES.map((name) => path.join(root, name)).filter((file) => {
    try {
      const content = fs.readFileSync(file, 'utf-8');
      return content.includes(OFF_MARKERS.start) && content.includes(OFF_MARKERS.end);
    } catch {
      return false;
    }
  });
}

function detectProjectHalf(
  cwd: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  machineDirs: string[],
): ProjectHalf {
  const root = findProjectRoot(cwd, homeDir);
  const orbitmapDir = path.join(root, ORBITMAP_DIR);
  // Run from `~`, the root's `.orbitmap/` can be the OrbitMap home itself: that belongs to
  // the machine half, which decides what happens to it — never removed from here too.
  const exists = fs.existsSync(orbitmapDir) && !machineDirs.includes(orbitmapDir);
  const isWorkspace = exists && holdsWorkspace(orbitmapDir);
  // The area markers an umbrella init wrote are the project's even when the root config
  // itself is the machine's (a cloud umbrella initialised in `~`).
  const markers = fs.existsSync(orbitmapDir)
    ? detectAreaMarkers(root, orbitmapDir).filter((marker) => !machineDirs.includes(marker))
    : [];
  const kept = [
    ...(isWorkspace ? [orbitmapDir] : []),
    ...markers.filter((marker) => holdsWorkspace(marker)),
  ];
  return {
    root,
    orbitmapDir: exists && !isWorkspace ? orbitmapDir : null,
    kept,
    linkedWorkspace: exists && !isWorkspace ? linkedWorkspaceOf(orbitmapDir) : null,
    mode: folderMode(root),
    areaMarkers: markers.filter((marker) => !kept.includes(marker)),
    mcp: detectMcp(root),
    gitignore: detectGitignore(root),
    claudeAllowlist: detectClaudeAllowlist(root),
    offBlocks: detectOffBlocks(root),
    // Run from $HOME, a project-scope target can be the user install itself:
    // that copy belongs to the machine half, so the project half must not list or remove it.
    agents: detectAgentInstalls(root, 'project', homeDir, env).filter(
      ({ agent }) => !projectScopeIsUserScope(agent, root, homeDir, env),
    ),
  };
}

function detectMachineHalf(
  cwd: string,
  homeDir: string,
  homeOverride: string | undefined,
  env: NodeJS.ProcessEnv,
): MachineHalf {
  const existing = orbitmapHomeDirs(homeOverride).filter((dir) => fs.existsSync(dir));
  const keptDirs = existing.filter((dir) => holdsWorkspace(dir));
  const dirs = existing.filter((dir) => !keptDirs.includes(dir));
  const keptCredentials = keptDirs
    .map((dir) => path.join(dir, CREDENTIALS_FILENAME))
    .filter((file) => fs.existsSync(file));
  return {
    dirs,
    keptDirs,
    keptCredentials,
    stored: storedCredentials([...dirs.map((dir) => path.join(dir, CREDENTIALS_FILENAME)), ...keptCredentials]),
    agents: detectAgentInstalls(cwd, 'user', homeDir, env),
  };
}

/**
 * An umbrella `init` marks every area directory it maps with its own
 * `<dir>/.orbitmap/config.json`, naming the area and nothing else. Removing only
 * `<root>/.orbitmap` would leave one of those in every repository below the umbrella —
 * inert, but still OrbitMap files in the user's repos after they asked for removal.
 *
 * The root config's `areas` map (relative directory -> area slug) is the only
 * list of directories this workspace actually claimed, so it is what bounds the
 * removal. A directory holding credentials is a HOME, never a marker, and is
 * left alone whatever the map says.
 */
function detectAreaMarkers(root: string, rootOrbitmapDir: string): string[] {
  const config = readProjectConfigFile(path.join(rootOrbitmapDir, CONFIG_FILENAME));
  if (!config?.areas) return [];

  const markers: string[] = [];
  for (const dir of Object.keys(config.areas)) {
    const marker = path.resolve(root, dir, ORBITMAP_DIR);
    if (marker === rootOrbitmapDir) continue;
    if (!fs.existsSync(marker)) continue;
    if (fs.existsSync(path.join(marker, CREDENTIALS_FILENAME))) continue;
    if (!markers.includes(marker)) markers.push(marker);
  }
  return markers;
}

/**
 * Whether deleting `dir` would delete a files-mode workspace: a `workspace.yml` in it or
 * anywhere below it (`init --local --workspace .orbitmap/ws` nests one under a link file).
 * Symlinks are not followed — deleting a link never deletes what it points at.
 */
function holdsWorkspace(dir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  // The marker by existence, not entry type: a symlinked `workspace.yml` is still one.
  if (fs.existsSync(path.join(dir, WORKSPACE_FILE))) return true;
  return entries.some(
    (entry) => entry.isDirectory() && holdsWorkspace(path.join(dir, entry.name)),
  );
}

/**
 * The workspace `<dir>/link.json` points at, with the area it names, when that workspace
 * exists on disk. The link file is removed with `dir`, so this is what the closing lines
 * need to say how to reconnect.
 */
function linkedWorkspaceOf(dir: string): { dir: string; area?: string } | null {
  let link: Record<string, unknown>;
  try {
    link = JSON.parse(fs.readFileSync(path.join(dir, LINK_FILE), 'utf-8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  const target = link['workspace'];
  if (typeof target !== 'string' || !target) return null;
  const resolved = path.resolve(dir, target);
  if (!fs.existsSync(path.join(resolved, WORKSPACE_FILE))) return null;
  const area = link['area'];
  return typeof area === 'string' && area ? { dir: resolved, area } : { dir: resolved };
}

/** Every files workspace this run leaves in place, as displayed paths, each listed once. */
function keptPaths(project: ProjectHalf, machine: MachineHalf, homeDir: string): string[] {
  const dirs = [...project.kept, ...machine.keptDirs];
  const linked = project.linkedWorkspace?.dir;
  // A link into a directory already kept (the home workspace, an area marker) adds no row.
  const linkedIsNew =
    linked !== undefined &&
    !dirs.some((dir) => linked === dir || linked.startsWith(dir + path.sep));
  if (linkedIsNew) dirs.push(linked);
  return dirs.map((dir) => {
    const shown = dir.startsWith(project.root + path.sep)
      ? projectDisplay(dir, project.root)
      : homeDisplay(dir, homeDir);
    return `${shown}${path.sep}`;
  });
}

/** A path as one shell word: quoted only when it would otherwise split or expand. */
function shellWord(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  // cmd.exe and PowerShell both take a double-quoted path; POSIX shells a single-quoted one.
  if (process.platform === 'win32') return `"${value}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** What the closing lines may truthfully promise, in either mode. */
function untouchedLine(kept: string[], verb: 'are not touched' | 'are untouched'): string {
  return kept.length > 0
    ? `Your records in ${kept.join(', ')} ${verb}.`
    : `Your workspace, areas, tasks and documents ${verb}.`;
}

/** How to get back: a linked workspace needs its path, since its pointer is removed. */
function reconnectHint(project: ProjectHalf): string {
  const linked = project.linkedWorkspace;
  // Nothing is saved any more, so a bare `init` would offer local files first: name the mode.
  if (!linked) return `\`orbitmap init --${project.mode === 'local' ? 'local' : project.mode === 'postgres' ? 'postgres' : 'cloud'}\` reconnects.`;
  const area = linked.area ? ` --area ${shellWord(linked.area)}` : '';
  return `\`orbitmap init --local --workspace ${shellWord(linked.dir)}${area}\` reconnects.`;
}

function projectHalfIsEmpty(half: ProjectHalf): boolean {
  return (
    half.areaMarkers.length === 0 &&
    half.orbitmapDir === null &&
    half.mcp === null &&
    half.gitignore === null &&
    half.claudeAllowlist === null &&
    half.offBlocks.length === 0 &&
    half.agents.length === 0
  );
}

function machineHalfIsEmpty(half: MachineHalf): boolean {
  return half.dirs.length === 0 && half.keptCredentials.length === 0 && half.agents.length === 0;
}

// ── The manifest ───────────────────────────────────────────────────────────────

/**
 * One line of a manifest: a path and what it is.
 *
 * Exported because `init` renders the mirror-image manifest — what it is about to WRITE —
 * and the two commands have to read as a pair. `init` prepends its own `+`/`~` column; the
 * shape of the row itself, and the two display helpers below, are shared.
 */
export interface Row {
  path: string;
  detail: string;
}

/** `~/.claude/CLAUDE.md` rather than `/Users/me/.claude/CLAUDE.md`. */
export function homeDisplay(file: string, homeDir: string): string {
  const rel = path.relative(homeDir, file);
  return rel.startsWith('..') || path.isAbsolute(rel) ? file : `~${path.sep}${rel}`;
}

export function projectDisplay(file: string, root: string): string {
  const rel = path.relative(root, file);
  return rel === '' || rel.startsWith('..') ? file : rel;
}

/** Size of our marker block inside `file`, in whole KB (0 when it is not there). */
function blockKilobytes(file: string): number {
  try {
    const content = fs.readFileSync(file, 'utf-8');
    const start = content.indexOf(MARKER_START_PREFIX);
    const end = content.indexOf(MARKER_END);
    if (start === -1 || end === -1) return 0;
    return Math.round((end + MARKER_END.length - start) / 1024);
  } catch {
    return 0;
  }
}

/**
 * The rows for one agent install.
 *
 * Never a fixed list: Claude Code and Codex carry a thin block plus separate skill files,
 * (Cursor too — plus any `.cursorrules` block an older CLI inlined), while
 * Gemini, Windsurf and generic carry the whole thing inlined into the config file (tens of
 * KB). Reporting a uniform "6 skill directories + a block" for all six would be wrong for
 * three of them, so every row is read off what is actually on disk — the skill
 * directories that exist, and the measured size of the block when it is the inlined kind.
 */
function agentRows(entry: AgentInstall, display: (file: string) => string): Row[] {
  const rows: Row[] = [];
  const { install, target } = entry;

  if (install.skillDirs.length > 0) {
    const parent = path.dirname(install.skillDirs[0]!);
    rows.push({
      path: `${display(parent)}${path.sep}orbitmap*`,
      detail: `${install.skillDirs.length} skill director${install.skillDirs.length === 1 ? 'y' : 'ies'}`,
    });
  }
  if (install.configPath) {
    const inlined = target.skillsDir === null;
    const kb = inlined ? blockKilobytes(install.configPath) : 0;
    rows.push({
      path: display(install.configPath),
      detail: inlined && kb > 0 ? `the OrbitMap block (${kb} KB, skills inlined)` : 'the OrbitMap block',
    });
  }
  if (install.settingsPath) {
    rows.push({ path: display(install.settingsPath), detail: 'the OrbitMap hook' });
  }
  if (install.legacyConfigPath) {
    const kb = blockKilobytes(install.legacyConfigPath);
    rows.push({
      path: display(install.legacyConfigPath),
      detail: kb > 0 ? `the old OrbitMap block (${kb} KB, skills inlined)` : 'the old OrbitMap block',
    });
  }
  return rows;
}

function projectRows(half: ProjectHalf): Row[] {
  const display = (file: string): string => projectDisplay(file, half.root);
  const rows: Row[] = [];

  if (half.orbitmapDir) {
    rows.push({
      path: `${display(half.orbitmapDir)}${path.sep}`,
      detail: 'workspace config, document cache',
    });
  }
  for (const marker of half.areaMarkers) {
    rows.push({ path: `${display(marker)}${path.sep}`, detail: 'area marker' });
  }
  if (half.mcp) {
    rows.push({ path: display(half.mcp.file), detail: 'MCP connection' });
  }
  if (half.gitignore) {
    const n = half.gitignore.lines.length;
    rows.push({ path: display(half.gitignore.file), detail: `${n} OrbitMap line${n === 1 ? '' : 's'}` });
  }
  if (half.claudeAllowlist) {
    rows.push({ path: display(half.claudeAllowlist), detail: 'the OrbitMap Bash allowlist entry' });
  }
  for (const file of half.offBlocks) {
    rows.push({ path: display(file), detail: 'the "OrbitMap is off" block' });
  }
  for (const entry of half.agents) rows.push(...agentRows(entry, display));
  return rows;
}

function machineRows(half: MachineHalf, homeDir: string): Row[] {
  const display = (file: string): string => homeDisplay(file, homeDir);
  const rows: Row[] = [];

  const secrets = storedLabel(half.stored);
  for (const dir of half.dirs) {
    rows.push({ path: `${display(dir)}${path.sep}`, detail: secrets ? `config and ${secrets}` : 'config' });
  }
  for (const file of half.keptCredentials) {
    rows.push({ path: display(file), detail: secrets ?? 'saved credentials' });
  }
  for (const entry of half.agents) rows.push(...agentRows(entry, display));
  return rows;
}

function printRows(rows: Row[]): void {
  if (rows.length === 0) return;
  const width = Math.max(...rows.map((row) => row.path.length));
  for (const row of rows) {
    console.log(`    ${row.path.padEnd(width + 2)} ${row.detail}`);
  }
}

function printManifest(project: ProjectHalf, machine: MachineHalf, homeDir: string): void {
  console.log('Remove OrbitMap from this machine.');

  if (!projectHalfIsEmpty(project)) {
    console.log('');
    console.log('  In this repository');
    printRows(projectRows(project));
  }

  if (!machineHalfIsEmpty(machine)) {
    console.log('');
    console.log('  On this machine (shared with any other OrbitMap projects)');
    printRows(machineRows(machine, homeDir));
  }

  const kept = keptPaths(project, machine, homeDir);
  if (kept.length > 0) {
    console.log('');
    console.log('  Kept');
    printRows(
      kept.map((dir) => ({
        path: dir,
        detail:
          'your files workspace: tasks, intents, missions, issues, ideas, vibes, work logs and documents',
      })),
    );
  }

  console.log('');
  console.log(`  ${untouchedLine(kept, 'are not touched')}`);
  if (kept.length > 0) {
    console.log('  Delete those folders yourself only if you no longer need the records.');
  }
  console.log(`  ${reconnectHint(project)}`);
}

// ── Asking ─────────────────────────────────────────────────────────────────────

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/** The one question: Enter = everything, `p` = this repository, `n` = cancel. */
async function askScope(): Promise<Scope | null> {
  console.log('');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (
      await ask('  [Enter] remove everything   [p] this repository only   [n] cancel  ')
    ).toLowerCase();
    if (answer === '') return 'all';
    if (answer === 'p' || answer === 'project' || answer === 'repo') return 'project';
    if (answer === 'n' || answer === 'no' || answer === 'cancel') return null;
    console.log('  Press Enter, or type p or n.');
  }
  return null;
}

// ── Removing ───────────────────────────────────────────────────────────────────

function removeMcpEntry(mcp: { file: string; sole: boolean }): void {
  if (mcp.sole) {
    fs.rmSync(mcp.file, { force: true });
    return;
  }
  const config = readJsonObject(mcp.file);
  if (!config) return;
  const servers = config['mcpServers'] as Record<string, unknown>;
  delete servers['orbitmap'];
  fs.writeFileSync(mcp.file, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
}

/** Drop our lines from `.gitignore`; delete the file when nothing else was in it. */
function removeGitignoreLines(gitignore: { file: string; removable: string[] }): boolean {
  const original = fs.readFileSync(gitignore.file, 'utf-8');
  const kept = original
    .split(/\r?\n/)
    .filter((line) => !gitignore.removable.includes(line.trim()));

  if (kept.join('').trim() === '') {
    fs.rmSync(gitignore.file, { force: true });
    return true;
  }
  const body = kept.join('\n').replace(/\n+$/, '');
  fs.writeFileSync(gitignore.file, `${body}\n`, 'utf-8');
  return false;
}

/**
 * Remove one agent install and report it in the shape the manifest used: the skill
 * directories as one counted line (the manifest listed them as one `orbitmap*` row), the
 * block and the hook individually, each phrased by what actually happened to the file —
 * a trimmed `CLAUDE.md` is never reported as a deleted one.
 */
function removeAgentInstall(entry: AgentInstall, display: (file: string) => string): void {
  const skillDirs = new Set(entry.install.skillDirs);
  let skillsRemoved = 0;

  for (const item of removeInstall(entry.install)) {
    if (skillDirs.has(item.path)) {
      skillsRemoved += 1;
      continue;
    }
    console.log(removalMessage(item, display(item.path)));
  }

  if (skillsRemoved > 0) {
    const parent = path.dirname(entry.install.skillDirs[0]!);
    console.log(
      `Removed ${skillsRemoved} OrbitMap skill director${skillsRemoved === 1 ? 'y' : 'ies'} ` +
        `from ${display(parent)}${path.sep}.`,
    );
  }
}

function removeProjectHalf(half: ProjectHalf): void {
  const display = (file: string): string => projectDisplay(file, half.root);

  if (half.orbitmapDir) {
    fs.rmSync(half.orbitmapDir, { recursive: true, force: true });
    console.log(`Removed ${display(half.orbitmapDir)}${path.sep}.`);
  }
  for (const marker of half.areaMarkers) {
    fs.rmSync(marker, { recursive: true, force: true });
    console.log(`Removed ${display(marker)}${path.sep}.`);
  }
  if (half.mcp) {
    removeMcpEntry(half.mcp);
    console.log(
      half.mcp.sole
        ? `Removed ${display(half.mcp.file)}.`
        : `Removed the OrbitMap server from ${display(half.mcp.file)}.`,
    );
  }
  if (half.gitignore) {
    const deleted = removeGitignoreLines(half.gitignore);
    const n = half.gitignore.lines.length;
    console.log(
      deleted
        ? `Removed ${display(half.gitignore.file)}.`
        : `Removed ${n} OrbitMap line${n === 1 ? '' : 's'} from ${display(half.gitignore.file)}.`,
    );
  }
  // Before the agents loop: at project scope the relay hook lives in this same file, and
  // only ITS removal is allowed to delete settings.json outright (removeOrbitmapAllowlistEntry
  // never does). Removing the allowlist entry first lets that still happen when nothing else
  // is left in the file; removing it after would leave a `{}` husk behind.
  if (half.claudeAllowlist) {
    removeOrbitmapAllowlistEntry(half.claudeAllowlist);
    console.log(`Removed the OrbitMap Bash allowlist entry from ${display(half.claudeAllowlist)}.`);
  }
  // Before the agents loop, which may delete the same CLAUDE.md when its OrbitMap block was
  // the rest of the file — so a file holding only our two blocks goes entirely.
  for (const file of half.offBlocks) {
    const kind = removeBlock(file, OFF_MARKERS);
    if (kind === 'deleted') console.log(`Removed ${display(file)}.`);
    else if (kind === 'block') console.log(`Removed the "OrbitMap is off" block from ${display(file)}.`);
  }
  for (const entry of half.agents) removeAgentInstall(entry, display);
}

/** What the manifest row says the removed credentials are; `undefined` when there are none. */
function storedLabel(stored: StoredCredentials): string | undefined {
  const parts = [
    stored.key ? 'your API key (you can reveal it again in Settings → Agents & API keys)' : '',
    stored.database ? 'your saved database connection' : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' and ') : undefined;
}

/** Returns whether a `credentials.json` was actually removed along with the OrbitMap home. */
function removeMachineHalf(half: MachineHalf, homeDir: string): boolean {
  const display = (file: string): string => homeDisplay(file, homeDir);
  let credentialsRemoved = false;

  for (const dir of half.dirs) {
    if (fs.existsSync(path.join(dir, CREDENTIALS_FILENAME))) credentialsRemoved = true;
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`Removed ${display(dir)}${path.sep}.`);
  }
  for (const file of half.keptCredentials) {
    fs.rmSync(file, { force: true });
    credentialsRemoved = true;
    console.log(`Removed ${display(file)}.`);
  }
  for (const entry of half.agents) removeAgentInstall(entry, display);
  return credentialsRemoved;
}

/** The key outlives the local copy: it is only deleted from this machine, not revoked. */
export const KEY_STILL_VALID_NOTICE =
  'Your API key is still valid. To reconnect later: app → Settings → Agents & API keys → ' +
  'your agent → Reveal Key, then run `npx orbitmap@latest init --cloud`.';

/** A removed database connection: only this machine's copy of the URL is gone. */
export const DATABASE_UNTOUCHED_NOTICE =
  'Your Postgres database and its data are untouched; only the saved connection is gone. ' +
  'To reconnect later: `npx orbitmap@latest init --postgres` with the connection URL ' +
  '(ORBITMAP_DATABASE_URL).';

/** Do the removal and print the closing summary. The only place anything is deleted. */
function executeRemoval(
  project: ProjectHalf,
  machine: MachineHalf,
  homeDir: string,
  scope: Scope,
): void {
  console.log('');
  if (!projectHalfIsEmpty(project)) removeProjectHalf(project);
  let credentialsRemoved = false;
  if (scope === 'all' && !machineHalfIsEmpty(machine)) {
    credentialsRemoved = removeMachineHalf(machine, homeDir);
  }

  console.log('');
  if (scope === 'project' && !machineHalfIsEmpty(machine)) {
    console.log(
      'OrbitMap is gone from this repository. The machine-wide install is still there — ' +
        'remove it with `orbitmap uninstall --all`.',
    );
  } else {
    console.log('OrbitMap is gone from this machine.');
  }
  console.log(
    `${untouchedLine(keptPaths(project, machine, homeDir), 'are untouched').slice(0, -1)} — ` +
      reconnectHint(project),
  );
  if (credentialsRemoved && machine.stored.key) console.log(KEY_STILL_VALID_NOTICE);
  if (credentialsRemoved && machine.stored.database) console.log(DATABASE_UNTOUCHED_NOTICE);
}

// ── The command ────────────────────────────────────────────────────────────────

export async function uninstallCommand(options: UninstallOptions = {}): Promise<void> {
  try {
    const cwd = options.cwd ?? process.cwd();
    const homeDir = options.homeDir ?? os.homedir();
    const env = options.env ?? (options.homeDir !== undefined ? {} : process.env);

    if (options.project && options.all) {
      console.error('Error: --project and --all are mutually exclusive.');
      process.exitCode = 1;
      return;
    }

    const machine = detectMachineHalf(cwd, homeDir, options.homeDir, env);
    const project = detectProjectHalf(cwd, homeDir, env, [...machine.dirs, ...machine.keptDirs]);

    if (projectHalfIsEmpty(project) && machineHalfIsEmpty(machine)) {
      const kept = keptPaths(project, machine, homeDir);
      console.log(
        kept.length > 0
          ? `Nothing to remove. ${untouchedLine(kept, 'are not touched')}`
          : 'Nothing to remove — no OrbitMap files in this repository or on this machine.',
      );
      return;
    }

    printManifest(project, machine, homeDir);

    const interactive = !!process.stdin.isTTY;

    // 1. Scope. The question is only worth asking when there is a machine half to lose;
    //    without one there is only ever the repository to remove.
    let scope: Scope;
    if (options.all) {
      scope = 'all';
    } else if (options.project) {
      scope = 'project';
    } else if (machineHalfIsEmpty(machine)) {
      scope = 'project';
    } else if (interactive) {
      const answer = await askScope();
      if (answer === null) {
        console.log('Cancelled. Nothing was removed.');
        return;
      }
      // The scope question IS the confirmation — it named both outcomes before it was asked,
      // under a manifest that listed every path. There is no second prompt.
      executeRemoval(project, machine, homeDir, answer);
      return;
    } else {
      console.log('');
      console.log(
        'Nothing was removed (not an interactive session). Re-run with `--all --yes` to ' +
          'remove everything, or `--project --yes` for this repository only.',
      );
      return;
    }

    // 2. Confirmation, for a scope that came from a flag.
    if (!options.yes) {
      if (!interactive) {
        console.log('');
        console.log('Nothing was removed (not an interactive session). Re-run with `--yes`.');
        return;
      }
      const answer = (await ask('\n  Remove? [Y/n] ')).toLowerCase();
      if (answer === 'n' || answer === 'no') {
        console.log('Cancelled. Nothing was removed.');
        return;
      }
    }

    executeRemoval(project, machine, homeDir, scope);
  } catch (error) {
    printError(error, false);
    process.exitCode = 1;
  }
}
