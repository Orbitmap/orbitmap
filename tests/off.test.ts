/**
 * `orbitmap off` / `orbitmap on` — switch OrbitMap off for one folder.
 *
 * Pinned here:
 * - `off` merges `disabled: true` into the folder's `.orbitmap/config.json` and writes the
 *   "OrbitMap is off" block into its `CLAUDE.md` and `AGENTS.md`, keeping what is there;
 *   a second `off` changes nothing.
 * - `on` takes both away again: the block leaves each file (which is deleted only when the
 *   block was all of it), the `disabled` key leaves the config (deleted too when nothing else
 *   was in it), and it works from a sub-folder of the switched-off folder.
 * - The refusal: every top-level command but the exempt few refuses in an off folder and in
 *   every folder below it.
 * - `init` in an off folder asks before turning OrbitMap back on; a scripted `init` refuses.
 * - `uninstall --project` removes the block as well.
 *
 * Hermetic: `os.homedir()` is mocked into a tmpdir, the OrbitMap home is redirected inside
 * it, and `fetch` throws — nothing here may reach the network or the developer's real home.
 * The last section spawns `dist/index.js` for the Commander wiring (the `preAction` hook in
 * `src/index.ts`, which no in-process test can reach because `index.ts` parses argv at import
 * time) and therefore requires a build (`npm run build`, or `npm run verify`).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const {
  OFF_BLOCK,
  OFF_EXEMPT_COMMANDS,
  OFF_MARKERS,
  OFF_REFUSAL,
  isFolderOff,
  offCommand,
  offRefusal,
  onCommand,
} = await import('../src/commands/off.js');
const { initCommand } = await import('../src/commands/init.js');
const { uninstallCommand } = await import('../src/commands/uninstall.js');
const { readProjectConfigFile } = await import('../src/project-config.js');

const ENV_KEYS = [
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
/** The folder every scenario switches off; it lives under the fake `$HOME`. */
let folder: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
let fetchSpy: ReturnType<typeof vi.spyOn>;

const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;

function output(): string {
  return logs.join('\n');
}

function read(file: string): string {
  return readFileSync(file, 'utf-8');
}

function configFile(dir: string = folder): string {
  return join(dir, '.orbitmap', 'config.json');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(read(file)) as Record<string, unknown>;
}

/** A scripted, non-TTY stdin delivering `lines`, then ending. */
function scriptStdin(lines: string[]): void {
  const stream = Readable.from([lines.map((l) => `${l}\n`).join('')]) as unknown as NodeJS.ReadStream;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-off-')));
  home = join(root, 'home');
  folder = join(home, 'code', 'project');
  mkdirSync(folder, { recursive: true });
  fakeHomedir.dir = home;

  originalCwd = process.cwd();
  process.chdir(folder);

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env['ORBITMAP_CONFIG_HOME'] = join(home, '.orbitmap');

  logs = [];
  for (const channel of ['log', 'error', 'warn'] as const) {
    vi.spyOn(console, channel).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    logs.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);

  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('network is not allowed in tests/off.test.ts');
  });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  Object.defineProperty(process, 'stdin', realStdin);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fakeHomedir.dir = '';
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

// ── off ────────────────────────────────────────────────────────────────────────

