/**
 * Keeping the CLI current: the daily update notice and the stale-setup guard.
 *
 * - {@link startUpdateCheck} — the once-a-day notice. Called from the `preAction` hook in
 *   src/index.ts for every command except `emit-instructions`. It answers "what is the latest
 *   published version" from a 24h cache in `state.update_check`, or with one bounded registry
 *   request, and prints at most one trailing stderr line per calendar day, from a
 *   `process.on('exit')` handler, so the line lands after the command's own output.
 * - {@link guardStaleSetup} — `init` and `setup-agent` refuse to write skills and config
 *   from a stale CLI unless the user continues (or passes `--skip-update-check`). Always a
 *   live lookup. Never called by `uninstall`.
 *
 * Both are silent and harmless when the registry cannot be reached: an error or a timeout
 * means "no information", never a refusal and never an extra line. Neither runs in CI or
 * with `ORBITMAP_NO_UPDATE_NOTIFIER=1` (`shouldSkipNetworkChecks`), and neither does
 * anything for a dev install (a source checkout — `updateCommand` has nothing to offer it).
 *
 * `ORBITMAP_REGISTRY_URL` replaces `https://registry.npmjs.org` — a test-only override
 * (tests point it at a loopback stub).
 *
 * The lookup uses `node:http(s)`, not `fetch`: an aborted `fetch` rejects on time but leaves
 * undici's connecting socket alive until its own 10s connect timeout, which keeps a command
 * against an unreachable registry running for ~10.5s. Destroying the request
 * closes the socket, so the 1.5s bound holds for the whole process.
 */
import { writeSync } from 'node:fs';

import { CLI_VERSION } from './agent-instructions.js';
import { patchState, patchStateSync, readState } from './cli-state.js';
import {
  compareVersions,
  installKind as detectInstallKind,
  shouldSkipNetworkChecks,
  updateCommand,
  type InstallKind,
} from './version.js';
import { askYesNo } from './write-target.js';

/** Test-only override of the npm registry base URL. */
export const REGISTRY_URL_ENV = 'ORBITMAP_REGISTRY_URL';
const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
/** Upper bound on any registry lookup — a short command never waits longer than this. */
export const REGISTRY_TIMEOUT_MS = 1500;
/** How long a cached `latest` is trusted before the next command looks again. */
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;

/** Injection points, so tests never touch the real registry, clock or install layout. */
export interface UpdateCheckDeps {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** GET a URL and parse its JSON body, rejecting on any failure; defaults to {@link getJson}. */
  getJson?: (url: string, timeoutMs: number) => Promise<unknown>;
  installKind?: () => InstallKind;
  /** Defaults to {@link CLI_VERSION}. */
  currentVersion?: string;
  /**
   * Where each line (no trailing newline) goes. Defaults: `console.error` for the guard, a
   * synchronous write to fd 2 for the exit notice (the only thing safe inside `exit`).
   */
  writeStderr?: (line: string) => void;
}

export interface StartUpdateCheckDeps extends UpdateCheckDeps {
  /** Registers the end-of-process handler; defaults to `process.on('exit', …)`. */
  onExit?: (handler: () => void) => void;
}

export interface StaleSetupGuardDeps extends UpdateCheckDeps {
  /** The `[y/N]` question; defaults to write-target's `askYesNo`. */
  ask?: (question: string) => Promise<boolean>;
  /** Defaults to `process.argv.slice(2)` — the original command line. */
  argv?: readonly string[];
}

/**
 * Set once the stale-setup guard has shown the version gap in this process: the trailing
 * notice would only repeat it.
 */
let setupGuardReported = false;

/** True when no update lookup may run in this environment. */
function lookupsDisabled(env: NodeJS.ProcessEnv): boolean {
  if (shouldSkipNetworkChecks(env)) return true;
  // A test process never reaches the real registry: under vitest a lookup only happens when
  // the test pointed `ORBITMAP_REGISTRY_URL` somewhere (a loopback stub server).
  // Without this every in-process `initCommand`/`setupAgentCommand` test would make a live
  // request — the suite is offline by rule (CLAUDE.md "Testing").
  if ((env['VITEST'] ?? '') !== '' && (env[REGISTRY_URL_ENV] ?? '') === '') return true;
  return false;
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** `1.2.0-rc.1` — a prerelease is never offered as an update. */
export function isPrerelease(version: string): boolean {
  return (version.split('+', 1)[0] ?? '').includes('-');
}

/** Registry answers are a few hundred bytes; anything far larger is not one. */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * GET `url` and parse the JSON body. Rejects on a network error, a non-2xx status, an
 * oversized or non-JSON body, or when `timeoutMs` passes — in which case the request and its
 * socket are destroyed, so nothing keeps the process alive past the bound.
 */
export async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  // Loaded on demand: most commands hit the fresh cache and never need a socket.
  const { request } = url.startsWith('https:') ? await import('node:https') : await import('node:http');
  return new Promise((resolve, reject) => {
    const req = request(url, { headers: { Accept: 'application/json' } }, (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        res.resume();
        reject(new Error(`HTTP ${status}`));
        return;
      }
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > MAX_BODY_BYTES) req.destroy(new Error('response too large'));
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body) as unknown);
        } catch (error) {
          reject(error);
        }
      });
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}

