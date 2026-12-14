/**
 * Keep OrbitMap-written skill installs current: when
 * `orbitmap context` runs and an install this CLI wrote earlier carries an
 * `ORBITMAP_START vX.Y.Z` marker OLDER than the running binary, rewrite it in place —
 * skills, marker block and (only if it is already there) the relay hook entry.
 *
 * The marker block is the consent record: it exists only because the user ran
 * `init` / `setup-agent`, so no allowlist and no prompt is needed, and nothing is ever
 * created where OrbitMap was not installed. Never touches stdout (`context --json` must stay
 * parseable); at most two kinds of stderr line, both fixed wording; never throws.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CLI_VERSION, MARKER_END, parseInstalledMarkerVersion } from './agent-instructions.js';
import {
  ORBITMAP_BLOCK_MARKERS,
  REFRESH_AGENTS,
  agentConfigPrelude,
  buildInstallBlock,
  hasEmitInstructionsHook,
  resolveHookSettingsPath,
  resolveInstallTarget,
  writeBlock,
  writeEmitInstructionsHook,
  writeSkills,
  type AgentType,
  type InstallTarget,
  type SkillScope,
} from './commands/setup-agent.js';
import { resolveOrbitMapHome } from './paths.js';
import { compareVersions } from './version.js';

export const REFRESH_LOCK_FILENAME = 'refresh.lock';

/** A lock younger than this is a refresh in flight in another process; older is a leftover. */
export const REFRESH_LOCK_STALE_MS = 30_000;

export interface RefreshOptions {
  /** Directory the project-scope installs are looked for in. */
  cwd: string;
  /** Home directory the user-scope installs live under. Defaults to `os.homedir()`. */
  homeDir?: string;
  /** Where `CODEX_HOME` is read. Defaults to `process.env`, or `{}` when `homeDir` is given. */
  env?: NodeJS.ProcessEnv;
  /** Receives every stderr line. Defaults to `console.error`. */
  log?: (line: string) => void;
}

export interface RefreshResult {
  /** Display directories that were rewritten. */
  refreshed: string[];
  /** Display directories that could not be rewritten. */
  failed: string[];
}

interface StaleInstall {
  agentType: AgentType;
  scope: SkillScope;
  target: InstallTarget;
  /** Display directory (`~/.claude`, `./.agents`, …). */
  dir: string;
  /** Installed marker version, or `null` for a pre-versioning block. */
  installed: string | null;
}

/** `realpath` for a path that may not exist yet: the deepest existing ancestor is resolved. */
function realpathLoose(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(realpathLoose(parent), path.basename(abs));
  }
}

/** `~/.claude` for paths under home, `./.agents` for project ones, absolute otherwise. */
function displayDir(dir: string, scope: SkillScope, cwd: string, homeDir: string): string {
  const rel = (base: string): string | null => {
    const r = path.relative(base, dir);
    return r !== '' && !r.startsWith('..') && !path.isAbsolute(r) ? r.split(path.sep).join('/') : null;
  };
  if (scope === 'project') {
    const r = rel(cwd);
    return r === null ? dir : `./${r}`;
  }
  const r = rel(homeDir);
  return r === null ? dir : `~/${r}`;
}

/** Read-only pass: every claude/codex x user/project install whose block is older. */
function findStaleInstalls(cwd: string, homeDir: string, env: NodeJS.ProcessEnv): StaleInstall[] {
  const stale: StaleInstall[] = [];
  for (const agentType of REFRESH_AGENTS) {
    for (const scope of ['user', 'project'] as const) {
      const target = resolveInstallTarget(agentType, scope, cwd, homeDir, env);
      if (target.scope !== scope || target.skillsDir === null) continue;
      // cwd = $HOME: Cursor's project rule IS the user rule file; writing the project block
      // over it would leave the user install telling every session its skills are local.
      if (
        scope === 'project' &&
        realpathLoose(target.configPath) ===
          realpathLoose(resolveInstallTarget(agentType, 'user', cwd, homeDir, env).configPath)
      ) {
        continue;
      }

      let content: string;
      try {
        if (!fs.existsSync(target.configPath)) continue;
        content = fs.readFileSync(target.configPath, 'utf-8');
      } catch {
        continue;
      }
      // No block, or a START marker without its END (writeBlock would append a second
      // block rather than replace this one): not an install we can rewrite.
      const installed = parseInstalledMarkerVersion(content);
      if (installed === undefined || !content.includes(MARKER_END)) continue;
      if (installed !== null && compareVersions(installed, CLI_VERSION) >= 0) continue;

      stale.push({
        agentType,
        scope,
        target,
        dir: displayDir(path.dirname(target.skillsDir), scope, cwd, homeDir),
        installed,
      });
    }
  }
  return stale;
}

