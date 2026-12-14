/**
 * The stale-CLI setup guard: `init` and `setup-agent` refuse
 * to write from a CLI older than the published `latest` unless the user continues, and
 * `uninstall` never asks the registry at all.
 *
 * Exercised through the real `initCommand` / `setupAgentCommand` / `uninstallCommand`.
 * Hermetic: `os.homedir()` is a tmpdir, the OrbitMap home is inside it, the registry is a
 * loopback HTTP server named by `ORBITMAP_REGISTRY_URL` (which is also what lets the lookup
 * run under vitest at all), the OrbitMap API is a stubbed `fetch` router, the install kind
 * is stubbed (a vitest run would otherwise classify as `local`), and the y/N question is
 * stubbed — no TTY, no network beyond 127.0.0.1, no real home.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentPresence } from '../src/agent-presence.js';
import type { InstallKind } from '../src/version.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));
const kindStub = vi.hoisted(() => ({ value: 'global' as InstallKind }));
const promptStub = vi.hoisted(() => ({
  interactive: false,
  answer: false,
  questions: [] as string[],
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('../src/version.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/version.js')>();
  return { ...actual, installKind: (): InstallKind => kindStub.value };
});

vi.mock('../src/write-target.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/write-target.js')>();
  return {
    ...actual,
    canAskUser: (): boolean => promptStub.interactive,
    askYesNo: async (question: string): Promise<boolean> => {
      promptStub.questions.push(question);
      return promptStub.answer;
    },
  };
});

const OFF = { terminal: false, desktop: false, marker: false };
vi.mock('../src/agent-presence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/agent-presence.js')>();
  return {
    ...actual,
    detectInstalledAgents: (): AgentPresence => ({
      claude: { ...OFF, terminal: true },
      codex: { ...OFF },
      cursor: { ...OFF },
    }),
  };
});

const { initCommand } = await import('../src/commands/init.js');
const { setupAgentCommand } = await import('../src/commands/setup-agent.js');
const { uninstallCommand } = await import('../src/commands/uninstall.js');
const { CLI_VERSION } = await import('../src/agent-instructions.js');
const { readState } = await import('../src/cli-state.js');
const { ORBITMAP_DIR } = await import('../src/paths.js');

const LATEST = '99.0.0';
const API_KEY = 'orbitmap_stale_guard_secret_key';

const ENV_KEYS = [
  'CI',
  'ORBITMAP_NO_UPDATE_NOTIFIER',
  'ORBITMAP_REGISTRY_URL',
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_WORKSPACE_ID',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
] as const;

let root: string;
let home: string;
let dir: string;
let originalCwd: string;
let originalArgv: string[];
let savedEnv: Record<string, string | undefined>;
let stderr: string[];
let logs: string[];
let registryMode: 'stale' | 'current' | 'offline';
let registryServer: Server;
let registrySockets: Set<Socket>;
let REGISTRY: string;
/** Full URLs the registry stub was asked for, in order. */
let registryRequests: string[];
let fetchSpy: MockInstance<typeof fetch>;
const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Every outgoing request: registry and API alike. */
function urls(): string[] {
  return [...registryCalls(), ...apiCalls()];
}

function registryCalls(): string[] {
  return [...registryRequests];
}

function apiCalls(): string[] {
  return fetchSpy.mock.calls.map((call) => String(call[0]));
}

/** Nothing setup would write: no project config, no credentials, no skills, no block. */
function expectNothingWritten(): void {
  expect(existsSync(join(dir, ORBITMAP_DIR))).toBe(false);
  expect(existsSync(join(home, ORBITMAP_DIR, 'credentials.json'))).toBe(false);
  expect(existsSync(join(home, ORBITMAP_DIR, 'config.json'))).toBe(false);
  expect(existsSync(join(home, '.claude'))).toBe(false);
  expect(existsSync(join(home, '.codex'))).toBe(false);
  expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
}

const GAP = `This is orbitmap ${CLI_VERSION}; the latest is ${LATEST}.`;
const QUESTION = `Continue with ${CLI_VERSION} anyway? [y/N] `;
const STOPPED = 'Stopped — nothing was written.';
const STOPPED_SCRIPTED = `Stopped — nothing was written. Re-run with --skip-update-check to use ${CLI_VERSION}.`;