/**
 * The `version` of the `latest` dist-tag, or `undefined` on any failure (network error,
 * timeout, non-2xx, a body without a usable version). Bounded by {@link REGISTRY_TIMEOUT_MS},
 * body included.
 */
export async function fetchLatestVersion(
  env: NodeJS.ProcessEnv = process.env,
  get: (url: string, timeoutMs: number) => Promise<unknown> = getJson,
): Promise<string | undefined> {
  const base = ((env[REGISTRY_URL_ENV] ?? '').trim() || DEFAULT_REGISTRY_URL).replace(/\/+$/, '');
  try {
    const body = await get(`${base}/orbitmap/latest`, REGISTRY_TIMEOUT_MS);
    const version =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)['version']
        : undefined;
    if (typeof version !== 'string') return undefined;
    const trimmed = version.trim();
    return VERSION_PATTERN.test(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/** `YYYY-MM-DD` in local time — the once-per-day gate is a calendar day for the user. */
export function localDay(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function isFresh(checkedAt: string | undefined, now: Date): boolean {
  if (!checkedAt) return false;
  const at = Date.parse(checkedAt);
  if (Number.isNaN(at)) return false;
  const age = now.getTime() - at;
  // A timestamp from the future (clock change) is not trusted.
  return age >= 0 && age < UPDATE_CHECK_TTL_MS;
}

function writeStderrSync(line: string): void {
  // `process.stderr` can be asynchronous for pipes on macOS, and nothing asynchronous
  // completes inside an `exit` handler — write to the descriptor directly.
  try {
    writeSync(2, `${line}\n`);
  } catch {
    // stderr closed: nothing to tell anyone.
  }
}

/**
 * Begin the daily update check for this command. Returns a promise that settles when the
 * lookup (if any) is done — callers do not need to await it; it never rejects.
 *
 * The lookup is not unref'd: a short command may wait for it, but never longer than the
 * {@link REGISTRY_TIMEOUT_MS} abort. A failure leaves `checked_at` untouched, so the next
 * command tries again.
 */
export function startUpdateCheck(deps: StartUpdateCheckDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  if (lookupsDisabled(env)) return Promise.resolve();
  const kind = (deps.installKind ?? (() => detectInstallKind()))();
  // A dev install never gets a notice, so it has no reason to ask the registry.
  if (updateCommand(kind) === null) return Promise.resolve();

  const now = deps.now ?? (() => new Date());
  const run: { latest?: string } = {};

  const onExit = deps.onExit ?? ((handler: () => void) => process.on('exit', handler));
  onExit(() => {
    printUpdateNotice(run.latest, { ...deps, installKind: () => kind });
  });

  const cached = readState().update_check;
  if (cached && isFresh(cached.checked_at, now())) {
    run.latest = cached.latest;
    return Promise.resolve();
  }

  return (async () => {
    const latest = await fetchLatestVersion(env, deps.getJson);
    if (!latest) return;
    run.latest = latest;
    try {
      await patchState({ update_check: { checked_at: now().toISOString(), latest } });
    } catch {
      // Unwritable home: the notice still works for this command, the next one asks again.
    }
  })();
}

/**
 * The end-of-process half of the daily notice: one stderr line when `latest` is a newer,
 * non-prerelease version, this install has an update command, and the notice has not been
 * printed today. Synchronous on purpose — it runs inside `process.on('exit')`. Returns
 * whether it printed.
 */
export function printUpdateNotice(latest: string | undefined, deps: UpdateCheckDeps = {}): boolean {
  if (setupGuardReported) return false;
  if (!latest || isPrerelease(latest)) return false;
  const current = deps.currentVersion ?? CLI_VERSION;
  if (compareVersions(latest, current) <= 0) return false;
  // Bare for npx: the notice is not tied to the command that happened to trigger it.
  const command = updateCommand((deps.installKind ?? (() => detectInstallKind()))());
  if (command === null) return false;

  const today = localDay((deps.now ?? (() => new Date()))());
  if (readState().notified?.['update'] === today) return false;

  (deps.writeStderr ?? writeStderrSync)(
    `[orbitmap] A newer CLI is available: ${latest} (you run ${current}). Update: ${command}`,
  );
  patchStateSync({ notified: { update: today } });
  return true;
}

export interface StaleSetupGuardOptions {
  command: 'init' | 'setup-agent';
  /** Arguments after the command name; default: taken from `process.argv` (or `deps.argv`). */
  args?: readonly string[];
  /** May a question be asked? (`canAskUser()`, and for `init` no `--key`/`--token`.) */
  interactive: boolean;
  /** `--skip-update-check`. */
  skip?: boolean;
}

/**
 * Flags whose value is a credential, and the placeholder echoed in its place in an update
 * command. `optional` marks a flag whose value may be left out (`--postgres [url]`): as with
 * Commander, the next argument is its value only when it does not start with `-`.
 */
const SECRET_FLAGS: ReadonlyMap<string, { placeholder: string; optional?: boolean }> = new Map([
  ['--key', { placeholder: '<api-key>' }],
  ['--token', { placeholder: '<api-key>' }],
  ['--database-url', { placeholder: '<database-url>' }],
  ['--postgres', { placeholder: '<database-url>', optional: true }],
]);
/** The redacted arguments, which {@link shellQuote} leaves unquoted: `<api-key>`, `--key=<api-key>`, … */
const REDACTED = new Set([
  ...[...SECRET_FLAGS.values()].map((flag) => flag.placeholder),
  ...[...SECRET_FLAGS].map(([name, flag]) => `${name}=${flag.placeholder}`),
]);

/** The command line minus the command token itself (global flags typed before it are kept). */
function argsAfterCommand(argv: readonly string[], command: string): string[] {
  const index = argv.indexOf(command);
  if (index === -1) return [];
  return [...argv.slice(0, index), ...argv.slice(index + 1)];
}

function shellQuote(arg: string): string {
  if (REDACTED.has(arg) || /^[\w@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Replace the value of every credential flag ({@link SECRET_FLAGS}), in both the
 * `--flag value` and the `--flag=value` form, with its placeholder. Runs on the raw
 * arguments, before {@link shellQuote}.
 */
function redactSecrets(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    const flag = SECRET_FLAGS.get(arg);
    if (flag) {
      out.push(arg);
      const next = args[i + 1];
      if (next !== undefined && !(flag.optional && next.startsWith('-'))) {
        out.push(flag.placeholder);
        i += 1;
      }
      continue;
    }
    const eq = arg.indexOf('=');
    const inline = eq === -1 ? undefined : SECRET_FLAGS.get(arg.slice(0, eq));
    if (inline) {
      out.push(`${arg.slice(0, eq)}=${inline.placeholder}`);
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * Refuse to run `init` / `setup-agent` from a CLI older than the published `latest`.
 * Returns `true` when the command may proceed, `false` when it must stop with nothing
 * written (the exit code is already set: 0 after an interactive "no", 1 non-interactively).
 *
 * Proceeds silently when skipped (`--skip-update-check`, CI, opt-out), for a dev install,
 * when the registry cannot be reached, or when this CLI is current.
 */
export async function guardStaleSetup(
  options: StaleSetupGuardOptions,
  deps: StaleSetupGuardDeps = {},
): Promise<boolean> {
  if (options.skip) return true;
  const env = deps.env ?? process.env;
  if (lookupsDisabled(env)) return true;
  const kind = (deps.installKind ?? (() => detectInstallKind()))();
  if (kind === 'dev') return true;

  const latest = await fetchLatestVersion(env, deps.getJson);
  if (!latest) return true;
  try {
    const now = (deps.now ?? (() => new Date()))();
    await patchState({ update_check: { checked_at: now.toISOString(), latest } });
  } catch {
    // Cache refresh is best effort.
  }

  const current = deps.currentVersion ?? CLI_VERSION;
  if (isPrerelease(latest) || compareVersions(latest, current) <= 0) return true;

  const args =
    options.args ?? argsAfterCommand(deps.argv ?? process.argv.slice(2), options.command);
  const commandLine = [options.command, ...redactSecrets(args).map(shellQuote)].join(' ');
  const update = updateCommand(kind, commandLine) ?? '';
  const write = deps.writeStderr ?? ((line: string) => console.error(line));

  setupGuardReported = true;
  write(`This is orbitmap ${current}; the latest is ${latest}.`);
  write(`Update first: ${update}`);

  if (options.interactive) {
    const ask = deps.ask ?? ((question: string) => askYesNo(question));
    if (await ask(`Continue with ${current} anyway? [y/N] `)) return true;
    write('Stopped — nothing was written.');
    return false;
  }

  write(`Stopped — nothing was written. Re-run with --skip-update-check to use ${current}.`);
  process.exitCode = 1;
  return false;
}
