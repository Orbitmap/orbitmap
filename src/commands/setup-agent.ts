import { PromptStopped, reportStopped } from '../prompt-stopped.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import {
  SKILLS,
  MARKER_START_PREFIX,
  MARKER_END,
  buildSkillFile,
  buildSkillsBlock,
  buildGenericBlock,
  CURSOR_RULE_FRONTMATTER,
  type SkillsAgent,
} from '../agent-instructions.js';
import {
  detectInstalledAgents,
  isPresent,
  printAgentPresenceNotice,
  printCodexMissingNotice,
  type AgentPresence,
} from '../agent-presence.js';
import { guardStaleSetup } from '../update-check.js';
import { canAskUser } from '../write-target.js';

/** Preludes this CLI writes above an instruction block; a file left holding only one is ours. */
const KNOWN_PRELUDES: readonly string[] = [CURSOR_RULE_FRONTMATTER.trim()];

export type AgentType = 'claude' | 'gemini' | 'codex' | 'cursor' | 'windsurf' | 'generic';

/**
 * Where the OrbitMap agent instructions are installed.
 *
 * - `user`    — the agent's personal configuration directory (`~/.claude`, `~/.gemini`,
 *               `~/.codex`). This is the DEFAULT, because agent skills do **not** traverse
 *               directories: a project-level `.claude/skills/` is invisible to a session
 *               started in a sibling or child repository, while `CLAUDE.md` *is* inherited
 *               downwards — so a project-scope install hands sub-directories a block that
 *               tells them to load skills they cannot see. A workspace legitimately
 *               spans several area directories, so one project-scope install
 *               would only ever cover one of them.
 * - `project`  — the current directory. Fully supported, but explicit.
 */
export type SkillScope = 'project' | 'user';

/** The documented default. Exported so `init` and the tests agree on one value. */
export const DEFAULT_SKILL_SCOPE: SkillScope = 'user';

export const SKILL_SCOPES: readonly SkillScope[] = ['user', 'project'];

interface AgentDef {
  label: string;
  file: string;
  /**
   * The agent's personal config directory, relative to the home directory, or `null`
   * when the agent has no documented user-level location (Windsurf reads
   * their rules files out of the workspace only). `null` means: a `--scope user`
   * request falls back to `project`, loudly.
   */
  userDir: string | null;
  /**
   * Name of the directory, inside the agent's own config directory, where it discovers
   * `<name>/SKILL.md` — or `null` when the agent has no skill ecosystem and everything
   * has to be inlined into `file` instead.
   */
  skillsDirName: string | null;
  /**
   * The scopes at which this agent can actually READ those skills. Claude Code reads a
   * project `.claude/skills/` and `~/.claude/skills/`; Codex reads a project
   * `.agents/skills/` and `~/.codex/skills/` (or `$CODEX_HOME/skills/`). Empty for agents
   * with no skill ecosystem.
   */
  skillScopes: readonly SkillScope[];
  /**
   * Environment variable that relocates the agent's personal config directory, replacing
   * `<home>/<userDir>` when it is set, non-empty and absolute (`CODEX_HOME` for Codex —
   * with it set, Codex reads only `$CODEX_HOME/skills` and `$CODEX_HOME/AGENTS.md`).
   */
  homeEnv?: string;
  /**
   * Project-relative directory the agent discovers project-scope skills in, when it is not
   * `<userDir>/<skillsDirName>` (Codex: `.agents/skills`, its documented project location).
   */
  projectSkillsDir?: string;
  /**
   * Project-relative path of the instruction file, when it is not `file` (Cursor: the rule
   * lives at `.cursor/rules/orbitmap.mdc` in a project and `~/.cursor/rules/orbitmap.mdc`
   * at user scope, so one relative name cannot serve both roots).
   */
  projectFile?: string;
  /**
   * Text written above the marker block when the instruction file is CREATED (Cursor: the
   * `.mdc` frontmatter that makes the rule always apply). An existing file is never given
   * one; {@link removeBlock} deletes a file whose only remaining content is a known prelude.
   */
  configPrelude?: string;
}

/**
 * The agent table is the ONLY place that knows which agent can do what. Every decision
 * downstream — where the skills go, whether they go anywhere at all, whether the inlined
 * fallback is used — reads these fields; nothing compares an agent NAME. The next agent to
 * grow a skill ecosystem should need one row here and no new branch anywhere else.
 *
 * Claude Code, Codex and Cursor load skills at both scopes. Claude Code uses the same
 * `.claude/skills/` layout in the project and in `~/.claude`; Codex reads
 * `<repo>/.agents/skills/` in a project and `~/.codex/skills/` at user scope — or
 * `$CODEX_HOME/skills/` when `CODEX_HOME` is set, which replaces `~/.codex` entirely
 * (verified on codex-cli 0.154.0). Cursor (2.4+) reads `.cursor/skills/` and
 * `~/.cursor/skills/` — the latter is the only personal folder it syncs to Cloud Agents —
 * and its always-on rule is `orbitmap.mdc` under `rules/`. Cursor's own
 * `.cursor/skills/` is used rather than Codex's `.agents/skills/` so uninstalling one agent
 * never deletes the other's skills. The rest have no skill ecosystem at all and are always
 * inlined.
 */
const AGENTS: Record<AgentType, AgentDef> = {
  claude:   { label: 'Claude Code',     file: 'CLAUDE.md',       userDir: '.claude', skillsDirName: 'skills', skillScopes: ['user', 'project'] },
  gemini:   { label: 'Gemini CLI',      file: 'GEMINI.md',       userDir: '.gemini', skillsDirName: null,     skillScopes: []                  },
  codex:    { label: 'Codex',           file: 'AGENTS.md',       userDir: '.codex',  homeEnv: 'CODEX_HOME', skillsDirName: 'skills', projectSkillsDir: '.agents/skills', skillScopes: ['user', 'project'] },
  cursor:   { label: 'Cursor',          file: 'rules/orbitmap.mdc', projectFile: '.cursor/rules/orbitmap.mdc', userDir: '.cursor', skillsDirName: 'skills', skillScopes: ['user', 'project'], configPrelude: CURSOR_RULE_FRONTMATTER },
  windsurf: { label: 'Windsurf',        file: '.windsurfrules',  userDir: null,      skillsDirName: null,     skillScopes: []                  },
  generic:  { label: 'Other / Generic', file: 'AGENTS.md',       userDir: null,      skillsDirName: null,     skillScopes: []                  },
};

/**
 * Every agent type this CLI knows how to install for — the full set `--agent <type>`
 * accepts (validated independently, against the {@link AGENTS} table, in
 * {@link parseAgentType}) and the set `agentTypeNames()` / `orbitmap uninstall` enumerate.
 * This does NOT drive what a bare `init` / `setup-agent` installs — see
 * {@link DEFAULT_AGENTS} for that — because `--agent` support and "installed by default"
 * are different questions: all six install correctly, only two are installed for someone
 * who has not named one.
 */
export const AGENT_MENU_ORDER: readonly AgentType[] = [
  'claude',
  'gemini',
  'codex',
  'cursor',
  'windsurf',
  'generic',
];

/**
 * Agents installed when no `--agent` is given — by `init` and by `setup-agent` alike, at the
 * one scope the user picked, without asking which agent they use. Claude Code
 * and Codex install a thin hook plus loadable skill files. Cursor loads skills too but is
 * not an unconditional default (a third copy for every signup buys nothing); it
 * joins only when Cursor is installed on the machine — see {@link defaultAgentsFor}.
 * Gemini, Windsurf and generic fall back to
 * ~86 KB of instructions inlined into one file. All four remain fully
 * installable through `--agent <type>`, one at a time.
 */
export const DEFAULT_AGENTS: readonly AgentType[] = ['claude', 'codex'];

/**
 * What a bare `init` / `setup-agent` installs on THIS machine: {@link DEFAULT_AGENTS}, plus
 * Cursor when Cursor is installed here. Still never a question — Cursor joins on
 * detection alone, so a reinstall on a machine that has Cursor covers it too.
 */
