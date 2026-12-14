/**
 * Version, caller and install-shape helpers that keep the CLI current: the update notice,
 * the setup refresh and the hook health checks all need to know which version is newer,
 * which agent is driving the CLI, how this copy of the CLI was installed and therefore which
 * command updates it.
 *
 * Everything here is pure or cheap — no network, no child processes. This module is
 * imported on every command, so it must not do work at load time.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

import { envFlag } from './write-target.js';

/**
 * Compare two version strings. Returns a negative number when `a < b`, 0 when equal,
 * positive when `a > b`.
 *
 * The core (`major.minor.patch…`) is compared numerically per dot-separated segment;
 * missing segments count as 0 and non-numeric segments fall back to string comparison.
 * Build metadata (`+…`) is ignored. A prerelease sorts BEFORE its release
 * (`1.2.3-rc.1 < 1.2.3`), and two prereleases of the same core compare per semver:
 * identifier by identifier, numeric identifiers numerically and below alphanumeric ones,
 * and a shorter identifier list first when all shared identifiers are equal.
 */
export function compareVersions(a: string, b: string): number {
  const [coreA, preA] = splitVersion(a);
  const [coreB, preB] = splitVersion(b);

  const core = compareCore(coreA, coreB);
  if (core !== 0) return core;

  if (preA === undefined && preB === undefined) return 0;
  if (preA === undefined) return 1; // release > prerelease
  if (preB === undefined) return -1;
  return comparePrerelease(preA, preB);
}

/** `1.2.3-rc.1+build.5` → `['1.2.3', 'rc.1']`; no prerelease → `['1.2.3', undefined]`. */
function splitVersion(version: string): [string, string | undefined] {
  const withoutBuild = version.trim().split('+', 1)[0] ?? '';
  const dash = withoutBuild.indexOf('-');
  if (dash === -1) return [withoutBuild, undefined];
  return [withoutBuild.slice(0, dash), withoutBuild.slice(dash + 1)];
}

function compareCore(a: string, b: string): number {
  const as = a.split('.');
  const bs = b.split('.');
  const len = Math.max(as.length, bs.length);
  for (let i = 0; i < len; i += 1) {
    const rawA = as[i] ?? '0';
    const rawB = bs[i] ?? '0';
    const numA = Number.parseInt(rawA, 10);
    const numB = Number.parseInt(rawB, 10);
    if (Number.isNaN(numA) || Number.isNaN(numB)) {
      if (rawA !== rawB) return rawA < rawB ? -1 : 1;
      continue;
    }
    if (numA !== numB) return numA - numB;
  }
  return 0;
}

function comparePrerelease(a: string, b: string): number {
  const as = a.split('.');
  const bs = b.split('.');
  const len = Math.min(as.length, bs.length);
  for (let i = 0; i < len; i += 1) {
    const idA = as[i] as string;
    const idB = bs[i] as string;
    const numericA = /^\d+$/.test(idA);
    const numericB = /^\d+$/.test(idB);
    if (numericA && numericB) {
      const diff = Number(idA) - Number(idB);
      if (diff !== 0) return diff;
      continue;
    }
    if (numericA) return -1; // numeric identifiers sort below alphanumeric ones
    if (numericB) return 1;
    if (idA !== idB) return idA < idB ? -1 : 1;
  }
  return as.length - bs.length;
}

/** The coding agent driving this CLI process, as far as the environment can tell. */
export type Caller = 'claude' | 'codex' | 'unknown';

/**
 * Environment variable Codex sets on every shell command it spawns: the id of the thread
 * (session) that ran it.
 *
 * Evidence (static inspection of the installed Codex 0.154.0 binary, not yet observed at
 * runtime): the string sits in the core exec-env builder next to the
 * shell-environment-policy defaults (`SHELL TMPDIR TMP LC_ALL LOGNAME`, `*KEY* *TOKEN*`),
 * in the exec-server PTY/pipe spawn
 * path and in the unified `exec_command` tool, so it is injected per command, whatever the
 * sandbox mode, in both the terminal CLI and Codex Desktop (which runs the same core).
 * Rejected: `CODEX_SANDBOX` / `CODEX_SANDBOX_NETWORK_DISABLED` (only set when the command
 * runs sandboxed / without network, so a full-access command would read as `unknown`) and
 * `CODEX_SHELL=1` (exported by the Codex Desktop app's own environment, absent from the
 * CLI binary — a terminal-only Codex user would not have it).
 */
export const CODEX_CALLER_ENV = 'CODEX_THREAD_ID';