/**
 * Take `~/.orbitmap/refresh.lock`. `'held'` = another refresh is in flight (skip);
 * `'none'` = the lock could not be created for another reason (proceed unlocked — the
 * writes are idempotent, the worst case is a repeated notice).
 */
function acquireLock(lockPath: string): number | 'held' | 'none' {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      return fs.openSync(lockPath, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return 'none';
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs < REFRESH_LOCK_STALE_MS) return 'held';
        fs.rmSync(lockPath, { force: true }); // leftover of a crashed run — retry once
      } catch {
        return 'held';
      }
    }
  }
  return 'held';
}

function releaseLock(lockPath: string, fd: number | 'none'): void {
  if (fd === 'none') return;
  try {
    fs.closeSync(fd);
  } catch {
    // already closed
  }
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    // nothing sensible to do
  }
}

/**
 * Rewrite every OrbitMap skill install whose marker version is older than this CLI.
 *
 * Walks every skills agent (Claude Code, Codex, Cursor) at user and project scope (project installs in `cwd` only).
 * An install is refreshed when its marker version is below {@link CLI_VERSION} or absent
 * (pre-versioning); no block → untouched, newer or equal → untouched. A refresh is
 * `writeSkills` + `writeBlock` (text outside the markers survives byte for byte) + the hook
 * entry, the latter only when the hook file already carries ours.
 *
 * Targets that resolve to the same real path (cwd = `$HOME` makes the project skills dir
 * and Codex hook file the user ones) are written once.
 */
export function refreshStaleInstalls(options: RefreshOptions): RefreshResult {
  const result: RefreshResult = { refreshed: [], failed: [] };
  try {
    const homeDir = options.homeDir ?? os.homedir();
    const env = options.env ?? (options.homeDir !== undefined ? {} : process.env);
    const log = options.log ?? ((line: string) => console.error(line));

    // Cheap read-only pre-check: the common case (everything current) takes no lock.
    if (findStaleInstalls(options.cwd, homeDir, env).length === 0) return result;

    const lockPath = path.join(resolveOrbitMapHome().dir, REFRESH_LOCK_FILENAME);
    const lock = acquireLock(lockPath);
    if (lock === 'held') return result;
    try {
      // Re-scan under the lock: a concurrent process may have refreshed in the meantime.
      const stale = findStaleInstalls(options.cwd, homeDir, env);
      const wroteSkills = new Set<string>();
      const wroteHooks = new Set<string>();
      const seenDirs = new Set<string>();
      const oldest: Array<string | null> = [];

      for (const install of stale) {
        const skillsKey = realpathLoose(install.target.skillsDir!);
        // Same display directory reached through two scopes (cwd = $HOME): report once.
        const dirKey = realpathLoose(path.dirname(install.target.skillsDir!));
        try {
          if (!wroteSkills.has(skillsKey)) {
            writeSkills(install.target.skillsDir!);
            wroteSkills.add(skillsKey);
          }
          writeBlock(
            install.target.configPath,
            buildInstallBlock(install.agentType, install.target),
            ORBITMAP_BLOCK_MARKERS,
            agentConfigPrelude(install.agentType),
          );

          const hookPath = resolveHookSettingsPath(install.agentType, install.target);
          if (hookPath !== null) {
            const hookKey = realpathLoose(hookPath);
            if (!wroteHooks.has(hookKey) && hasEmitInstructionsHook(hookPath)) {
              writeEmitInstructionsHook(hookPath);
              wroteHooks.add(hookKey);
            }
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          result.failed.push(install.dir);
          log(
            `[orbitmap] Could not refresh the OrbitMap skills in ${install.dir}: ${reason}. ` +
              'Run `orbitmap setup-agent`.',
          );
          continue;
        }
        oldest.push(install.installed);
        if (!seenDirs.has(dirKey)) {
          seenDirs.add(dirKey);
          result.refreshed.push(install.dir);
        }
      }

      if (result.refreshed.length > 0) {
        log(
          `[orbitmap] Updated the OrbitMap skills to v${CLI_VERSION} ` +
            `(were ${describeOldest(oldest)}): ${result.refreshed.join(', ')}`,
        );
      }
    } finally {
      releaseLock(lockPath, lock);
    }
  } catch {
    // A refresh must never break `context`.
  }
  return result;
}

/** `v0.17.0`, or `unversioned` when any refreshed install predates version stamps. */
function describeOldest(versions: Array<string | null>): string {
  let oldest: string | null = null;
  for (const v of versions) {
    if (v === null) return 'unversioned';
    if (oldest === null || compareVersions(v, oldest) < 0) oldest = v;
  }
  return oldest === null ? 'unversioned' : `v${oldest}`;
}