export function defaultAgentsFor(presence: AgentPresence): readonly AgentType[] {
  return isPresent(presence.cursor) ? [...DEFAULT_AGENTS, 'cursor'] : DEFAULT_AGENTS;
}

/**
 * The agents whose skill installs the `context` refresh (`refreshStaleInstalls`,
 * src/install-refresh.ts) keeps current: every skills-capable agent, whether or not it is a
 * default — an explicit `--agent cursor` install must not go stale after an upgrade.
 */
export const REFRESH_AGENTS: readonly AgentType[] = ['claude', 'codex', 'cursor'];

/** The prelude {@link writeBlock} puts above a NEW instruction file for this agent, if any. */
export function agentConfigPrelude(agentType: AgentType): string | undefined {
  return AGENTS[agentType].configPrelude;
}

/**
 * The personal folders a global install of `agents` writes into, for the scope question:
 * `~/.claude and ~/.codex` for the default pair. Agents with no user-level directory
 * (Windsurf, generic) contribute nothing — they fall back to the project anyway.
 */
export function globalScopeFolders(agents: readonly AgentType[]): string {
  const dirs = [
    ...new Set(
      agents.map((agent) => AGENTS[agent].userDir).filter((dir): dir is string => dir !== null),
    ),
  ].map((dir) => `~/${dir}`);
  if (dirs.length <= 1) return dirs.join('');
  return `${dirs.slice(0, -1).join(', ')} and ${dirs[dirs.length - 1]}`;
}

/** Parse a user-supplied `--scope` value; `null` for anything unknown. */
export function parseSkillScope(value: string): SkillScope | null {
  const key = value.trim().toLowerCase();
  return SKILL_SCOPES.includes(key as SkillScope) ? (key as SkillScope) : null;
}

/** Every accepted `--scope` value, for help text and error messages. */
export function skillScopeNames(): string {
  return SKILL_SCOPES.join(', ');
}

/**
 * The resolved answer to "which files does this install touch?".
 *
 * `skillsDir` is `null` whenever the skills cannot be installed for this agent at this
 * scope (everything is inlined into `configPath` instead). `scope` is the scope that was
 * actually used, which may differ from the requested one — see {@link AgentDef.userDir}.
 */
export interface InstallTarget {
  scope: SkillScope;
  requestedScope: SkillScope;
  /**
   * Absolute directory that holds `<name>/SKILL.md`, or `null` when this agent cannot read
   * skills from this scope — today that means it has no skill ecosystem at all (Gemini,
   * Windsurf, generic); the table also allows an agent that reads skills at one
   * scope only. `null` is exactly the condition that selects the inlined fallback in
   * {@link installAgentSkills}.
   */
  skillsDir: string | null;
  /** Absolute path of the instruction file the marker block is written to. */
  configPath: string;
}

/**
 * Resolve where an install lands.
 *
 * User scope writes **only** under the agent's personal config directory — nothing is
 * written into the project. That is the point: at user scope the skills and the block
 * that references them are both visible from every directory, so there is no reason to
 * leave a second, narrower copy behind in one repository.
 *
 * Whether the skills land at all is decided by the {@link AGENTS} table alone — no agent
 * is named here. `skillsDir` is a path only when the agent HAS a skills directory
 * ({@link AgentDef.skillsDirName}) and READS it at the scope actually used
 * ({@link AgentDef.skillScopes}); otherwise it is `null` and the caller inlines instead.
 *
 * The user root is `<homeDir>/<userDir>`, unless the agent's {@link AgentDef.homeEnv}
 * variable is set in `env` to a non-empty ABSOLUTE path — then that path is the root
 * (Codex with `CODEX_HOME`). A relative value is ignored rather than resolved against
 * whatever directory the CLI happens to run in. The project skills directory is
 * {@link AgentDef.projectSkillsDir} when the row names one, else `<userDir>/<skillsDirName>`.
 */
export function resolveInstallTarget(
  agentType: AgentType,
  scope: SkillScope,
  cwd: string,
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): InstallTarget {
  const def = AGENTS[agentType];
  const useUser = scope === 'user' && def.userDir !== null;
  const actual: SkillScope = useUser ? 'user' : 'project';

  // `def.userDir` names the config directory the skills live inside at user scope (and,
  // unless `projectSkillsDir` overrides it, at project scope too), so a row without one
  // could only produce a bogus path. No shipped row combines a skills directory with
  // `userDir: null`; the guard is what keeps a future one from writing into
  // `<cwd>/undefined/skills`.
  const installsSkills =
    def.skillsDirName !== null && def.userDir !== null && def.skillScopes.includes(actual);

  if (useUser) {
    const fromEnv = def.homeEnv !== undefined ? env[def.homeEnv] : undefined;
    const root =
      fromEnv !== undefined && fromEnv !== '' && path.isAbsolute(fromEnv)
        ? path.resolve(fromEnv)
        : path.join(homeDir, def.userDir!);
    return {
      scope: actual,
      requestedScope: scope,
      skillsDir: installsSkills ? path.join(root, def.skillsDirName!) : null,
      configPath: path.join(root, def.file),
    };
  }

  return {
    scope: actual,
    requestedScope: scope,
    skillsDir: installsSkills
      ? path.join(cwd, def.projectSkillsDir ?? path.join(def.userDir!, def.skillsDirName!))
      : null,
    configPath: path.join(cwd, def.projectFile ?? def.file),
  };
}

/** Render a path for the console: relative to `cwd` at project scope, absolute at user scope. */
function displayPath(target: InstallTarget, cwd: string, file: string): string {
  if (target.scope === 'user') return file;
  const rel = path.relative(cwd, file);
  return rel.startsWith('..') ? file : rel;
}

// --- Helpers ---

function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve, reject) => {
    rl.question(question, (answer) => {
      resolve(answer.trim());
      rl.close();
    });
    rl.once('close', () => reject(new PromptStopped())); // without an answer: Ctrl-C or Ctrl-D
  });
}

/**
 * Ask where the skills go — the same question `init` asks, for the same reason: a
 * user-scope install writes into the user's HOME directory, which is a real side effect
 * outside the project and not a choice to make silently on their behalf.
 *
 * Asked ONCE for every agent being installed: one answer means one place, so
 * the global option names every folder it writes into. It is only ever reached
 * interactively and only when `--scope` was not given.
 */
async function askSkillScope(agents: readonly AgentType[]): Promise<SkillScope> {
  const folders = globalScopeFolders(agents);
  const global = folders === '' ? 'Global' : `Global (${folders})`;
  const width = Math.max(global.length, 'Project (this dir)'.length) + 2;
  console.log('\nWhere should the OrbitMap skills be installed?');
  console.log(
    `  1) ${global.padEnd(width)} — every session and subagent sees the skills, in any directory;`,
  );
  console.log(`${' '.repeat(width + 8)}writes into your home directory  (recommended)`);
  console.log(
    `  2) ${'Project (this dir)'.padEnd(width)} — only sessions started in this directory can load the skills`,
  );
  console.log('');
  console.log('  If OrbitMap gets in the way in a folder, run `orbitmap off` there.');
  console.log('  To keep it out of every folder by default, choose 2.');
  console.log('');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompt('Select (1-2, Enter = 1): ')).trim().toLowerCase();
    if (answer === '') return 'user';
    if (answer === '1' || answer === 'g' || answer === 'global' || answer === 'u' || answer === 'user') {
      return 'user';
    }
    if (answer === '2' || answer === 'p' || answer === 'project' || answer === 'l' || answer === 'local') {
      return 'project';
    }
    console.log('Please enter 1 or 2.');
  }

  console.log('No usable answer — using the recommended global install.');
  return 'user';
}

export type WriteAction = 'created' | 'updated' | 'appended';