describe('orbitmap off', () => {
  it('writes the config flag and the block into CLAUDE.md and AGENTS.md', async () => {
    await offCommand();

    expect(readJson(configFile())['disabled']).toBe(true);
    expect(readProjectConfigFile(configFile())?.disabled).toBe(true);
    for (const name of ['CLAUDE.md', 'AGENTS.md']) {
      expect(read(join(folder, name))).toBe(`${OFF_BLOCK}\n`);
    }
    expect(output()).toContain(
      `OrbitMap is off in ${folder}. Run \`orbitmap on\` to turn it back on.`,
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('keeps the existing CLAUDE.md content and the existing config keys', async () => {
    writeFileSync(join(folder, 'CLAUDE.md'), '# My project\n\nMy own rules.\n', 'utf-8');
    mkdirSync(join(folder, '.orbitmap'), { recursive: true });
    writeFileSync(configFile(), JSON.stringify({ agent: 'lab', mode: 'cloud' }), 'utf-8');

    await offCommand();

    const claude = read(join(folder, 'CLAUDE.md'));
    expect(claude.startsWith('# My project\n\nMy own rules.\n')).toBe(true);
    expect(claude).toContain(OFF_BLOCK);
    expect(readJson(configFile())).toMatchObject({ agent: 'lab', mode: 'cloud', disabled: true });
  });

  it('is idempotent — a second off changes nothing', async () => {
    writeFileSync(join(folder, 'CLAUDE.md'), '# My project\n', 'utf-8');
    await offCommand();
    const first = {
      claude: read(join(folder, 'CLAUDE.md')),
      agents: read(join(folder, 'AGENTS.md')),
      config: read(configFile()),
    };

    await offCommand();

    expect(read(join(folder, 'CLAUDE.md'))).toBe(first.claude);
    expect(read(join(folder, 'AGENTS.md'))).toBe(first.agents);
    expect(read(configFile())).toBe(first.config);
    expect(read(join(folder, 'CLAUDE.md')).split(OFF_MARKERS.start)).toHaveLength(2);
  });

  it('does not touch an OrbitMap instructions block already in the file', async () => {
    const ours = '<!-- ORBITMAP_START v0.17.0 -->\n## OrbitMap\nbody\n<!-- ORBITMAP_END -->\n';
    writeFileSync(join(folder, 'CLAUDE.md'), ours, 'utf-8');

    await offCommand();
    expect(read(join(folder, 'CLAUDE.md'))).toBe(`${ours}\n${OFF_BLOCK}\n`);

    await onCommand();
    expect(read(join(folder, 'CLAUDE.md'))).toBe(ours);
  });

  it('refuses in the home directory, whose .orbitmap/ is the machine-wide config', async () => {
    mkdirSync(join(home, '.orbitmap'), { recursive: true });
    writeFileSync(join(home, '.orbitmap', 'config.json'), '{}', 'utf-8');

    await offCommand({ cwd: home });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('machine-wide OrbitMap config');
    expect(existsSync(join(home, 'CLAUDE.md'))).toBe(false);
    expect(readJson(join(home, '.orbitmap', 'config.json'))['disabled']).toBeUndefined();
  });
});

// ── on ─────────────────────────────────────────────────────────────────────────

describe('orbitmap on', () => {
  it('removes both blocks and deletes the files that off alone created', async () => {
    await offCommand();
    await onCommand();

    expect(existsSync(join(folder, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(folder, 'AGENTS.md'))).toBe(false);
    // The config held nothing but the flag, so it (and the empty .orbitmap/) goes too.
    expect(existsSync(configFile())).toBe(false);
    expect(existsSync(join(folder, '.orbitmap'))).toBe(false);
    expect(isFolderOff(folder)).toBe(false);
    expect(output()).toContain(`OrbitMap is on again in ${folder}.`);
  });

  it('keeps the user content and the other config keys', async () => {
    writeFileSync(join(folder, 'CLAUDE.md'), '# My project\n\nMy own rules.\n', 'utf-8');
    writeFileSync(join(folder, 'AGENTS.md'), '# Codex notes\n', 'utf-8');
    mkdirSync(join(folder, '.orbitmap'), { recursive: true });
    writeFileSync(configFile(), JSON.stringify({ agent: 'lab' }), 'utf-8');

    await offCommand();
    await onCommand();

    expect(read(join(folder, 'CLAUDE.md'))).toBe('# My project\n\nMy own rules.\n');
    expect(read(join(folder, 'AGENTS.md'))).toBe('# Codex notes\n');
    const config = readJson(configFile());
    expect(config['agent']).toBe('lab');
    expect('disabled' in config).toBe(false);
  });

  it('turns the folder back on from a sub-folder of it', async () => {
    await offCommand();
    const nested = join(folder, 'packages', 'api');
    mkdirSync(nested, { recursive: true });

    await onCommand({ cwd: nested });

    expect(isFolderOff(folder)).toBe(false);
    expect(isFolderOff(nested)).toBe(false);
    expect(existsSync(join(folder, 'CLAUDE.md'))).toBe(false);
    expect(output()).toContain(`OrbitMap is on again in ${folder}.`);
  });

  it('says so when nothing was off', async () => {
    await onCommand();
    expect(output()).toContain('nothing to change');
    expect(process.exitCode).toBeUndefined();
  });
});

// ── The refusal ────────────────────────────────────────────────────────────────

describe('the refusal in an off folder', () => {
  it('refuses `tasks` with the message', async () => {
    await offCommand();
    expect(offRefusal('tasks', folder)).toBe(OFF_REFUSAL);
    // The refusal names the way back.
    expect(OFF_REFUSAL).toContain('orbitmap on');
  });

  it('lets on, off, uninstall, init, setup-agent and help through', async () => {
    await offCommand();
    for (const command of ['on', 'off', 'uninstall', 'init', 'setup-agent', 'help']) {
      expect(OFF_EXEMPT_COMMANDS).toContain(command);
      expect(offRefusal(command, folder)).toBeUndefined();
    }
  });

  it('a nested sub-folder inherits it', async () => {
    await offCommand();
    const nested = join(folder, 'src', 'deep');
    mkdirSync(nested, { recursive: true });
    expect(offRefusal('tasks', nested)).toBe(OFF_REFUSAL);
  });

  it('a sub-folder with a config of its own still inherits it (the walk-up is per field)', async () => {
    await offCommand();
    const area = join(folder, 'packages', 'api');
    mkdirSync(join(area, '.orbitmap'), { recursive: true });
    writeFileSync(configFile(area), JSON.stringify({ area: 'api' }), 'utf-8');
    expect(offRefusal('task', area)).toBe(OFF_REFUSAL);
  });

  it('nothing is refused in a folder that is not off', () => {
    expect(offRefusal('tasks', folder)).toBeUndefined();
  });
});

// ── init in an off folder ──────────────────────────────────────────────────────

describe('init in an off folder', () => {
  it('asks to turn OrbitMap back on; no → exit 0 with nothing written', async () => {
    await offCommand();
    const before = {
      claude: read(join(folder, 'CLAUDE.md')),
      config: read(configFile()),
    };
    scriptStdin(['n']);

    await initCommand({});

    expect(output()).toContain('OrbitMap is off here. Turn it back on? [y/N]');
    expect(process.exitCode).toBeUndefined();
    expect(read(join(folder, 'CLAUDE.md'))).toBe(before.claude);
    expect(read(configFile())).toBe(before.config);
    expect(existsSync(join(home, '.orbitmap', 'credentials.json'))).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('an empty answer is no', async () => {
    await offCommand();
    scriptStdin([]);

    await initCommand({});

    expect(isFolderOff(folder)).toBe(true);
    expect(output()).not.toContain('OrbitMap CLI Setup');
  });

  it('yes → turns it back on, then continues with the setup', async () => {
    await offCommand();
    scriptStdin(['y']);

    await initCommand({ cloud: true });

    expect(isFolderOff(folder)).toBe(false);
    expect(existsSync(join(folder, 'CLAUDE.md'))).toBe(false);
    expect(output()).toContain(`OrbitMap is on again in ${folder}.`);
    // The setup itself continued — here it stops at the (unanswered) API key question.
    expect(output()).toContain('OrbitMap CLI Setup');
  });

  it('a scripted run (--key) refuses with the refusal text and writes nothing', async () => {
    await offCommand();
    const config = read(configFile());

    await initCommand({ key: 'orbitmap_off_test_key' });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain(OFF_REFUSAL);
    expect(read(configFile())).toBe(config);
    expect(existsSync(join(home, '.orbitmap', 'credentials.json'))).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ── uninstall ──────────────────────────────────────────────────────────────────

describe('uninstall --project in an off folder', () => {
  it('removes the off block, keeping the user content', async () => {
    writeFileSync(join(folder, 'CLAUDE.md'), '# My project\n', 'utf-8');
    await offCommand();

    await uninstallCommand({ project: true, yes: true, cwd: folder, homeDir: home });

    expect(read(join(folder, 'CLAUDE.md'))).toBe('# My project\n');
    expect(existsSync(join(folder, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(folder, '.orbitmap'))).toBe(false);
    expect(output()).toContain('Removed the "OrbitMap is off" block from CLAUDE.md.');
  });
});

// ── Commander wiring, through the real binary ──────────────────────────────────

/**
 * Requires a build (`npm run build`, or `npm run verify`): the refusal lives in the
 * `preAction` hook of `src/index.ts`, which calls `program.parse()` at import time.
 */
describe('off / on — Commander wiring (spawned binary)', () => {
  const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist', 'index.js');

  let server: Server;
  let baseUrl: string;
  let received: string[];

  beforeEach(async () => {
    received = [];
    server = createServer((req, res) => {
      received.push(`${req.method ?? ''} ${req.url ?? ''}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [], meta: { count: 0 } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api/agent`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function run(
    args: string[],
    cwd: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('ORBITMAP_') || key === 'CODEX_HOME' || key === 'XDG_CONFIG_HOME') {
        delete env[key];
      }
    }
    env['HOME'] = home;
    env['USERPROFILE'] = home;
    env['ORBITMAP_CONFIG_HOME'] = join(home, '.orbitmap');
    env['ORBITMAP_MODE'] = 'cloud';
    env['ORBITMAP_API_KEY'] = 'test-key';
    env['ORBITMAP_API_URL'] = baseUrl;
    env['ORBITMAP_AREA'] = 'orbitmap-cli';

    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd,
        env,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => void (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => void (stderr += String(chunk)));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
  }

  it('off, then `tasks` refuses with exit 1 and the message, without a request', async () => {
    const off = await run(['off'], folder);
    expect(off.code).toBe(0);
    expect(off.stdout).toContain(`OrbitMap is off in ${folder}.`);

    const tasks = await run(['tasks'], folder);
    expect(tasks.code).toBe(1);
    expect(tasks.stderr).toContain(OFF_REFUSAL);
    expect(received).toEqual([]);
  });

  it('a nested sub-folder refuses too, subcommands included', async () => {
    await run(['off'], folder);
    const nested = join(folder, 'src');
    mkdirSync(nested, { recursive: true });

    const tasks = await run(['tasks'], nested);
    expect(tasks.code).toBe(1);
    expect(tasks.stderr).toContain(OFF_REFUSAL);

    const show = await run(['task', 'show', 'TS-abc123'], nested);
    expect(show.code).toBe(1);
    expect(show.stderr).toContain(OFF_REFUSAL);
    expect(received).toEqual([]);
  });

  it('on, off and uninstall still run; after on, commands run again', async () => {
    await run(['off'], folder);
    expect((await run(['off'], folder)).code).toBe(0);

    const on = await run(['on'], folder);
    expect(on.code).toBe(0);
    expect(on.stdout).toContain(`OrbitMap is on again in ${folder}.`);

    const tasks = await run(['tasks'], folder);
    expect(tasks.stderr).not.toContain(OFF_REFUSAL);
    expect(received.length).toBeGreaterThan(0);

    await run(['off'], folder);
    // Not interactive, so uninstall only lists what it would remove — enough to prove it is
    // not refused and that it sees the block. (`--yes` is not passed: the program-level
    // `--yes` option swallows it before `uninstall` sees it.)
    const uninstall = await run(['uninstall', '--project'], folder);
    expect(uninstall.code).toBe(0);
    expect(uninstall.stderr).not.toContain(OFF_REFUSAL);
    expect(uninstall.stdout).toContain('the "OrbitMap is off" block');
  });
});