beforeEach(async () => {
  registryRequests = [];
  registrySockets = new Set();
  registryServer = createServer((req, res) => {
    registryRequests.push(`${REGISTRY}${req.url ?? ''}`);
    // Offline: the connection dies under the request, as an unreachable registry would.
    if (registryMode === 'offline') {
      req.socket.destroy();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: 'orbitmap', version: registryMode === 'stale' ? LATEST : CLI_VERSION }));
  });
  registryServer.on('connection', (socket) => {
    registrySockets.add(socket);
    socket.on('close', () => registrySockets.delete(socket));
  });
  await new Promise<void>((resolve) => registryServer.listen(0, '127.0.0.1', resolve));
  REGISTRY = `http://127.0.0.1:${(registryServer.address() as AddressInfo).port}`;

  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-stale-guard-')));
  home = join(root, 'home');
  dir = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(dir, { recursive: true });
  fakeHomedir.dir = home;

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env['ORBITMAP_CONFIG_HOME'] = join(home, ORBITMAP_DIR);
  process.env['ORBITMAP_REGISTRY_URL'] = REGISTRY;

  originalCwd = process.cwd();
  process.chdir(dir);
  originalArgv = process.argv;

  kindStub.value = 'global';
  promptStub.interactive = false;
  promptStub.answer = false;
  promptStub.questions = [];
  registryMode = 'stale';

  stderr = [];
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr.push(args.map(String).join(' '));
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write);

  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/areas')) return json({ data: [], meta: { count: 0 } });
    if (url.includes('/context')) return json({ data: { agent: { name: 'Test Agent', slug: 'test-agent' } } });
    return json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404);
  });
});