/**
 * The pair of markers that delimits one block this CLI owns inside a user's file.
 *
 * `start` is matched as a PREFIX, `end` exactly. The OrbitMap instructions block needs the
 * prefix match: a pre-versioning install wrote `<!-- ORBITMAP_START -->`, and a refresh must
 * find and upgrade that block in place. Other blocks (the `orbitmap off` block)
 * pass their own pair; the two never match each other's markers.
 */
export interface BlockMarkers {
  start: string;
  end: string;
}

/** The markers of the OrbitMap instructions block — the default for every block helper. */
export const ORBITMAP_BLOCK_MARKERS: BlockMarkers = {
  start: MARKER_START_PREFIX,
  end: MARKER_END,
};

/**
 * Write a marker-delimited block into a config file, replacing any existing block
 * between the markers. Returns what happened so the caller can report it.
 */
export function writeBlock(
  filePath: string,
  block: string,
  markers: BlockMarkers = ORBITMAP_BLOCK_MARKERS,
  prelude?: string,
): WriteAction {
  // At user scope the directory (`~/.claude`, `~/.gemini`, …) may not exist yet.
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  if (fs.existsSync(filePath)) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const startIdx = content.indexOf(markers.start);
    const endIdx = content.indexOf(markers.end);

    if (startIdx !== -1 && endIdx !== -1) {
      // Replace between markers (inclusive).
      const before = content.slice(0, startIdx);
      const after = content.slice(endIdx + markers.end.length);
      fs.writeFileSync(filePath, before + block + after, 'utf-8');
      return 'updated';
    }

    // Append to existing file.
    const separator = content.endsWith('\n') ? '\n' : '\n\n';
    fs.writeFileSync(filePath, content + separator + block + '\n', 'utf-8');
    return 'appended';
  }

  // Create new file (with the agent's prelude, e.g. Cursor's rule frontmatter, on top).
  fs.writeFileSync(filePath, (prelude ?? '') + block + '\n', 'utf-8');
  return 'created';
}

/**
 * Cut one marker-delimited block out of a file — the mirror image of {@link writeBlock}.
 *
 * Text outside the markers is kept; the file is deleted only when the block was its entire
 * content, or the rest is exactly a prelude this CLI writes (Cursor's rule frontmatter) —
 * i.e. this CLI created it. Returns `'deleted'`, `'block'` (the file survives,
 * trimmed) or `null` when the file or the block is not there.
 */
export function removeBlock(
  filePath: string,
  markers: BlockMarkers = ORBITMAP_BLOCK_MARKERS,
): 'deleted' | 'block' | null {
  if (!fs.existsSync(filePath)) return null;
  const content = fs.readFileSync(filePath, 'utf-8');
  const startIdx = content.indexOf(markers.start);
  const endIdx = content.indexOf(markers.end);
  if (startIdx === -1 || endIdx === -1) return null;

  const rest = content.slice(0, startIdx) + content.slice(endIdx + markers.end.length);
  if (rest.trim() === '' || KNOWN_PRELUDES.includes(rest.trim())) {
    // The block was the whole file — this CLI created it, so it goes too.
    fs.rmSync(filePath, { force: true });
    return 'deleted';
  }
  fs.writeFileSync(filePath, `${rest.trim()}\n`, 'utf-8');
  return 'block';
}

/**
 * The thin marker block a skills-capable install writes into `target.configPath`. The
 * project-scope caveat names the agent's own skill folders (`.claude/skills/` vs
 * `.agents/skills/`), so the block must know which of the two skills agents it is for.
 * Shared by the installer and the `context` refresh so the two can never write different
 * blocks.
 */
export function buildInstallBlock(agentType: AgentType, target: InstallTarget): string {
  const blockAgent: SkillsAgent =
    agentType === 'codex' ? 'codex' : agentType === 'cursor' ? 'cursor' : 'claude';
  return buildSkillsBlock(target.scope, blockAgent);
}

/**
 * Install every skill (`<skillsDir>/<name>/SKILL.md` + any `references/*` files — see
 * {@link SkillDef.references}). Writing is unconditional, so re-running is idempotent.
 *
 * The layout is identical for every skills-capable agent — Claude Code and Codex both
 * discover `<name>/SKILL.md` with the same frontmatter — so the caller only has to hand
 * this the right root directory.
 */
export function writeSkills(
  skillsDir: string,
): Array<{ name: string; file: string; action: 'created' | 'updated' }> {
  return SKILLS.map((skill) => {
    const file = path.join(skillsDir, skill.name, 'SKILL.md');
    const existed = fs.existsSync(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buildSkillFile(skill), 'utf-8');
    for (const [relPath, content] of Object.entries(skill.references ?? {})) {
      // Keys are POSIX paths relative to the skill directory (may contain subdirectories).
      const refFile = path.join(skillsDir, skill.name, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(refFile), { recursive: true });
      fs.writeFileSync(refFile, `${content}\n`, 'utf-8');
    }
    return { name: skill.name, file, action: existed ? ('updated' as const) : ('created' as const) };
  });
}

// --- The relay hook (settings.json / hooks.json) ---------------------------------

/**
 * The command our PostToolUse hook entry runs (`src/commands/emit-instructions.ts`): it
 * re-emits the `Instructions (…)` block from the stdout of `orbitmap intent update` as
 * `additionalContext`, so the block lands at instruction tier instead of data tier.
 *
 * This string is also the entry's IDENTITY. JSON has no comments, so the
 * `ORBITMAP_START`/`ORBITMAP_END` marker convention the markdown blocks rely on cannot be
 * reproduced here — our entry is recognised by `command === EMIT_INSTRUCTIONS_COMMAND`,
 * never by array position. Changing this string orphans every installed entry.
 */
export const EMIT_INSTRUCTIONS_COMMAND = 'orbitmap emit-instructions';

/** Coarse tool filter — the relay only ever fires after Bash calls. */
const EMIT_HOOK_MATCHER = 'Bash';

/**
 * Fine filter, evaluated by the agent BEFORE the hook process spawns, so non-matching
 * Bash calls cost nothing. Deliberately simple: a cleverer pattern risks silently
 * matching nothing, and a dead hook gives no signal.
 */
const EMIT_HOOK_IF = 'Bash(orbitmap intent update *)';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Our hook entry, exactly as written into `hooks.PostToolUse[n].hooks`. */
function buildEmitHookEntry(): JsonRecord {
  return { type: 'command', if: EMIT_HOOK_IF, command: EMIT_INSTRUCTIONS_COMMAND };
}

/** True when `entry` is ours — identity is the command string, nothing else. */
function isOurHookEntry(entry: unknown): entry is JsonRecord {
  return isRecord(entry) && entry.command === EMIT_INSTRUCTIONS_COMMAND;
}

/**
 * Where the hook entry lives for a resolved install target, or `null` when this agent
 * has no hook mechanism this CLI knows how to write.
 *
 * - Claude Code: `settings.json` in the same `.claude/` directory as the skills — the
 *   hook always lands in the scope the rest of the install used (project install →
 *   `<project>/.claude/settings.json`, user install → `~/.claude/settings.json`).
 * - Codex: derived from `configPath`, never from `skillsDir` (the two live in different
 *   directories at project scope). User scope → `hooks.json` next to the `AGENTS.md` the
 *   block went into (`~/.codex/hooks.json`, or `$CODEX_HOME/hooks.json`). Project scope →
 *   `<project>/.codex/hooks.json`, which Codex discovers with source `project` and runs
 *   once the user trusts it (verified on codex-cli 0.154.0).
 *
 * Paths are derived from the {@link InstallTarget}, never from `os.homedir()` directly,
 * so hermetic tests that pass an explicit home stay inside their sandbox.
 */
export function resolveHookSettingsPath(
  agentType: AgentType,
  target: InstallTarget,
): string | null {
  if (agentType === 'claude') {
    return path.join(path.dirname(target.skillsDir!), 'settings.json');
  }
  if (agentType === 'codex') {
    return target.scope === 'user'
      ? path.join(path.dirname(target.configPath), 'hooks.json')
      : path.join(path.dirname(target.configPath), '.codex', 'hooks.json');
  }
  return null;
}