/**
 * Which agent is running this command: `CLAUDECODE === '1'` → `claude` (Claude Code sets
 * it for every Bash tool call); {@link CODEX_CALLER_ENV} non-empty →
 * `codex`; anything else → `unknown`. Claude wins when both are present (a Claude session
 * started from inside a Codex shell is still Claude driving this process).
 */
export function detectCaller(env: NodeJS.ProcessEnv = process.env): Caller {
  if (env['CLAUDECODE'] === '1') return 'claude';
  if ((env[CODEX_CALLER_ENV] ?? '') !== '') return 'codex';
  return 'unknown';
}

/** How this copy of the CLI was installed — decides which command updates it. */
export type InstallKind = 'npx' | 'global' | 'local' | 'dev';

export interface InstallKindDeps {
  /**
   * The global `node_modules` directory (what `npm root -g` prints). Defaults to the one
   * derived from `process.execPath` — see {@link defaultGlobalNodeModules}.
   */
  globalNodeModules?: string;
  /** Defaults to `process.platform`; decides path separators and case sensitivity. */
  platform?: NodeJS.Platform;
  /** Defaults to `fs.realpathSync`; a throwing realpath falls back to the raw path. */
  realpath?: (p: string) => string;
}

let cachedGlobalNodeModules: string | undefined;

/**
 * The global `node_modules` directory, derived from the running node binary instead of
 * spawning `npm prefix -g` (a child process per command would cost more than the command):
 * `<prefix>/bin/node` → `<prefix>/lib/node_modules`; on win32 `<prefix>\node.exe` →
 * `<prefix>\node_modules`. Computed once, lazily. A user-configured npm `prefix` that
 * differs from node's own is not seen here — {@link installKind} has a layout fallback.
 */
export function defaultGlobalNodeModules(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') return p.join(p.dirname(execPath), 'node_modules');
  return p.join(p.dirname(p.dirname(execPath)), 'lib', 'node_modules');
}

function globalNodeModules(): string {
  cachedGlobalNodeModules ??= defaultGlobalNodeModules();
  return cachedGlobalNodeModules;
}

/**
 * How the CLI entry point `argv1` (default `process.argv[1]`) was installed. The path is
 * realpath'd first, so a global install that is a symlink to a source checkout (`npm link`)
 * resolves outside any `node_modules` and counts as `dev`.
 *
 * - contains `/_npx/` (npm's npx cache) → `npx`
 * - inside the global `node_modules` → `global`. Also `global` when the package sits in a
 *   `…/lib/node_modules/` directory: that is npm's global layout on POSIX, and it covers a
 *   node whose `execPath` is a realpath outside the npm prefix (Homebrew's Cellar), where
 *   the derived directory would miss.
 * - inside any other `node_modules` → `local`
 * - anything else (a checkout run as `node dist/index.js`, or no path at all) → `dev`
 */
export function installKind(
  argv1: string | undefined = process.argv[1],
  deps: InstallKindDeps = {},
): InstallKind {
  if (!argv1) return 'dev';
  const platform = deps.platform ?? process.platform;
  const realpath = deps.realpath ?? realpathSync;

  let resolved = argv1;
  try {
    resolved = realpath(argv1);
  } catch {
    // Missing or unreadable path: classify the path as given.
  }

  const normalize = (p: string): string => {
    const slashed = p.replace(/\\/g, '/');
    return platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  const file = normalize(resolved);

  if (file.includes('/_npx/')) return 'npx';

  const globalDir = normalize(deps.globalNodeModules ?? globalNodeModules()).replace(/\/+$/, '');
  if (file.startsWith(`${globalDir}/`)) return 'global';
  if (platform !== 'win32' && file.includes('/lib/node_modules/')) return 'global';

  if (file.includes('/node_modules/')) return 'local';
  return 'dev';
}

/**
 * The command that updates this install, or `null` for a dev checkout (no notice there —
 * the developer updates by pulling). `args` is only used for `npx`, which re-runs the
 * command line with the latest version rather than installing anything.
 */
export function updateCommand(kind: InstallKind, args?: string): string | null {
  switch (kind) {
    case 'npx':
      return `npx orbitmap@latest ${args ?? ''}`.trim();
    case 'global':
      return 'npm i -g orbitmap@latest';
    case 'local':
      return 'npm i orbitmap@latest';
    case 'dev':
      return null;
  }
}

/**
 * True when the CLI must not reach out for update information: in CI (`CI` set to any
 * non-empty value) or when the user opted out with `ORBITMAP_NO_UPDATE_NOTIFIER=1`.
 */
export function shouldSkipNetworkChecks(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env['CI'] ?? '') !== '') return true;
  return envFlag('ORBITMAP_NO_UPDATE_NOTIFIER', env);
}
