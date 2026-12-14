import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Which coding agents exist on this machine, and through which surface.
 *
 * `init` and `setup-agent` install OrbitMap skills for Claude Code and Codex whether or not
 * either agent is installed, so a fixed closing "Next" block could name a tool the user does
 * not have. This module answers "what is actually here" so the closing lines can be tailored
 * and a machine with neither agent gets an install pointer instead.
 *
 * Pure and injectable on purpose: no network, never spawns a process (`which claude` would),
 * and every filesystem probe goes through the injected `exists`. Detection is a heuristic —
 * a false negative only costs a generic hint, a false positive a slightly wrong one.
 *
 * Cursor is detected too: when it is here, `init` and a bare `setup-agent` install
 * its skills as well, and the Next block names it.
 *
 * Deliberately NOT a signal: `~/.claude/skills`, `<codex home>/skills` and `~/.cursor`.
 * OrbitMap creates those itself during setup (a user-scope Cursor install writes
 * `~/.cursor/skills` and `~/.cursor/rules`), so counting them would make every machine look
 * like it has an agent the moment setup has run.
 */

export interface SurfacePresence {
  /** The agent's CLI is on PATH. */
  terminal: boolean;
  /** The agent's desktop app is installed. */
  desktop: boolean;
  /** Config left behind by the agent (login / settings) — it has been used here, app or CLI unknown. */
  marker: boolean;
}

export interface AgentPresence {
  claude: SurfacePresence;
  codex: SurfacePresence;
  cursor: SurfacePresence;
}

export interface DetectOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
}

type Log = (line: string) => void;

const defaultLog: Log = (line) => console.log(line);

function platformPath(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function isPresent(s: SurfacePresence): boolean {
  return s.terminal || s.desktop || s.marker;
}

/** `CODEX_HOME` when set, non-empty and absolute; otherwise `<home>/.codex`. */
export function resolveCodexHome(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platformPath(platform);
  const fromEnv = env['CODEX_HOME'];
  if (fromEnv && p.isAbsolute(fromEnv)) return fromEnv;
  return p.join(homeDir, '.codex');
}

function onPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (p: string) => boolean,
): boolean {
  const win = platform === 'win32';
  const p = platformPath(platform);
  // Windows env names are case-insensitive, and Node preserves whichever casing the shell used.
  const rawPath = env['PATH'] ?? (win ? env['Path'] : undefined) ?? '';
  const dirs = rawPath.split(p.delimiter).filter((d) => d !== '');
  const exts = win
    ? (env['PATHEXT'] || '.EXE;.CMD;.BAT').split(';').filter((e) => e !== '')
    : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      if (exists(p.join(dir, name + ext))) return true;
    }
  }
  return false;
}

export function detectInstalledAgents(opts: DetectOptions = {}): AgentPresence {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;

  const p = platformPath(platform);
  const anyExists = (paths: string[]): boolean => paths.some((p) => exists(p));

  const appDirs = platform === 'darwin' ? ['/Applications', p.join(homeDir, 'Applications')] : [];
  const macApps = (...names: string[]): string[] => appDirs.flatMap((dir) => names.map((n) => p.join(dir, n)));

  const claudeDesktop: string[] = [];
  if (platform === 'darwin') {
    claudeDesktop.push(...macApps('Claude.app'));
  } else if (platform === 'win32') {
    const local = env['LOCALAPPDATA'];
    const roaming = env['APPDATA'];
    if (local) claudeDesktop.push(p.join(local, 'AnthropicClaude'));
    if (roaming) claudeDesktop.push(p.join(roaming, 'Claude'));
  }

  const codexHome = resolveCodexHome(env, homeDir, platform);

  const cursorDesktop: string[] = [];
  const cursorAppData: string[] = [];
  if (platform === 'darwin') {
    cursorDesktop.push(...macApps('Cursor.app'));
    cursorAppData.push(p.join(homeDir, 'Library', 'Application Support', 'Cursor'));
  } else if (platform === 'win32') {
    const local = env['LOCALAPPDATA'];
    const roaming = env['APPDATA'];
    if (local) cursorDesktop.push(p.join(local, 'Programs', 'cursor'));
    if (roaming) cursorAppData.push(p.join(roaming, 'Cursor'));
  } else {
    // XDG: an absolute XDG_CONFIG_HOME relocates the app data; a relative one is ignored.
    const xdg = env['XDG_CONFIG_HOME'];
    const configHome = xdg && p.isAbsolute(xdg) ? xdg : p.join(homeDir, '.config');
    cursorAppData.push(p.join(configHome, 'Cursor'));
  }

  return {
    claude: {
      terminal: onPath('claude', env, platform, exists),
      desktop: anyExists(claudeDesktop),
      marker: exists(p.join(homeDir, '.claude.json')),
    },
    codex: {
      terminal: onPath('codex', env, platform, exists),
      desktop: anyExists(macApps('ChatGPT.app', 'Codex.app')),
      marker: anyExists([p.join(codexHome, 'auth.json'), p.join(codexHome, 'config.toml')]),
    },
    cursor: {
      terminal: onPath('cursor', env, platform, exists) || onPath('cursor-agent', env, platform, exists),
      desktop: anyExists(cursorDesktop),
      // The editor's app-data dir, never `~/.cursor` (see the module doc).
      marker: anyExists(cursorAppData),
    },
  };
}