export type HookWriteResult = 'created' | 'updated' | 'unchanged' | 'skipped';

/**
 * Install our PostToolUse hook entry into `settingsPath`, idempotently and in the spirit
 * of {@link writeBlock}: every key we do not own is preserved verbatim, our entry is
 * APPENDED beside any hooks the user already has, and a second run changes nothing
 * (`unchanged` leaves the file byte-identical).
 *
 * A file that is not valid JSON (or not a JSON object) is never rewritten — that returns
 * `skipped`, and the caller must say so out loud: a hook silently not installed is a
 * dead channel with no signal.
 */
export function writeEmitInstructionsHook(settingsPath: string): HookWriteResult {
  let root: JsonRecord = {};
  const existed = fs.existsSync(settingsPath);
  if (existed) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    } catch {
      return 'skipped';
    }
    if (!isRecord(parsed)) return 'skipped';
    root = parsed;
  }

  if (root.hooks === undefined) root.hooks = {};
  const hooks = root.hooks;
  if (!isRecord(hooks)) return 'skipped';
  if (hooks.PostToolUse === undefined) hooks.PostToolUse = [];
  const postToolUse = hooks.PostToolUse;
  if (!Array.isArray(postToolUse)) return 'skipped';

  // Already installed and current? Do not touch the file at all.
  const ours: Array<{ group: JsonRecord; entry: JsonRecord }> = [];
  for (const group of postToolUse) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    for (const entry of group.hooks) {
      if (isOurHookEntry(entry)) ours.push({ group, entry });
    }
  }
  if (ours.length === 1) {
    const { group, entry } = ours[0]!;
    if (
      group.matcher === EMIT_HOOK_MATCHER &&
      entry.type === 'command' &&
      entry.if === EMIT_HOOK_IF
    ) {
      return 'unchanged';
    }
  }

  // Stale, duplicated, or absent: converge on exactly one current entry.
  stripOurHookEntries(postToolUse);
  postToolUse.push({ matcher: EMIT_HOOK_MATCHER, hooks: [buildEmitHookEntry()] });

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(root, null, 2)}\n`, 'utf-8');
  return existed ? 'updated' : 'created';
}

/**
 * Drop every entry of ours from a `PostToolUse` array, in place. A matcher group that
 * held ONLY our entry was created by this CLI, so it goes too; a user's group that we
 * merely appear in keeps everything else it carries. Returns whether anything changed.
 */
function stripOurHookEntries(postToolUse: unknown[]): boolean {
  let removed = false;
  for (let i = postToolUse.length - 1; i >= 0; i -= 1) {
    const group = postToolUse[i];
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    const kept = group.hooks.filter((entry) => !isOurHookEntry(entry));
    if (kept.length === group.hooks.length) continue;
    removed = true;
    if (kept.length === 0) {
      postToolUse.splice(i, 1);
    } else {
      group.hooks = kept;
    }
  }
  return removed;
}

/**
 * Remove our hook entry from `settingsPath` — and nothing else.
 *
 * Mirrors the guarantee of {@link removeProjectInstall}: a user's own hooks and every
 * unrelated key survive verbatim, an unreadable file is left alone, and the file itself
 * is deleted only when our entry was its entire content (i.e. this CLI created it).
 * Returns whether anything was removed.
 */
export function removeEmitInstructionsHook(settingsPath: string): boolean {
  if (!fs.existsSync(settingsPath)) return false;
  let root: unknown;
  try {
    root = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
  } catch {
    return false;
  }
  if (!isRecord(root)) return false;
  const hooks = root.hooks;
  if (!isRecord(hooks) || !Array.isArray(hooks.PostToolUse)) return false;

  if (!stripOurHookEntries(hooks.PostToolUse)) return false;

  if (hooks.PostToolUse.length === 0) delete hooks.PostToolUse;
  if (Object.keys(hooks).length === 0) delete root.hooks;

  if (Object.keys(root).length === 0) {
    fs.rmSync(settingsPath, { force: true });
  } else {
    fs.writeFileSync(settingsPath, `${JSON.stringify(root, null, 2)}\n`, 'utf-8');
  }
  return true;
}

/** Does this settings/hooks file carry our entry? `false` on anything unreadable. */
export function hasEmitInstructionsHook(settingsPath: string): boolean {
  if (!fs.existsSync(settingsPath)) return false;
  try {
    const root: unknown = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    if (!isRecord(root) || !isRecord(root.hooks) || !Array.isArray(root.hooks.PostToolUse)) {
      return false;
    }
    return root.hooks.PostToolUse.some(
      (group) => isRecord(group) && Array.isArray(group.hooks) && group.hooks.some(isOurHookEntry),
    );
  } catch {
    return false;
  }
}

/** One console line per hook-write outcome — shared by every installer path. */
function reportHookWrite(result: HookWriteResult, file: string): void {
  switch (result) {
    case 'created':
      console.log(
        `Created ${file} with the OrbitMap PostToolUse hook ` +
          `(relays Instructions from command output).`,
      );
      break;
    case 'updated':
      console.log(`Installed the OrbitMap PostToolUse hook in ${file}.`);
      break;
    case 'unchanged':
      console.log(`The OrbitMap PostToolUse hook in ${file} is already current.`);
      break;
    case 'skipped':
      console.log(
        `Warning: ${file} is not valid JSON — the OrbitMap PostToolUse hook was NOT ` +
          `installed. Nothing in the file was changed; fix it and re-run ` +
          `\`orbitmap setup-agent\`.`,
      );
      break;
  }
}

// --- The Bash allowlist entry ----------------------------------------------------

/**
 * The permission string that allowlists every `orbitmap` Bash invocation for Claude Code,
 * so the CLI's own commands (`scan`, `context`, …) cost zero permission prompts. Exact
 * syntax, including the space before `*`, per Claude Code's documented Bash permission
 * rules — do not invent a variant.
 */
export const CLAUDE_ALLOWLIST_ENTRY = 'Bash(orbitmap *)';

/**
 * Where the Bash allowlist entry lives — always the PROJECT `.claude/settings.json`,
 * never a user-scope one. Claude Code's permissions are read per-project only; there is
 * no user-level equivalent the way there is for skills or the relay hook, so this is
 * independent of {@link SkillScope} and of {@link resolveHookSettingsPath} — a
 * user-scope skills install (the documented default) still adds this entry to the
 * *project* file, because that is the only file Claude Code will ever read it from.
 */
export function resolveAllowlistSettingsPath(cwd: string): string {
  return path.join(cwd, AGENTS.claude.userDir!, 'settings.json');
}

export type AllowlistWriteResult = 'created' | 'updated' | 'unchanged' | 'skipped';

/**
 * Ensure `permissions.allow` in `settingsPath` contains {@link CLAUDE_ALLOWLIST_ENTRY},
 * idempotently and in the same spirit as {@link writeEmitInstructionsHook}: every other
 * key — including the rest of a user-authored `permissions.allow` list — is preserved
 * verbatim and in order, our entry is appended once, and a second run leaves the file
 * byte-identical. A file that is not valid JSON (or not a JSON object), or whose
 * `permissions` / `permissions.allow` is present but not the expected shape, is never
 * rewritten — that returns `skipped`.
 */