afterEach(async () => {
  for (const socket of registrySockets) socket.destroy();
  await new Promise<void>((resolve) => registryServer.close(() => resolve()));
  vi.restoreAllMocks();
  Object.defineProperty(process, 'stdin', realStdin);
  process.chdir(originalCwd);
  process.argv = originalArgv;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fakeHomedir.dir = '';
  rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

describe('interactive — the question, and Enter stops with nothing written', () => {
  it('init: shows the gap and the update command, asks, and Enter stops with exit 0', async () => {
    promptStub.interactive = true;
    promptStub.answer = false; // Enter → the [y/N] default

    await initCommand({ skills: false });

    expect(registryCalls()).toEqual([`${REGISTRY}/orbitmap/latest`]);
    expect(stderr).toEqual([GAP, 'Update first: npm i -g orbitmap@latest', STOPPED]);
    expect(promptStub.questions).toEqual([QUESTION]);
    expect(apiCalls()).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);
    // The live lookup refreshed the cache, and nothing else was written.
    expect(readState().update_check?.latest).toBe(LATEST);
    expectNothingWritten();
  });

  it('setup-agent: y proceeds and installs', async () => {
    promptStub.interactive = true;
    promptStub.answer = true;

    await setupAgentCommand({ agent: 'claude', scope: 'user' });

    expect(promptStub.questions).toEqual([QUESTION]);
    expect(stderr).not.toContain(STOPPED);
    expect(existsSync(join(home, '.claude', 'skills', 'orbitmap', 'SKILL.md'))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

describe('non-interactive — two lines, the scripted stop, exit 1', () => {
  it('init --key: never asks, prints the copy, exits 1, writes nothing', async () => {
    promptStub.interactive = true; // a TTY is not enough: --key makes init scripted

    await initCommand({ key: API_KEY, skills: false });

    expect(promptStub.questions).toEqual([]);
    expect(stderr).toEqual([GAP, 'Update first: npm i -g orbitmap@latest', STOPPED_SCRIPTED]);
    expect(process.exitCode).toBe(1);
    expect(apiCalls()).toEqual([]);
    expectNothingWritten();
  });

  it('setup-agent without a TTY: exit 1 with the scripted copy', async () => {
    await setupAgentCommand({ agent: 'claude', scope: 'user' });

    expect(stderr).toEqual([GAP, 'Update first: npm i -g orbitmap@latest', STOPPED_SCRIPTED]);
    expect(process.exitCode).toBe(1);
    expectNothingWritten();
  });

  it('npx: the update command re-runs the original command line, with the key masked', async () => {
    kindStub.value = 'npx';
    process.argv = [
      process.execPath,
      '/tmp/.npm/_npx/abc/node_modules/orbitmap/dist/index.js',
      'init',
      '--key',
      API_KEY,
      '--area',
      'web',
      `--token=${API_KEY}`,
    ];

    await initCommand({ key: API_KEY, area: 'web', skills: false });

    expect(stderr).toEqual([
      GAP,
      'Update first: npx orbitmap@latest init --key <api-key> --area web --token=<api-key>',
      STOPPED_SCRIPTED,
    ]);
    expect(stderr.join('\n')).not.toContain(API_KEY);
    expect(process.exitCode).toBe(1);
  });

  // Security: the echoed command line must never carry a credential, whatever form it was typed in.
  it('npx: database URLs and keys are masked in every form, and a bare --postgres keeps the next flag', async () => {
    kindStub.value = 'npx';
    process.argv = [
      process.execPath,
      '/tmp/.npm/_npx/abc/node_modules/orbitmap/dist/index.js',
      'init',
      '--postgres',
      '--area',
      'web',
      '--database-url',
      'postgres://u:pw-one@h/db',
      '--postgres=postgres://u:pw-two@h/db',
      "--key=secret with 'quote",
      '--postgres',
      'postgres://u:pw-three@h/db',
    ];

    await initCommand({ skills: false });

    expect(stderr[1]).toBe(
      'Update first: npx orbitmap@latest init --postgres --area web --database-url <database-url> ' +
        '--postgres=<database-url> --key=<api-key> --postgres <database-url>',
    );
    expect(stderr.join('\n')).not.toMatch(/pw-|secret/);
  });
});

describe('when the guard steps aside', () => {
  it('--skip-update-check: no registry request at all, init goes straight to the key check', async () => {
    await initCommand({ key: API_KEY, skills: false, skipUpdateCheck: true });

    expect(registryCalls()).toEqual([]);
    expect(apiCalls().some((u) => u.includes('/areas'))).toBe(true);
    expect(stderr).not.toContain(STOPPED_SCRIPTED);
  });

  it('--skip-update-check on setup-agent: no fetch, installs', async () => {
    await setupAgentCommand({ agent: 'claude', scope: 'user', skipUpdateCheck: true });

    expect(urls()).toEqual([]);
    expect(existsSync(join(home, '.claude', 'skills', 'orbitmap', 'SKILL.md'))).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('offline: proceeds silently', async () => {
    registryMode = 'offline';

    await initCommand({ key: API_KEY, skills: false });

    expect(registryCalls()).toHaveLength(1);
    expect(apiCalls().some((u) => u.includes('/areas'))).toBe(true);
    expect(stderr.join('\n')).not.toContain('the latest is');
    expect(readState().update_check).toBeUndefined();
  });

  it('current CLI: proceeds silently and refreshes the cache', async () => {
    registryMode = 'current';

    await setupAgentCommand({ agent: 'claude', scope: 'user' });

    expect(registryCalls()).toHaveLength(1);
    expect(stderr.join('\n')).not.toContain('the latest is');
    expect(readState().update_check?.latest).toBe(CLI_VERSION);
    expect(existsSync(join(home, '.claude', 'skills', 'orbitmap', 'SKILL.md'))).toBe(true);
  });

  it('dev install: never fetches, never refuses', async () => {
    kindStub.value = 'dev';

    await setupAgentCommand({ agent: 'claude', scope: 'user' });

    expect(urls()).toEqual([]);
    expect(existsSync(join(home, '.claude', 'skills', 'orbitmap', 'SKILL.md'))).toBe(true);
  });

  it('CI / opt-out: no fetch', async () => {
    process.env['CI'] = '1';
    await setupAgentCommand({ agent: 'claude', scope: 'user' });
    delete process.env['CI'];
    process.env['ORBITMAP_NO_UPDATE_NOTIFIER'] = '1';
    await setupAgentCommand({ agent: 'claude', scope: 'user' });

    expect(urls()).toEqual([]);
  });
});

describe('uninstall', () => {
  it('never asks the registry, even from a stale CLI', async () => {
    await uninstallCommand({ project: true, yes: true, cwd: dir, homeDir: home });

    expect(urls()).toEqual([]);
    expect(stderr.join('\n')).not.toContain('the latest is');
  });
});