/**
 * Printed only when no agent was found; says nothing otherwise. A machine with only Cursor
 * gets no notice: OrbitMap works there, so there is nothing to install.
 */
export function printAgentPresenceNotice(presence: AgentPresence, log: Log = defaultLog): void {
  if (isPresent(presence.claude) || isPresent(presence.codex) || isPresent(presence.cursor)) return;

  log('No Claude Code or Codex found on this machine. OrbitMap works through one of them —');
  log('install either and it picks up the OrbitMap skills installed just now:');
  log('  Claude (desktop app with the Code tab): https://claude.com/download');
  log('  Codex (in the ChatGPT desktop app):     https://chatgpt.com/codex');
}

export interface CodexMissingNoticeOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

/**
 * Printed only when Claude Code is present and Codex is not: the
 * Codex half was installed anyway, and a user who runs Codex from somewhere we did not look
 * — or installs it later — must learn the one manual step that wires the hook. Fixed wording;
 * `~/.codex` is replaced by the resolved Codex home when `CODEX_HOME` relocates it. Goes to
 * stderr by default, like every other OrbitMap notice.
 */
export function printCodexMissingNotice(
  presence: AgentPresence,
  log: Log = (line) => console.error(line),
  opts: CodexMissingNoticeOptions = {},
): void {
  if (!isPresent(presence.claude) || isPresent(presence.codex)) return;

  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();
  const platform = opts.platform ?? process.platform;
  const resolved = resolveCodexHome(env, homeDir, platform);
  const codexHome =
    resolved === platformPath(platform).join(homeDir, '.codex') ? '~/.codex' : resolved;

  log(`Codex not found (looked for \`codex\` on PATH, ${codexHome}, Codex.app and ChatGPT.app).`);
  log(
    'If you use Codex, its skills are installed anyway — run /hooks inside Codex and trust ' +
      '`orbitmap emit-instructions`.',
  );
}

const QUESTION = 'what should we build first?';

/**
 * `cwd` as one double-quoted shell word. Paths with spaces break an unquoted `cd <path>`; on
 * win32 both cmd and PowerShell accept "...", so only the embedded double quote is escaped
 * there (backslashes are path separators). On POSIX the other characters that stay live inside
 * double quotes (backslash, `$`, backtick) are escaped too.
 */
function quotePath(cwd: string, platform: NodeJS.Platform): string {
  const escaped =
    platform === 'win32' ? cwd.replace(/"/g, '\\"') : cwd.replace(/[\\"$`]/g, '\\$&');
  return `"${escaped}"`;
}

/**
 * The tailored closing "Next" block: only the places this machine can actually open the
 * folder from. Prints nothing when no agent is present (the notice covers that).
 */
export function printNextSteps(
  cwd: string,
  presence: AgentPresence,
  log: Log = defaultLog,
  platform: NodeJS.Platform = process.platform,
): void {
  const { claude, codex, cursor } = presence;
  if (!isPresent(claude) && !isPresent(codex) && !isPresent(cursor)) return;

  // An agent with only a config marker could be used from either surface, so it offers both.
  const markerOnly = (s: SurfacePresence): boolean => s.marker && !s.terminal && !s.desktop;
  const claudeTerminal = claude.terminal || markerOnly(claude);
  const codexTerminal = codex.terminal || markerOnly(codex);
  const claudeDesktop = claude.desktop || markerOnly(claude);
  const codexDesktop = codex.desktop || markerOnly(codex);

  const quotedQuestion = `"${QUESTION}"`;
  const cd = `cd ${quotePath(cwd, platform)}`;
  const claudeApp = 'Claude app → Code tab';
  const codexApp = 'ChatGPT app → Codex';

  // Windows PowerShell 5.1 (the Windows 10 default) rejects `&&`, and the CLI cannot tell which
  // shell runs it, so on win32 the cd and the agent command go on separate lines.
  const win = platform === 'win32';
  const CONT = '             ';
  const claudeCmd = `claude ${quotedQuestion}`;
  const codexCmd = `codex ${quotedQuestion}`;
  const terminalLines = (agentCmd: string): string[] =>
    win ? [`  Terminal:  ${cd}`, `${CONT}${agentCmd}`] : [`  Terminal:  ${cd} && ${agentCmd}`];

  const lines: string[] = [];
  if (claudeTerminal && codexTerminal) {
    lines.push(...terminalLines(claudeCmd));
    lines.push(`${CONT}(or: ${codexCmd})`);
  } else if (claudeTerminal) {
    lines.push(...terminalLines(claudeCmd));
  } else if (codexTerminal) {
    lines.push(...terminalLines(codexCmd));
  }

  const apps = [claudeDesktop ? claudeApp : null, codexDesktop ? codexApp : null].filter(
    (a): a is string => a !== null,
  );
  // The folder is named by its basename (the user picks it in the app); the root has none.
  const base = platformPath(platform).basename(cwd) || cwd;
  if (apps.length > 0) {
    lines.push(`  Desktop:   ${apps.join(', or ')}: open the folder "${base}" and ask ${quotedQuestion}`);
  }
  if (isPresent(cursor)) {
    lines.push(`  Cursor:    open the folder "${base}" and ask ${quotedQuestion}`);
  }

  log('Next: ask your agent what to build first.');
  for (const line of lines) log(line);
}