export function writeOrbitmapAllowlistEntry(settingsPath: string): AllowlistWriteResult {
  let root: JsonRecord = {};
  const existed = fs.existsSync(settingsPath);
  if (existed) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    } catch {
      return 'skipped';
    }
    if (!isRecord(parsed)) return 'skipped';
    root = parsed;
  }

  if (root.permissions === undefined) root.permissions = {};
  const permissions = root.permissions;
  if (!isRecord(permissions)) return 'skipped';
  if (permissions.allow === undefined) permissions.allow = [];
  const allow = permissions.allow;
  if (!Array.isArray(allow)) return 'skipped';

  if (allow.includes(CLAUDE_ALLOWLIST_ENTRY)) return 'unchanged';

  allow.push(CLAUDE_ALLOWLIST_ENTRY);
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(root, null, 2)}\n`, 'utf-8');
  return existed ? 'updated' : 'created';
}

/**
 * Remove {@link CLAUDE_ALLOWLIST_ENTRY} from `settingsPath` — and nothing else.
 *
 * Every other entry in `permissions.allow` and every unrelated key survive verbatim.
 * `permissions.allow` is dropped only once it is empty, and `permissions` itself only
 * once it holds nothing else — but unlike {@link removeEmitInstructionsHook}, the file
 * itself is NEVER deleted for this alone: an empty `{}` is a valid, harmless file, and a
 * `settings.json` a human may still hold other opinions about is not this function's to
 * remove. Returns whether anything was removed.
 */
export function removeOrbitmapAllowlistEntry(settingsPath: string): boolean {
  if (!fs.existsSync(settingsPath)) return false;
  let root: unknown;
  try {
    root = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
  } catch {
    return false;
  }
  if (!isRecord(root)) return false;
  const permissions = root.permissions;
  if (!isRecord(permissions) || !Array.isArray(permissions.allow)) return false;

  const idx = permissions.allow.indexOf(CLAUDE_ALLOWLIST_ENTRY);
  if (idx === -1) return false;
  permissions.allow.splice(idx, 1);

  if (permissions.allow.length === 0) {
    delete permissions.allow;
    if (Object.keys(permissions).length === 0) delete root.permissions;
  }

  fs.writeFileSync(settingsPath, `${JSON.stringify(root, null, 2)}\n`, 'utf-8');
  return true;
}

/** One console line per allowlist-write outcome. */
function reportAllowlistWrite(result: AllowlistWriteResult, file: string): void {
  switch (result) {
    case 'created':
      console.log(
        `Created ${file} with the OrbitMap Bash allowlist entry (${CLAUDE_ALLOWLIST_ENTRY}).`,
      );
      break;
    case 'updated':
      console.log(`Added the OrbitMap Bash allowlist entry to ${file}.`);
      break;
    case 'unchanged':
      console.log(`The OrbitMap Bash allowlist entry in ${file} is already present.`);
      break;
    case 'skipped':
      console.log(
        `Warning: ${file} is not valid JSON — the OrbitMap Bash allowlist entry was NOT ` +
          `installed. Nothing in the file was changed; fix it and re-run ` +
          `\`orbitmap setup-agent\`.`,
      );
      break;
  }
}

/**
 * Install the Bash allowlist entry for Claude Code — always the project file, regardless
 * of the `--scope` the rest of this install used (see {@link resolveAllowlistSettingsPath}).
 * Called unconditionally for `agentType === 'claude'` from {@link installAgentSkills}; every
 * other agent type has no equivalent per-project permission file this CLI knows how to
 * write, so nothing is called for them.
 */
function installClaudeAllowlist(cwd: string): void {
  const settingsPath = resolveAllowlistSettingsPath(cwd);
  const result = writeOrbitmapAllowlistEntry(settingsPath);
  const rel = path.relative(cwd, settingsPath);
  reportAllowlistWrite(result, rel.startsWith('..') ? settingsPath : rel);
}

// --- Per-agent installers ---

/**
 * The skills-capable path — reached whenever the resolved target HAS a skills directory,
 * which today means Claude Code or Codex, at either scope. It installs the
 * six on-demand skills + a thin always-on instructions block in the agent's own config
 * file (`CLAUDE.md`, `AGENTS.md`) + the relay hook entry in the same scope.
 *
 * The block and the skills always land in the *same* scope, so the block can never promise
 * skills that the reading session cannot load: at user scope both live under the agent's
 * personal config directory (visible everywhere); at project scope both live in this
 * directory, and the block says so. The hook entry follows the same scope, for the same
 * reason.
 */
function setupSkills(
  cwd: string,
  agentType: AgentType,
  target: InstallTarget,
  presence: () => AgentPresence,
): void {
  const skills = writeSkills(target.skillsDir!);
  const blockAction = writeBlock(
    target.configPath,
    buildInstallBlock(agentType, target),
    ORBITMAP_BLOCK_MARKERS,
    agentConfigPrelude(agentType),
  );

  for (const skill of skills) {
    console.log(
      `${skill.action === 'created' ? 'Installed' : 'Updated'} the \`${skill.name}\` skill at ` +
        `${displayPath(target, cwd, skill.file)}.`,
    );
  }
  const blockFile = displayPath(target, cwd, target.configPath);
  switch (blockAction) {
    case 'created':
      console.log(`Created ${blockFile} with the OrbitMap instructions block.`);
      break;
    case 'updated':
      console.log(`Updated the OrbitMap instructions block in ${blockFile}.`);
      break;
    case 'appended':
      console.log(`Appended the OrbitMap instructions block to ${blockFile}.`);
      break;
  }

  installRelayHook(cwd, agentType, target, presence);

  console.log('The skills load on demand — your config stays lean.');
  if (agentType === 'cursor' && target.scope === 'user') console.log(CURSOR_CLOUD_SYNC_NOTE);
}

/**
 * The fallback path — reached whenever the resolved target has NO skills directory, which
 * today means an agent with no skill ecosystem at all (Gemini, Windsurf, generic).
 * Everything is inlined into the config file.
 */
function setupInlined(
  cwd: string,
  agentType: AgentType,
  target: InstallTarget,
  presence: () => AgentPresence,
): void {
  const action = writeBlock(target.configPath, buildGenericBlock());
  const file = displayPath(target, cwd, target.configPath);

  switch (action) {
    case 'created':
      console.log(`Created ${file} with OrbitMap instructions.`);
      break;
    case 'updated':
      console.log(`Updated OrbitMap instructions in ${file}.`);
      break;
    case 'appended':
      console.log(`Appended OrbitMap instructions to ${file}.`);
      break;
  }

  installRelayHook(cwd, agentType, target, presence);
}

/**
 * Install the relay hook entry for a resolved target — the one place that knows where a
 * hook goes and what still has to be said about it. Both installers call it, so a
 * skills-capable Codex install and an inlined one report the hook identically.
 *
 * Codex is the agent with something left to say. Its hook lands at either scope
 * (`hooks.json` in the user root, or `<project>/.codex/hooks.json`), but a written hook is
 * NEVER live until the user trusts it via `/hooks` inside Codex (hooks themselves are on by
 * default since codex-cli 0.154.0). That one manual step is printed only when Codex is
 * actually on this machine ({@link detectInstalledAgents}): since every bare install
 * writes the Codex half too, printing it to a Claude-only user would be pure noise, while
 * a Codex user must hear it — otherwise they would believe the hook is live.
 *
 * `presence` is a thunk so the machine is only probed when a Codex hook was written.
 *
 * Agents with no hook mechanism this CLI knows how to write get a `null` path and silence —
 * there is nothing they could do about it.
 */
function installRelayHook(
  cwd: string,
  agentType: AgentType,
  target: InstallTarget,
  presence: () => AgentPresence,
): void {
  const hooksPath = resolveHookSettingsPath(agentType, target);
  if (hooksPath === null) return;

  const result = writeEmitInstructionsHook(hooksPath);
  reportHookWrite(result, displayPath(target, cwd, hooksPath));
  if (agentType !== 'codex' || result === 'skipped') return;
  if (!isPresent(presence().codex)) return;

  console.log(CODEX_HOOK_FOLLOW_UP);
}

/**
 * Printed after a user-scope Cursor install. `~/.cursor/skills/`
 * reaches Cloud Agents only through Cursor's own sync, which is off until the user turns it on.
 */
export const CURSOR_CLOUD_SYNC_NOTE =
  'Cursor: to use OrbitMap in Cloud Agents, turn on Settings → Agents → Sync Skills.';

