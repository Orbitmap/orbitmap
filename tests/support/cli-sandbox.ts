/**
 * A hermetic sandbox that drives the BUILT CLI as a child process: temp HOME, no API key,
 * an unroutable API URL and every network path trapped and recorded.
 *
 * Scenario data lives in the test files; this module only holds mechanics.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const CLI = join(REPO_ROOT, 'dist', 'index.js');
export const HAS_DIST = existsSync(CLI);

/** An address nothing listens on — and the preload below makes sure nothing even tries. */
export const UNROUTABLE_API_URL = 'http://127.0.0.1:9';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Parsed stdout (or stderr) JSON when the output is JSON, else null. */
  json: any;
}

/**
 * Preload (`node --import`) that records and then throws on every outbound connection:
 * `fetch`, and raw sockets (which covers `http`/`https`). The record is the proof that
 * "no network" is more than "the unroutable address happened to refuse".
 */
const NET_TRAP = `
import { appendFileSync } from 'node:fs';
import net from 'node:net';
const log = process.env.ORBITMAP_TEST_NET_LOG;
const hit = (what) => {
  appendFileSync(log, what + '\\n');
  throw new Error('network access is blocked in this test: ' + what);
};
globalThis.fetch = (...args) => hit('fetch ' + String(args[0]));
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  hit('socket ' + JSON.stringify(args[0]));
  return connect.apply(this, args);
};
`;

export interface Sandbox {
  root: string;
  /** `$HOME` of every run — the tmp root itself, so the config walk-up stays inside it. */
  home: string;
  project: string;
  workspace: string;
  netLog: string;
  /** Run the built CLI with `ORBITMAP_*` scrubbed, no API key, the unroutable API URL. */
  run(args: string[], cwd?: string): Promise<RunResult>;
  /** Run plain `node <args>` under the same scrubbed env and network trap (trap control). */
  runNode(args: string[]): Promise<RunResult>;
  /** Run and throw (with both streams) unless the CLI exited 0. */
  runOk(args: string[], cwd?: string): Promise<RunResult>;
  /** Outbound connection attempts recorded by the trap (empty = none). */
  networkAttempts(): Promise<string[]>;
  cleanup(): Promise<void>;
}

function parseJson(text: string): any {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * A fresh sandbox: temp HOME, a project directory, no API key, `ORBITMAP_API_URL` at the
 * unroutable address, and the network trap preloaded. The workspace is NOT initialised —
 * the caller runs `init --local` itself (the walkthrough's first step).
 */
export async function createSandbox(): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), 'orbitmap-cli-sandbox-'));
  const project = join(root, 'project');
  const workspace = join(root, 'orbit-data');
  const netLog = join(root, 'net-attempts.log');
  const trap = join(root, 'net-trap.mjs');
  await mkdir(project, { recursive: true });
  await writeFile(trap, NET_TRAP, 'utf-8');

  const exec = (argv: string[], cwd: string): Promise<RunResult> => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('ORBITMAP_')) delete env[key];
    }
    delete env['XDG_CONFIG_HOME'];
    env['HOME'] = root;
    env['USERPROFILE'] = root;
    env['ORBITMAP_CONFIG_HOME'] = join(root, '.orbitmap');
    env['ORBITMAP_API_URL'] = UNROUTABLE_API_URL;
    env['ORBITMAP_TEST_NET_LOG'] = netLog;
    env['NODE_OPTIONS'] = `--import=${pathToFileURL(trap).href}`;

    return new Promise((res, rej) => {
      const child = spawn(process.execPath, argv, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => (stderr += String(chunk)));
      child.on('error', rej);
      child.on('close', (code) =>
        res({ code: code ?? 0, stdout, stderr, json: parseJson(stdout) ?? parseJson(stderr) }),
      );
    });
  };

  const run = (args: string[], cwd: string = project): Promise<RunResult> =>
    exec([CLI, ...args], cwd);

  return {
    root,
    home: root,
    project,
    workspace,
    netLog,
    run,
    runNode: (args) => exec(args, project),
    async runOk(args, cwd) {
      const result = await run(args, cwd);
      if (result.code !== 0) {
        throw new Error(
          `\`orbitmap ${args.join(' ')}\` exited ${result.code}\n` +
            `stdout: ${result.stdout}\nstderr: ${result.stderr}`,
        );
      }
      return result;
    },
    async networkAttempts() {
      if (!existsSync(netLog)) return [];
      return (await readFile(netLog, 'utf-8')).split('\n').filter(Boolean);
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

/** `init --local` — the files-mode workspace every scenario starts from. */
export async function initFilesWorkspace(sandbox: Sandbox, area = 'Web App'): Promise<void> {
  await sandbox.runOk([
    'init',
    '--local',
    '--workspace',
    sandbox.workspace,
    '--workspace-name',
    'Skills Proof',
    '--area',
    area,
    '--no-skills',
  ]);
}