/** The OrbitMap block an older CLI inlined for Cursor, before Cursor loaded skills. */
export const LEGACY_CURSOR_RULES_FILE = '.cursorrules';

/**
 * Remove the ~86 KB OrbitMap block an older CLI inlined into `<cwd>/.cursorrules`
 * — with the skills installed it would load everything twice. Text outside our
 * markers is kept; the file goes only when the block was all of it. Returns what happened.
 */
export function removeLegacyCursorRules(cwd: string): 'deleted' | 'block' | null {
  return removeBlock(path.join(cwd, LEGACY_CURSOR_RULES_FILE));
}

/** The one Codex hook step that cannot be automated. */
export const CODEX_HOOK_FOLLOW_UP =
  'Codex: approve the OrbitMap hook once — run /hooks inside Codex and trust `orbitmap emit-instructions`.';

// --- Migration: a leftover project-scope install ------------------------------

/**
 * What a previous project-scope install left behind in `cwd`.
 *
 * This is the upgrade hazard of moving the default to user scope: someone who ran the
 * old `init` has skills in BOTH `./.claude/skills/` and `~/.claude/skills/`, and the
 * project copy silently WINS in that directory. Without a signal they would keep running
 * stale skill text forever, and every future `orbitmap` upgrade would refresh only the
 * copy that is not being read.
 */
export interface StaleProjectInstall {
  /** Absolute paths of the six skill directories this CLI wrote, that still exist. */
  skillDirs: string[];
  /** Absolute path of the agent config file that still carries our marker block, if any. */
  configPath: string | null;
  /** Absolute path of a `.claude/settings.json` that still carries our hook entry, if any. */
  settingsPath: string | null;
  /**
   * Cursor at project scope only: `<cwd>/.cursorrules` when it still carries the block an
   * older CLI inlined there. Absent otherwise.
   */
  legacyConfigPath?: string;
}

/**
 * Find a previous project-scope install in `cwd`.
 *
 * Deliberately narrow: only the six skill directories this CLI creates by name, only
 * a config file that actually contains OUR marker block, and only a `settings.json`
 * that actually contains OUR hook entry. A user's own skill in `.claude/skills/`, an
 * unrelated `CLAUDE.md`, or a `.claude/settings.json` without our entry are invisible
 * here — which is what makes the cleanup below safe.
 *
 * What a project-scope install of THIS agent would have written is asked of
 * {@link resolveInstallTarget} rather than restated here, so the detector can never drift
 * from the installer. `homeDir` only exists so that resolution stays hermetic in tests; a
 * project target never reads from it.
 */
export function detectProjectInstall(
  cwd: string,
  agentType: AgentType,
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): StaleProjectInstall | null {
  // When this folder's project-scope targets ARE the user install (cwd = $HOME, or a
  // relocated `CODEX_HOME` pointing into cwd), whatever is found here is the live user
  // install, not a stale project one — reporting it, let alone offering to delete it,
  // would put the live install at risk.
  if (projectScopeIsUserScope(agentType, cwd, homeDir, env)) return null;
  return detectInstall(cwd, agentType, 'project', homeDir, env);
}

/**
 * `realpath` for a path that may not exist yet: the longest existing ancestor is resolved
 * and the missing tail is re-attached, so a symlinked `$HOME` (or macOS `/var` → `/private/var`)
 * compares equal to its real spelling whether or not the install has been written.
 */
function canonicalPath(file: string): string {
  const missing: string[] = [];
  let current = path.resolve(file);
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(file);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Does this folder's PROJECT-scope install resolve to the same files as the USER-scope
 * one for `agentType`? True when the canonical (realpath) skills directory, instruction
 * file or hook settings file is shared between the two targets — which happens when `cwd`
 * is `$HOME` (Claude: `<cwd>/.claude/…` is `~/.claude/…`; Codex: `<cwd>/.codex/hooks.json`
 * is `~/.codex/hooks.json`) or when `CODEX_HOME` points into `cwd`.
 *
 * Both targets come from {@link resolveInstallTarget}, so this can never drift from where the
 * installer actually writes. False for an agent with no user-level location (Windsurf,
 * generic): a `user` request resolves to a project target for those, so there is
 * no separate user install to overlap with.
 *
 * Callers that walk both scopes — the stale-project check, `--clean-project`, and any
 * refresh or health check — skip the project scope when this is true: the "project" install
 * there is the user install, and treating it as a second, older copy is wrong (and cleaning
 * it would delete the live one).
 */
export function projectScopeIsUserScope(
  agentType: AgentType,
  cwd: string,
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const user = resolveInstallTarget(agentType, 'user', cwd, homeDir, env);
  if (user.scope !== 'user') return false;
  const project = resolveInstallTarget(agentType, 'project', cwd, homeDir, env);

  const same = (a: string | null, b: string | null): boolean =>
    a !== null && b !== null && canonicalPath(a) === canonicalPath(b);

  if (same(project.skillsDir, user.skillsDir)) return true;
  if (same(project.configPath, user.configPath)) return true;
  if (project.skillsDir === null || user.skillsDir === null) return false;
  return same(
    resolveHookSettingsPath(agentType, project),
    resolveHookSettingsPath(agentType, user),
  );
}

/**
 * The same detector, at either scope — what `orbitmap uninstall` needs to find a
 * *user*-scope install (`~/.claude/skills`, `~/.claude/CLAUDE.md`, `~/.claude/settings.json`)
 * with exactly the narrowness {@link detectProjectInstall} has at project scope.
 *
 * `detectProjectInstall` is a one-line call into this, so the two can never drift and
 * removal stays a single code path ({@link removeInstall}).
 *
 * `null` when this agent has no install at `scope` — including the case where it has no
 * user-level location at all (Windsurf, generic): {@link resolveInstallTarget}
 * answers a `user` request for those with a *project* target, which is a different install
 * and must not be reported as a machine-wide one.
 *
 * `env` is handed to {@link resolveInstallTarget} unchanged, so a user-scope Codex install
 * is looked for under `$CODEX_HOME` exactly where the installer put it.
 */
export function detectInstall(
  cwd: string,
  agentType: AgentType,
  scope: SkillScope,
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): StaleProjectInstall | null {
  const target = resolveInstallTarget(agentType, scope, cwd, homeDir, env);
  if (target.scope !== scope) return null;

  // `skillsDir === null` means this agent never had skills at this scope to leave behind
  // (no skill ecosystem) — nothing to look for.
  const skillsDir = target.skillsDir;
  const skillDirs =
    skillsDir === null
      ? []
      : SKILLS.map((s) => path.join(skillsDir, s.name)).filter((dir) =>
          fs.existsSync(path.join(dir, 'SKILL.md')),
        );

  // Asked of the installer rather than rebuilt here (`path.join(cwd, AGENTS[t].file)` was
  // the project-scope spelling of exactly this), so the detector cannot drift from it.
  const configFile = target.configPath;
  let configPath: string | null = null;
  if (fs.existsSync(configFile)) {
    const content = fs.readFileSync(configFile, 'utf-8');
    if (content.includes(MARKER_START_PREFIX) && content.includes(MARKER_END)) {
      configPath = configFile;
    }
  }

  // Whether a hook file exists at all at this scope is the installer's answer too: it is
  // `null` for every agent whose hook mechanism is unknown to this CLI.
  const settingsFile = resolveHookSettingsPath(agentType, target);
  const settingsPath =
    settingsFile !== null && hasEmitInstructionsHook(settingsFile) ? settingsFile : null;

  // The legacy `.cursorrules` is a project file. From `$HOME` the Cursor project install IS
  // the user install, so callers skip the project scope there; uninstall finds it at user scope.
  const legacyApplies =
    agentType === 'cursor' &&
    (scope === 'project' || projectScopeIsUserScope(agentType, cwd, homeDir, env));
  const legacyFile = legacyApplies ? path.join(cwd, LEGACY_CURSOR_RULES_FILE) : null;
  const legacyConfigPath = legacyFile !== null && carriesOurBlock(legacyFile) ? legacyFile : null;

  if (skillDirs.length === 0 && configPath === null && settingsPath === null && legacyConfigPath === null) {
    return null;
  }
  return {
    skillDirs,
    configPath,
    settingsPath,
    ...(legacyConfigPath !== null ? { legacyConfigPath } : {}),
  };
}

/**
 * Remove a stale project-scope install — and nothing else.
 *
 * Only ever touches: the six skill directories named in {@link StaleProjectInstall},
 * the marker-delimited block inside the config file, and OUR hook entry inside
 * `settings.json`. Text outside the markers — and every settings key that is not our
 * entry — is kept verbatim; each file is deleted only when our content was its entire
 * content (i.e. this CLI created it). Parent directories are removed only when they are
 * already empty — a `.claude/` holding a user's own skills or settings survives intact.
 * There is no recursive delete of `.claude` anywhere in this function.
 */
export function removeProjectInstall(stale: StaleProjectInstall): string[] {
  return removeInstall(stale).map((item) => item.path);
}

/**
 * What happened to one path during {@link removeInstall}.
 *
 * - `deleted` — the file or directory is gone, because OUR content was all of it.
 * - `block`   — the file survives; only the marker-delimited OrbitMap block left it.
 * - `hook`    — the file survives; only our `PostToolUse` entry left it.
 *
 * The distinction is the whole point: reporting a bare path lets the caller print
 * "Removed CLAUDE.md." for a file it had merely trimmed, which reads as "your CLAUDE.md
 * is gone" — the single most alarming thing this command could falsely claim.
 */
export type RemovalKind = 'deleted' | 'block' | 'hook';

export interface RemovedItem {
  path: string;
  kind: RemovalKind;
}

/**
 * Remove an install — and nothing else. See {@link removeProjectInstall}, whose guarantees
 * these are; this is the same function reporting *what* it did to each path rather than
 * only *which* paths it touched.
 */
export function removeInstall(stale: StaleProjectInstall): RemovedItem[] {
  const removed: RemovedItem[] = [];

  for (const dir of stale.skillDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
    removed.push({ path: dir, kind: 'deleted' });
  }

  if (stale.settingsPath && removeEmitInstructionsHook(stale.settingsPath)) {
    // `removeEmitInstructionsHook` deletes the file when our entry was its whole content.
    removed.push({
      path: stale.settingsPath,
      kind: fs.existsSync(stale.settingsPath) ? 'hook' : 'deleted',
    });
    pruneIfEmpty(path.dirname(stale.settingsPath));
  }

  if (stale.configPath) {
    const kind = removeBlock(stale.configPath);
    if (kind) removed.push({ path: stale.configPath, kind });
    // Cursor's rule sits in `.cursor/rules/`; drop that folder when the rule was all it held.
    const ruleDir = path.dirname(stale.configPath);
    if (
      kind === 'deleted' &&
      path.basename(ruleDir) === 'rules' &&
      path.basename(path.dirname(ruleDir)) === '.cursor'
    ) {
      pruneIfEmpty(ruleDir);
    }
  }

  if (stale.legacyConfigPath) {
    const kind = removeBlock(stale.legacyConfigPath);
    if (kind) removed.push({ path: stale.legacyConfigPath, kind });
  }

  // Prune the containers we created, but ONLY while they are empty.
  for (const dir of stale.skillDirs.map((d) => path.dirname(d))) {
    pruneIfEmpty(dir);
    pruneIfEmpty(path.dirname(dir));
  }

  return removed;
}

/**
 * The one console line for one {@link RemovedItem} — shared by `setup-agent --clean-project`
 * and `orbitmap uninstall`, so the two cannot describe the same removal differently.
 * `display` is the caller's rendering of the path (relative in a project, `~/…` at home).
 */
export function removalMessage(item: RemovedItem, display: string): string {
  switch (item.kind) {
    case 'block':
      return `Removed the OrbitMap block from ${display}.`;
    case 'hook':
      return `Removed the OrbitMap hook from ${display}.`;
    case 'deleted':
      return `Removed ${display}.`;
  }
}

/** Does `file` exist and carry a complete OrbitMap marker block? */
function carriesOurBlock(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const content = fs.readFileSync(file, 'utf-8');
  return content.includes(MARKER_START_PREFIX) && content.includes(MARKER_END);
}

/** `rmdir` a directory only if it exists and holds nothing. Never recursive. */
function pruneIfEmpty(dir: string): void {
  try {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    // A racing writer or a permission problem here is not worth failing the install over.
  }
}

/**
 * Report — and, when a human is watching, offer to clean up — a project-scope install
 * that the just-completed user-scope install has now shadowed.
 *
 * Non-interactive runs never delete anything: a scripted `init` in CI must not remove
 * files the repository may well have committed. It prints the exact paths and the exact
 * command instead, so the signal is never silent.
 */
async function handleStaleProjectInstall(
  cwd: string,
  agentType: AgentType,
  cleanProject: boolean,
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  // This folder's "project" install is the user install itself (cwd = $HOME): there is no
  // older copy to report, and `--clean-project` would delete the live one. Silent unless
  // the user explicitly asked to clean — then say why nothing happened.
  if (projectScopeIsUserScope(agentType, cwd, homeDir, env)) {
    if (cleanProject) {
      console.log(
        "Nothing to clean: this folder's project install is the same as your user install.",
      );
    }
    return;
  }

  const stale = detectProjectInstall(cwd, agentType, homeDir, env);
  if (!stale) return;

  const paths = [
    ...stale.skillDirs,
    ...(stale.configPath ? [stale.configPath] : []),
    ...(stale.settingsPath ? [stale.settingsPath] : []),
    ...(stale.legacyConfigPath ? [stale.legacyConfigPath] : []),
  ];
  console.log('');
  console.log('Heads up: this directory also has an older PROJECT-scope install:');
  for (const p of paths) console.log(`  ${path.relative(cwd, p) || p}`);
  console.log('Project-level skills take precedence here, so that older copy is what');
  console.log('this directory would actually load — not the freshly installed one.');

  const interactive = !!process.stdin.isTTY;

  if (!cleanProject && !interactive) {
    console.log('Nothing was removed (not an interactive session).');
    console.log(
      `Clean it up with: orbitmap setup-agent --agent ${agentType} --scope user --clean-project`,
    );
    return;
  }

  if (!cleanProject) {
    const answer = (await prompt('Remove the project-level copy? [Y/n] ')).trim().toLowerCase();
    if (answer === 'n' || answer === 'no') {
      console.log('Kept. Note that this directory will keep loading the project-level copy.');
      return;
    }
  }

  // Phrased per removal kind: a CLAUDE.md that merely lost its OrbitMap block
  // must never be reported as "Removed CLAUDE.md."
  for (const item of removeInstall(stale)) {
    console.log(removalMessage(item, path.relative(cwd, item.path) || item.path));
  }
  console.log('This directory now uses the user-scope install.');
}

/** Human label for an agent type (for prompts in other commands, e.g. `init`). */
export function agentLabel(agentType: AgentType): string {
  return AGENTS[agentType].label;
}

/**
 * The project-relative config file an agent type's instruction block is written to at
 * project scope (e.g. `CLAUDE.md`, `.cursor/rules/orbitmap.mdc`).
 */
export function agentConfigFile(agentType: AgentType): string {
  return AGENTS[agentType].projectFile ?? AGENTS[agentType].file;
}

/** Every accepted `--agent` value, in menu order, for help text and error messages. */
export function agentTypeNames(): string {
  return AGENT_MENU_ORDER.join(', ');
}

/**
 * Parse a user-supplied `--agent` value. Returns `null` for anything unknown so the
 * caller can print its own error — `init` and `setup-agent` both accept the flag and
 * must reject the same set of values the same way.
 */
export function parseAgentType(value: string): AgentType | null {
  const key = value.trim().toLowerCase();
  // `in` would also match inherited members, so `--agent constructor` (or `tostring`,
  // `valueof`, `__proto__`) would parse as a valid type and then blow up in `path.join`
  // with an `undefined` filename. Own properties only.
  return Object.hasOwn(AGENTS, key) ? (key as AgentType) : null;
}

/**
 * Install the OrbitMap skills for one agent, non-interactively and idempotently.
 *
 * At the default `user` scope: Claude Code → `~/.claude/skills/<name>/SKILL.md` × 6 +
 * the instructions block in `~/.claude/CLAUDE.md` + the PostToolUse hook entry in
 * `~/.claude/settings.json`; Codex → the same six skills in `~/.codex/skills/` + the thin
 * block in `~/.codex/AGENTS.md` + the hook entry in `~/.codex/hooks.json` (with its one
 * remaining manual step printed when Codex is on this machine) — all of it under
 * `$CODEX_HOME` instead of `~/.codex`
 * when that is set; Gemini → the inlined block in `~/.gemini/GEMINI.md`.
 * **Nothing is written into `cwd`.**
 * At `project` scope everything lands in `cwd`: Claude Code → `.claude/skills/`, `CLAUDE.md`
 * and `.claude/settings.json`; Codex → `.agents/skills/`, `AGENTS.md` and
 * `.codex/hooks.json`.
 *
 * `options.env` is the environment `CODEX_HOME` is read from. It defaults to
 * `process.env` — except when `options.homeDir` is passed explicitly (tests, embedders),
 * which makes the call a sandbox: then it defaults to an empty environment, so a
 * developer's own `CODEX_HOME` can never pull a hermetic install out of its temp dir.
 *
 * `options.presence` is what this machine has installed ({@link detectInstalledAgents}),
 * consulted only to decide whether the Codex hook step is printed. Callers that install
 * several agents detect once and pass it in; when absent it is detected on demand, with the
 * same `homeDir`/`env` the install resolved against.
 *
 * Safe to call repeatedly: identical input leaves the tree byte-identical, and the
 * marker block is replaced in place rather than appended again.
 *
 * A user-scope install additionally reports (and can clean up) a leftover project-scope
 * install in `cwd`, which would otherwise silently shadow it — see
 * {@link handleStaleProjectInstall}.
 */
export async function installAgentSkills(
  cwd: string,
  agentType: AgentType,
  scope: SkillScope = DEFAULT_SKILL_SCOPE,
  options: {
    cleanProject?: boolean;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    presence?: AgentPresence;
  } = {},
): Promise<InstallTarget> {
  const env = options.env ?? (options.homeDir !== undefined ? {} : process.env);
  const homeDir = options.homeDir ?? os.homedir();
  const target = resolveInstallTarget(agentType, scope, cwd, homeDir, env);
  let detected: AgentPresence | undefined = options.presence;
  const presence = (): AgentPresence => (detected ??= detectInstalledAgents({ env, homeDir }));

  if (target.requestedScope === 'user' && target.scope === 'project') {
    console.log(
      `${AGENTS[agentType].label} has no personal (user-level) instructions file — ` +
        `installing into this directory instead.`,
    );
  }

  // Capability, not identity: a resolved skills directory IS the question "can this agent
  // load skills from here?", already answered by the agent table in `resolveInstallTarget`.
  if (target.skillsDir !== null) {
    setupSkills(cwd, agentType, target, presence);
  } else {
    setupInlined(cwd, agentType, target, presence);
  }

  // Project scope (or `cwd` = $HOME, where `~/.cursorrules` sits next to the `~/.cursor` this
  // install writes): the install replaces this block. Elsewhere at user scope nothing is
  // written into `cwd`; the stale-project check below reports the leftover and offers cleanup.
  if (
    agentType === 'cursor' &&
    (target.scope === 'project' || projectScopeIsUserScope(agentType, cwd, homeDir, env)) &&
    removeLegacyCursorRules(cwd) !== null
  ) {
    console.log(`Removed the old OrbitMap block from ${LEGACY_CURSOR_RULES_FILE}.`);
  }

  // Independent of scope: Claude Code permissions are project-only, so this
  // always targets `<cwd>/.claude/settings.json` even when the rest of the install just
  // went to the user scope above.
  if (agentType === 'claude') {
    installClaudeAllowlist(cwd);
  }

  if (target.scope === 'user') {
    console.log('Installed at user scope — every session and subagent sees the skills, in any directory.');
    console.log('Use `--scope project` to install into this directory only.');
    await handleStaleProjectInstall(cwd, agentType, options.cleanProject === true, homeDir, env);
  } else if (target.skillsDir !== null) {
    console.log(
      'Installed at project scope — only sessions started in this directory (or below) ' +
        'can load the skills.',
    );
  } else {
    // Same capability question as the dispatch above: with no skills directory there are
    // no skill files to promise.
    console.log(
      'Installed at project scope — the instructions apply to sessions started in this ' +
        'directory (or below).',
    );
  }

  return target;
}

// --- Main command ---

/**
 * `orbitmap setup-agent` — refresh (or first install) the OrbitMap skills.
 *
 * Without `--agent` it installs {@link defaultAgentsFor} — Claude Code AND Codex, plus Cursor
 * when Cursor is on this machine — at one scope, without asking which agent the user works
 * with. `--agent <type>`
 * installs exactly that one agent, for scripts and for the four types outside the default.
 * The scope comes from `--scope`, else one question when a human is watching, else
 * {@link DEFAULT_SKILL_SCOPE}. Ends with the no-agent notice when none of Claude Code,
 * Codex or Cursor is on this machine.
 */
export async function setupAgentCommand(options: SetupAgentOptions): Promise<void> {
  try {
    await runSetupAgent(options);
  } catch (error) {
    if (!(error instanceof PromptStopped)) throw error;
    reportStopped();
  }
}

interface SetupAgentOptions {
  agent?: string;
  scope?: string;
  cleanProject?: boolean;
  /** `--skip-update-check`: install from this CLI even when npm has a newer one. */
  skipUpdateCheck?: boolean;
}

async function runSetupAgent(options: SetupAgentOptions): Promise<void> {
  // Stale-CLI guard: installing skills from an outdated CLI writes outdated
  // skills, so ask first (or stop, when nobody can be asked). Nothing is written before it.
  if (
    !(await guardStaleSetup({
      command: 'setup-agent',
      interactive: canAskUser(),
      skip: options.skipUpdateCheck,
    }))
  ) {
    return;
  }

  // An explicit `--scope` wins outright and is validated before anything is asked.
  let scope: SkillScope | null = null;
  if (options.scope) {
    const parsedScope = parseSkillScope(options.scope);
    if (!parsedScope) {
      console.error(
        `Error: Unknown scope "${options.scope}". Valid scopes: ${skillScopeNames()}`,
      );
      process.exitCode = 1;
      return;
    }
    scope = parsedScope;
  }

  // Detected once, before the scope question: it decides whether Cursor joins the defaults,
  // the Codex hook line inside each install and the closing notice.
  const presence = detectInstalledAgents();

  let agents: readonly AgentType[] = defaultAgentsFor(presence);
  if (options.agent) {
    const parsed = parseAgentType(options.agent);
    if (!parsed) {
      console.error(`Error: Unknown agent type "${options.agent}". Valid types: ${agentTypeNames()}`);
      process.exitCode = 1;
      return;
    }
    agents = [parsed];
  }

  // One question for every agent, and only when a human is watching; a scripted run takes
  // the documented default and never blocks.
  if (scope === null) {
    scope = process.stdin.isTTY ? await askSkillScope(agents) : DEFAULT_SKILL_SCOPE;
  }

  for (const [index, agentType] of agents.entries()) {
    if (index > 0) console.log('');
    await installAgentSkills(process.cwd(), agentType, scope, {
      cleanProject: options.cleanProject === true,
      presence,
    });
  }

  printAgentPresenceNotice(presence);
  if (agents.includes('codex')) printCodexMissingNotice(presence);
}
