/**
 * `orbitmap init`, both paths, under ADR 0002 (`docs/adr/0002-project-scoped-config.md`).
 *
 * What changed, and what this file therefore asserts:
 *
 * - The cloud path writes `<root>/.orbitmap/config.json` by default; `--global` opts into the
 *   machine-wide file. Neither ever holds the API key — that goes to `credentials.json`
 *   under an agent profile name. Under schema v2 that file is **workspace-first**: it records
 *   `workspace` plus an `areas` directory map and never an `area` field (see
 *   `tests/init-workspace.test.ts` for the layout itself).
 * - The local path writes a **project** config (`mode: "local"`) and still nothing
 *   machine-wide. No "first-run convenience" fills the global `area`: that is the problem
 *   the ADR exists to prevent (a local `init` in one repository silently becoming the
 *   fallback area of every other project on the machine).
 * - Both writes merge into what is already on disk rather than replacing it.
 *
 * **Hermetic by construction.** `os.homedir()` is mocked to a tmpdir *and*
 * `ORBITMAP_CONFIG_HOME` points inside it, so the OrbitMap home is a tmpdir twice over.
 * Nothing here reads or writes the developer's real `~/.orbitmap` — mocking a single save
 * function is not enough, because the real `init` running underneath would still write
 * agent profiles into the real `~/.orbitmap/credentials.json`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PassThrough, Readable } from 'node:stream';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { area, mockCloudApi, WORKSPACE } from './support/cloud-api-mock.js';
import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { setWorkspaceFlag } from '../src/workspace-resolve.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand, askMode, modeChoices, localInit, closePrompts } = await import('../src/commands/init.js');
const { credentialsPath, globalConfigWritePath, ORBITMAP_DIR } = await import('../src/paths.js');
const { saveDatabaseCredentials } = await import('../src/credentials.js');
const { CURRENT_SCHEMA_VERSION } = await import('../src/config.js');

const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
  'ORBITMAP_DATABASE_URL',
] as const;

/** The API key used by the cloud tests. Never appears in a file this CLI commits, and
 *  never on stdout — both are asserted below. */
const API_KEY = 'orbitmap_init_test_key';

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];

/** The fake `$HOME`; the project lives *under* it, like a real checkout does. */
function projectDir(): string {
  return join(home, 'project');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

function projectConfigPath(): string {
  return join(projectDir(), ORBITMAP_DIR, 'config.json');
}

/** Everything printed by `init`, as one string. */
function output(): string {
  return logs.join('\n');
}

/** Feed scripted answers to the readline prompts. */
function scriptStdin(lines: string[]): void {
  const stream = Readable.from([lines.map((l) => `${l}\n`).join('')]) as unknown as NodeJS.ReadStream;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

/**
 * A realistic area uuid. Deliberately NOT slug-shaped: an earlier version of this harness used
 * `id: 'my-app'`, which made a uuid and a slug indistinguishable in the assertions and let
 * `init` write the uuid into the committable config unnoticed.
 */
const AREA_UUID = '019c9505-f289-734c-b76f-a27d62314089';

/**
 * A successful cloud API for the scripted cloud path: `GET /areas` (validation + discovery)
 * and `GET /context` (the agent's identity).
 *
 * `agent.slug` is what the real API returns and what a config file records; pass
 * `agent: { name }` alone to simulate a provider old enough to omit it.
 */
function mockCloud(
  entry?: { name: string; id: string; slug?: string },
  agent: { name: string; slug?: string } | null = { name: 'Test Agent', slug: 'test-agent' },
): ReturnType<typeof vi.spyOn> {
  return mockCloudApi({
    areas: entry ? [area(entry.slug ?? entry.id, { id: entry.id, name: entry.name })] : [],
    agent,
  });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-init-')));
  home = join(root, 'home');
  mkdirSync(projectDir(), { recursive: true });
  fakeHomedir.dir = home;

  originalCwd = process.cwd();
  process.chdir(projectDir());

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // Belt and braces: even if the homedir mock were bypassed, every config/credential write
  // still lands in the tmpdir.
  process.env['ORBITMAP_CONFIG_HOME'] = join(home, ORBITMAP_DIR);

  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  // `initCommand` closes the shared readline interface itself (its own `finally`); direct
  // `askMode`/`localInit` calls in this file do not go through that, so without this the
  // next test's `scriptStdin` can race a still-open interface bound to the previous test's
  // (already-ended) stream and read `undefined` instead of the new answers.
  closePrompts();
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fakeHomedir.dir = '';
  rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

/** Every directory the files-mode scaffold must create. */
function expectScaffold(ws: string, areaSlug: string): void {
  expect(existsSync(join(ws, 'workspace.yml'))).toBe(true);
  for (const dir of ['missions', 'intents', 'ideas', 'docs', 'inbox/tasks', 'inbox/issues', 'vibes', 'areas']) {
    expect(existsSync(join(ws, dir))).toBe(true);
  }
  expect(existsSync(join(ws, 'areas', areaSlug, 'area.yml'))).toBe(true);
}

/** Neither config file exists — the state a *failed* `init` must leave behind. */
function expectNoConfigFilesWritten(): void {
  expect(existsSync(globalConfigWritePath())).toBe(false);
  expect(existsSync(projectConfigPath())).toBe(false);
}

/** Nothing machine-wide — the invariant every local `init` keeps (ADR 0002). */
function expectNoGlobalConfig(): void {
  expect(existsSync(globalConfigWritePath())).toBe(false);
}

/**
 * What a local `init` writes to the project: its own declaration of the mode plus the
 * schema-v2 `areas` map saying this directory is the first area. No `area` field (schema v2
 * pins directories) and no `workspace` (local mode's workspace is a directory, not a slug).
 */
function expectLocalProjectConfig(areaSlug: string): void {
  expectNoGlobalConfig();
  expect(readJson(projectConfigPath())).toEqual({
    schema_version: CURRENT_SCHEMA_VERSION,
    mode: 'local',
    areas: { '.': areaSlug },
  });
}

describe('init --local (scripted)', () => {
  it('scaffolds an external workspace and declares local mode in the project config', async () => {
    const ws = join(root, 'ws');

    await initCommand({ local: true, workspace: ws, workspaceName: 'Demo', skills: false });

    expectScaffold(ws, 'project');
    expect(readFileSync(join(ws, 'workspace.yml'), 'utf-8')).toContain('name: Demo');
    // ADR 0002: nothing that could flip *another* project's mode or area is written anywhere.
    // The declaration is project-scoped; the area lives in the workspace this init created.
    expectLocalProjectConfig('project');
    expect(readFileSync(join(ws, 'workspace.yml'), 'utf-8')).toContain('default_area: project');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('leaves an existing global config byte-for-byte intact', async () => {
    // The leftover config of an unrelated cloud project on the same machine.
    const globalFile = globalConfigWritePath();
    mkdirSync(join(globalFile, '..'), { recursive: true });
    const before = JSON.stringify(
      { schema_version: CURRENT_SCHEMA_VERSION, agent: 'cloud-bot', area: 'cloud-area' },
      null,
      2,
    );
    writeFileSync(globalFile, before, 'utf-8');

    await initCommand({ local: true, workspace: join(root, 'ws'), skills: false });

    expect(readFileSync(globalFile, 'utf-8')).toBe(before);
    // The project declared itself local — in its own file, which is the whole point.
    expect(readJson(projectConfigPath())).toMatchObject({ mode: 'local' });
  });

  it('writes NOTHING to the global config — no first-run area convenience', async () => {
    // A local `init` that filled an absent global `area` "as a first-run convenience" would
    // be precisely the ADR 0002 bug — every *other* project on the machine would then
    // resolve this repository's area by default.
    expect(existsSync(globalConfigWritePath())).toBe(false);

    await initCommand({
      local: true,
      workspace: join(root, 'ws'),
      area: 'My App',
      skills: false,
    });

    expect(existsSync(globalConfigWritePath())).toBe(false);
    // The area was still applied — to the workspace, which is the thing that owns it.
    expectScaffold(join(root, 'ws'), 'my-app');
    expect(readFileSync(join(root, 'ws', 'workspace.yml'), 'utf-8')).toContain(
      'default_area: my-app',
    );
  });

  it('honours --area as the first area name and is idempotent on re-run', async () => {
    const ws = join(root, 'ws');
    const opts = { local: true, workspace: ws, workspaceName: 'Demo', area: 'My App', skills: false };

    await initCommand(opts);
    expectScaffold(ws, 'my-app');
    const workspaceYml = readFileSync(join(ws, 'workspace.yml'), 'utf-8');

    await initCommand(opts);
    expect(readFileSync(join(ws, 'workspace.yml'), 'utf-8')).toBe(workspaceYml);
    // The same project config on the first run and the second — a merge, not a rewrite.
    expectLocalProjectConfig('my-app');
  });

  it('a re-run without flags keeps the workspace, its area and the directory map', async () => {
    await initCommand({ local: true, area: 'web', skills: false });
    const config = projectConfigPath();
    const mapped = { ...readJson(config), areas: { '.': 'web', 'packages/api': 'api' } };
    writeFileSync(config, JSON.stringify(mapped));

    await initCommand({ local: true, skills: false });

    expect(readJson(config)['areas']).toEqual({ '.': 'web', 'packages/api': 'api' });
    expect(existsSync(join(projectDir(), ORBITMAP_DIR, 'areas', 'project'))).toBe(false);
  });

  it('--global is refused with a note rather than silently writing a machine-wide file', async () => {
    await initCommand({ local: true, workspace: join(root, 'ws'), global: true, skills: false });

    expect(output()).toContain('--global has no effect in local mode');
    expectNoGlobalConfig();
  });

  it('--no-skills leaves the project free of agent files', async () => {
    await initCommand({ local: true, workspace: join(root, 'ws'), skills: false });

    expect(existsSync(join(projectDir(), 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(projectDir(), '.claude'))).toBe(false);
  });
});

// `localInit`'s `{ interactive: true }` branch — the three prompts below — is what answer 2 of
// the mode question runs; these call it directly.
describe('init interactive — local in the project', () => {
  it('scaffolds ./.orbitmap, writes no config, does not gitignore and prints the note', async () => {
    scriptStdin(['', '', '']);

    await localInit({ skills: false }, { interactive: true });

    const ws = join(projectDir(), ORBITMAP_DIR);
    expectScaffold(ws, 'project');
    // The `.orbitmap/` here is a *workspace* AND (schema v2) the project's own declaration:
    // `mode: "local"` committed next to the data it describes. Nothing machine-wide, so no
    // other project on this machine is affected.
    expectLocalProjectConfig('project');

    expect(existsSync(join(projectDir(), '.gitignore'))).toBe(false);
    expect(existsSync(join(ws, 'link.json'))).toBe(false);
    expect(output()).toContain('NOT added to .gitignore');
  });

  it('uses the answers given for path, name and area', async () => {
    scriptStdin(['./orbit-data', 'My Orbit', 'Web App']);

    await localInit({ skills: false }, { interactive: true });

    const ws = join(projectDir(), 'orbit-data');
    expectScaffold(ws, 'web-app');
    expect(readFileSync(join(ws, 'workspace.yml'), 'utf-8')).toContain('name: My Orbit');
  });
});

describe('init interactive — local outside the project', () => {
  it('writes link.json and scoped gitignore entries without touching any config file', async () => {
    const ws = join(root, 'external-ws');
    scriptStdin([ws, 'External', '']);

    await localInit({ skills: false }, { interactive: true });

    expectScaffold(ws, 'project');

    const link = readJson(join(projectDir(), ORBITMAP_DIR, 'link.json'));
    expect(link).toEqual({ workspace: ws, area: 'project' });

    // ADR 0002 §5: scoped entries, never a blanket `.orbitmap/` that would also hide a
    // (future) committable `.orbitmap/config.json` in the same directory.
    const ignoreLines = readFileSync(join(projectDir(), '.gitignore'), 'utf-8')
      .split('\n')
      .filter(Boolean);
    expect(ignoreLines).toContain('.orbitmap/link.json');
    expect(ignoreLines).toContain('.orbitmap/docs/');
    expect(ignoreLines).not.toContain('.orbitmap/');

    // The link file points at the workspace; the config file declares the mode.
    expectLocalProjectConfig('project');
    expect(output()).not.toContain('NOT added to .gitignore');
    expect(output()).toContain('THIS project directory only');
  });
});

// The first option, which Enter takes, is the storage the person already uses.
describe('modeChoices — which storage comes first', () => {
  const order = (known: Parameters<typeof modeChoices>[0]): string[] => modeChoices(known).map((c) => c.mode);

  it("the folder's own mode beats every saved credential", () => {
    expect(order({ folder: 'cloud', postgres: true })).toEqual(['cloud', 'local', 'postgres']);
    expect(order({ folder: 'local', cloud: true, postgres: false })).toEqual(['local', 'postgres', 'cloud']);
  });

  it('only a cloud key saved: the cloud, saying that the key will be used', () => {
    const choices = modeChoices({ cloud: true, postgres: false });
    expect(choices.map((c) => c.mode)).toEqual(['cloud', 'local', 'postgres']);
    expect(choices[0]!.title).toContain('saved key');
  });

  it('only a Postgres connection saved: Postgres', () => {
    expect(order({ postgres: true })).toEqual(['postgres', 'local', 'cloud']);
  });

  it('nothing saved, or both: local files', () => {
    expect(order({ postgres: false })).toEqual(['local', 'postgres', 'cloud']);
    expect(order({ cloud: true, postgres: true })).toEqual(['local', 'postgres', 'cloud']);
  });
});

// `askMode` itself: the list it is given drives numbering and validation.
describe('askMode', () => {
  const choices = modeChoices({ postgres: false });

  it('gives up after three unusable answers, never touching the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    scriptStdin(['x', '0', '4']);

    expect(await askMode(choices)).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('takes the number as printed', async () => {
    scriptStdin(['3']);
    expect(await askMode(choices)).toBe('cloud');
    expect(output()).toContain('[3] OrbitMap cloud');
  });

  it('takes the first option on Enter, and when the input has ended', async () => {
    scriptStdin(['']);
    expect(await askMode(choices)).toBe('local');
    closePrompts();
    scriptStdin([]);
    expect(await askMode(choices)).toBe('local');
  });
});

// A person at a terminal who named no mode is asked; a flag or a pipe
// is never asked. These need a TTY stdin/stdout — the question is only raised when one can
// be answered — so they drive a fake one that the test feeds line by line.
describe('init routing — bare init at a terminal asks where the data lives', () => {
  const MODE_QUESTION = 'How do you want to store your OrbitMap data?';
  let stdoutTTY: boolean | undefined;
  let written = '';

  function ttyStdin(initial: string): PassThrough {
    const stream = new PassThrough();
    (stream as unknown as { isTTY: boolean }).isTTY = true;
    Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
    if (initial) stream.write(initial);
    return stream;
  }

  async function until(predicate: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !predicate(); i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(predicate()).toBe(true);
  }

  const asked = (): boolean => output().includes(MODE_QUESTION);
  const atKeyPrompt = (): boolean => written.includes('Agent API Key');

  beforeEach(() => {
    stdoutTTY = process.stdout.isTTY;
    (process.stdout as { isTTY?: boolean }).isTTY = true;
    written = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written += String(chunk);
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    (process.stdout as { isTTY?: boolean }).isTTY = stdoutTTY;
  });

  it('Enter on a clean machine leads to a working local workspace', async () => {
    ttyStdin('\n\n\n\n');

    await initCommand({ skills: false });

    expect(asked()).toBe(true);
    expectScaffold(join(projectDir(), ORBITMAP_DIR), 'project');
    expectLocalProjectConfig('project');
  });

  it('re-running a bare init in a files workspace keeps files on Enter', async () => {
    await initCommand({ local: true, skills: false });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    ttyStdin('\n\n\n\n');

    await initCommand({ skills: false });

    expect(asked()).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(atKeyPrompt()).toBe(false);
    expectLocalProjectConfig('project');
  });

  it('Enter in a subfolder of a files project stays in its workspace instead of making a second one', async () => {
    await initCommand({ local: true, skills: false });
    const sub = join(projectDir(), 'packages', 'api');
    mkdirSync(sub, { recursive: true });
    process.chdir(sub);
    ttyStdin('\n\n\n\n');

    await initCommand({ skills: false });

    expect(existsSync(join(sub, ORBITMAP_DIR, 'workspace.yml'))).toBe(false);
    const link = readJson(join(sub, ORBITMAP_DIR, 'link.json'));
    expect(link).toEqual({ workspace: join(projectDir(), ORBITMAP_DIR), area: 'project' });
  });

  it('another path typed there asks for the name and area of the new workspace', async () => {
    await initCommand({ local: true, skills: false });
    const sub = join(projectDir(), 'api');
    mkdirSync(sub);
    process.chdir(sub);
    ttyStdin('\n./.orbitmap\nApi Work\nBackend\n');

    await initCommand({ skills: false });

    expect(readFileSync(join(sub, ORBITMAP_DIR, 'workspace.yml'), 'utf-8')).toContain('name: Api Work');
    expect(existsSync(join(sub, ORBITMAP_DIR, 'areas', 'backend'))).toBe(true);
  });

  it("the folder's own workspace and default area win over the shell's environment", async () => {
    await initCommand({ local: true, area: 'My App', skills: false });
    rmSync(join(projectDir(), ORBITMAP_DIR, 'config.json')); // the older layout: workspace.yml only
    process.env['ORBITMAP_WORKSPACE'] = join(root, 'elsewhere');
    ttyStdin('\n\n\n\n');

    await initCommand({ skills: false });

    expect(existsSync(join(root, 'elsewhere'))).toBe(false);
    expect(existsSync(join(projectDir(), ORBITMAP_DIR, 'link.json'))).toBe(false);
    expectLocalProjectConfig('my-app');
  });

  it('a cloud project whose config has no mode yet is a cloud folder', async () => {
    mkdirSync(join(projectDir(), ORBITMAP_DIR), { recursive: true });
    writeFileSync(join(projectDir(), ORBITMAP_DIR, 'config.json'), JSON.stringify({ workspace_id: 'acme' }));
    const stdin = ttyStdin('\n');
    const run = initCommand({ skills: false });

    await until(atKeyPrompt);
    stdin.write('\n');
    await run;
  });

  it('an unreadable credentials file does not stop a files setup', async () => {
    mkdirSync(dirname(credentialsPath()), { recursive: true });
    writeFileSync(credentialsPath(), '{ broken');
    ttyStdin('\n\n\n\n');

    await initCommand({ skills: false });

    expect(output()).toContain('cannot be read');
    expectLocalProjectConfig('project');
  });

  it('a saved Postgres connection does not pass for a cloud key (they share credentials.json)', async () => {
    await saveDatabaseCredentials('db.example.test:5432/team', { url: 'postgres://u:p@db.example.test:5432/team' });
    ttyStdin('2\n\n\n\n');

    await initCommand({ skills: false });

    expect(output()).toContain('[1] Your own Postgres');
    expect(output()).toContain('[2] Local files');
    expectLocalProjectConfig('project');
  });

  it('choosing the cloud continues into cloud setup', async () => {
    const stdin = ttyStdin('3\n');
    const run = initCommand({ skills: false });

    await until(atKeyPrompt);
    stdin.write('\n');
    await run;

    expect(asked()).toBe(true);
    expect(existsSync(join(projectDir(), ORBITMAP_DIR, 'workspace.yml'))).toBe(false);
  });

  it('a cloud-only flag is the answer already — no question', async () => {
    const stdin = ttyStdin('');
    const run = initCommand({ workspaceId: 'acme', skills: false });

    await until(atKeyPrompt);
    stdin.write('\n');
    await run;

    expect(asked()).toBe(false);
  });

  it('--cloud is the answer already — no question (the app onboarding pages pass it)', async () => {
    const stdin = ttyStdin('');
    const run = initCommand({ cloud: true, skills: false });

    await until(atKeyPrompt);
    stdin.write('\n');
    await run;

    expect(asked()).toBe(false);
  });

  it('--local together with --cloud is refused before anything is written', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    ttyStdin('');

    await initCommand({ local: true, cloud: true, skills: false });

    expect(asked()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('--local is the answer already — no question, no network call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    ttyStdin('');

    await initCommand({ local: true, skills: false });

    expect(asked()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(output()).toContain('Done. OrbitMap is running in local mode.');
  });

  it.each([
    ['Ctrl-C', '\x03'],
    ['Ctrl-D', '\x04'],
  ])('%s at the question stops with exit code 130 and writes nothing', async (_label, key) => {
    const terminal = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => terminal });
    Object.defineProperty(process, 'stdin', { value: terminal, configurable: true });
    const stdoutTTY = process.stdout.isTTY;
    process.stdout.isTTY = true; // readline reads single keys only on a terminal
    terminal.write(key);

    try {
      await initCommand({ skills: false });
    } finally {
      process.stdout.isTTY = stdoutTTY;
    }

    expect(process.exitCode).toBe(130);
    expect(existsSync(join(projectDir(), ORBITMAP_DIR))).toBe(false);
  });

  it('without a terminal and with nothing set up, refuses to guess: names the flags and writes nothing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    // Not a TTY: a piped key is never read as the mode answer, and never ends in a files workspace.
    scriptStdin([API_KEY]);

    await initCommand({ skills: false });

    expect(asked()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    for (const flag of ['--local', '--postgres', '--cloud']) expect(output()).toContain(flag);
    expect(existsSync(join(projectDir(), ORBITMAP_DIR))).toBe(false);
  });

  it('without a terminal, a key left in the machine-wide config by an older release still means the cloud', async () => {
    mkdirSync(process.env['ORBITMAP_CONFIG_HOME']!, { recursive: true });
    writeFileSync(join(process.env['ORBITMAP_CONFIG_HOME']!, 'config.json'), JSON.stringify({ api_key: API_KEY }));
    scriptStdin([]);

    await initCommand({ skills: false });

    expect(existsSync(join(projectDir(), ORBITMAP_DIR, 'workspace.yml'))).toBe(false);
    expect(output()).toContain('the OrbitMap cloud');
  });

  it('without a terminal, ORBITMAP_API_KEY in the environment still means the cloud', async () => {
    process.env['ORBITMAP_API_KEY'] = API_KEY;
    scriptStdin([]);

    await initCommand({ skills: false });

    expect(asked()).toBe(false);
    expect(output()).toContain('Agent API Key is required');
    expect(existsSync(join(projectDir(), ORBITMAP_DIR, 'workspace.yml'))).toBe(false);
  });

  it('without a terminal, Postgres first but no URL fails with the Postgres message instead of another mode', async () => {
    await saveDatabaseCredentials('db.example.test:5432/team', { url: 'postgres://u:p@db.example.test:5432/team' });
    scriptStdin([]);

    await initCommand({ skills: false });

    expect(output()).toContain('ORBITMAP_DATABASE_URL');
    expect(process.exitCode).toBe(1);
    expect(existsSync(join(projectDir(), ORBITMAP_DIR))).toBe(false);
  });
});

describe('init cloud — where the config and the key go (ADR 0002 §1, schema v2)', () => {
  it('writes no .mcp.json and says nothing about MCP', async () => {
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    expect(existsSync(join(projectDir(), '.mcp.json'))).toBe(false);
    expect(readFileSync(join(projectDir(), '.gitignore'), 'utf-8')).not.toContain('.mcp.json');
    expect(output()).not.toMatch(/mcp/i);
  });

  it('validates through GET /areas — never /context, which fails on a multi-area key', async () => {
    const fetchSpy = mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    const urls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(urls[0]).toContain('/api/agent/areas');
    // The validation call carries no area header: pinning one would hide the very areas the
    // workspace question is about.
    const [, first] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect((first.headers as Record<string, string>)['X-Orbitmap-Area']).toBeUndefined();
  });

  it('--key writes the PROJECT config, workspace-first, and puts the key in credentials.json', async () => {
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    // The committable file: identity only, no secret, stamped with the schema version. It
    // pins the WORKSPACE and maps this directory to the area — never an `area` field.
    expect(readJson(projectConfigPath())).toEqual({
      schema_version: CURRENT_SCHEMA_VERSION,
      mode: 'cloud',
      agent: 'test-agent',
      // The uuid is the binding; the slug stays as a human label beside it.
      workspace_id: WORKSPACE.id,
      workspace: WORKSPACE.slug,
      areas: { '.': 'my-app' },
    });
    expect(readJson(projectConfigPath())['area']).toBeUndefined();
    expect(readFileSync(projectConfigPath(), 'utf-8')).not.toContain(API_KEY);

    // The secret: machine-local, under the agent's own profile name.
    expect(readJson(credentialsPath())).toEqual({
      agents: { 'test-agent': { api_key: API_KEY } },
    });

    // The machine-wide config is not touched at all by a default cloud init.
    expect(existsSync(globalConfigWritePath())).toBe(false);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('records the area SLUG, never the uuid — the file is committed and read by people', async () => {
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    // `--area` given as a uuid: what the user typed must not decide what gets written.
    await initCommand({ key: API_KEY, area: AREA_UUID, skills: false });

    expect(readJson(projectConfigPath())).toMatchObject({ areas: { '.': 'my-app' } });
    expect(readFileSync(projectConfigPath(), 'utf-8')).not.toContain(AREA_UUID);
  });

  it('falls back to slugifying the agent name when the provider returns no agent slug', async () => {
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' }, { name: 'Test Agent' });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    expect(readJson(projectConfigPath())).toMatchObject({ agent: 'test-agent' });
    expect(readJson(credentialsPath())).toEqual({ agents: { 'test-agent': { api_key: API_KEY } } });
  });

  it('prefers the server agent slug over slugifying the display name', async () => {
    // Two agents whose display names slugify identically would collide in credentials.json;
    // the server-assigned slug is the authoritative, collision-free key.
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' }, { name: 'My Bot', slug: 'my-bot-2' });

    await initCommand({ key: API_KEY, skills: false });

    expect(readJson(projectConfigPath())).toMatchObject({ agent: 'my-bot-2' });
    expect(readJson(credentialsPath())).toEqual({ agents: { 'my-bot-2': { api_key: API_KEY } } });
  });

  it('still sets up when /context refuses — the profile falls back to "default"', async () => {
    // A multi-area key: `/context` is exactly the call that cannot answer, which is why it is
    // not the validation call. Losing it costs a nicer profile name and nothing else.
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' }, null);

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    expect(readJson(projectConfigPath())).toMatchObject({
      agent: 'default',
      workspace: WORKSPACE.slug,
    });
    expect(readJson(credentialsPath())).toEqual({ agents: { default: { api_key: API_KEY } } });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('--global writes the machine-wide config instead, and no project config', async () => {
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', global: true, skills: false });

    expect(readJson(globalConfigWritePath())).toEqual({
      schema_version: CURRENT_SCHEMA_VERSION,
      mode: 'cloud',
      agent: 'test-agent',
      // The uuid is the binding; the slug stays as a human label beside it.
      workspace_id: WORKSPACE.id,
      workspace: WORKSPACE.slug,
      areas: { '.': 'my-app' },
    });
    expect(readFileSync(globalConfigWritePath(), 'utf-8')).not.toContain(API_KEY);
    expect(existsSync(projectConfigPath())).toBe(false);
    // The key still goes to credentials.json — `--global` only moves the *identity* file.
    expect(readJson(credentialsPath())).toEqual({ agents: { 'test-agent': { api_key: API_KEY } } });
    expect(output()).toContain('(--global)');
  });

  it('extends an existing PROJECT config instead of replacing it', async () => {
    // A repository that committed `.orbitmap/config.json`; a teammate runs `init` in their
    // checkout. A replace would drop `mode` and propagate the loss through git.
    mkdirSync(join(projectDir(), ORBITMAP_DIR), { recursive: true });
    writeFileSync(
      projectConfigPath(),
      JSON.stringify({ schema_version: 1, mode: 'local', team_note: 'see CONTRIBUTING.md' }, null, 2),
      'utf-8',
    );
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    expect(readJson(projectConfigPath())).toEqual({
      schema_version: CURRENT_SCHEMA_VERSION,
      // `mode` is overwritten by the cloud init (it is a key this command owns)…
      mode: 'cloud',
      // …but a key it knows nothing about survives.
      team_note: 'see CONTRIBUTING.md',
      agent: 'test-agent',
      // The uuid is the binding; the slug stays as a human label beside it.
      workspace_id: WORKSPACE.id,
      workspace: WORKSPACE.slug,
      areas: { '.': 'my-app' },
    });
  });

  it('extends the existing global config instead of replacing it (--global)', async () => {
    const globalFile = globalConfigWritePath();
    mkdirSync(join(globalFile, '..'), { recursive: true });
    writeFileSync(
      globalFile,
      JSON.stringify(
        { schema_version: 1, workspace_path: 'D:/orbits/personal', project_id: 'legacy-project' },
        null,
        2,
      ),
      'utf-8',
    );
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', global: true, skills: false });

    expect(readJson(globalFile)).toMatchObject({
      schema_version: CURRENT_SCHEMA_VERSION,
      // Keys owned by other projects survive…
      workspace_path: 'D:/orbits/personal',
      project_id: 'legacy-project',
      // …alongside the ones this init legitimately owns.
      mode: 'cloud',
      agent: 'test-agent',
      workspace: WORKSPACE.slug,
    });
    // `api_url` is gone from the schema entirely (ADR 0002 §8).
    expect(readJson(globalFile)['api_url']).toBeUndefined();
  });

  it('adds a second agent profile without disturbing the first', async () => {
    mkdirSync(join(credentialsPath(), '..'), { recursive: true });
    writeFileSync(
      credentialsPath(),
      JSON.stringify({
        access_token: 'oauth-access',
        refresh_token: 'oauth-refresh',
        expires_at: 4102444800000,
        scope: 'mcp:full',
        profile: 'full',
        agents: { 'other-bot': { api_key: 'orbitmap_other_project_key' } },
      }),
      'utf-8',
    );
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    const creds = readJson(credentialsPath());
    expect(creds['agents']).toEqual({
      'other-bot': { api_key: 'orbitmap_other_project_key' },
      'test-agent': { api_key: API_KEY },
    });
    // A leftover OAuth session from an older CLI is left in place.
    expect(creds['access_token']).toBe('oauth-access');
  });

  it('never prints the raw API key', async () => {
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    expect(output()).not.toContain(API_KEY);
    expect(output()).toContain('Connected as Test Agent');
    // It does say where the key went.
    expect(output()).toContain(credentialsPath());
  });

  it('works without any area: the config records the connection and no map', async () => {
    mockCloud();

    await initCommand({ key: API_KEY, skills: false });

    expect(readJson(projectConfigPath())).toEqual({
      schema_version: CURRENT_SCHEMA_VERSION,
      mode: 'cloud',
      agent: 'test-agent',
    });
    expect(output()).toContain('sees no areas yet');
  });

  it('notes a pre-existing blanket .orbitmap/ gitignore entry that would hide the config', async () => {
    writeFileSync(join(projectDir(), '.gitignore'), 'node_modules/\n.orbitmap/\n', 'utf-8');
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    expect(output()).toContain('.gitignore already ignores');
    expect(output()).toContain('.orbitmap/docs/');
    // The file is still written — the note is a warning, not a refusal.
    expect(existsSync(projectConfigPath())).toBe(true);
  });

  it('stays quiet about .gitignore when every entry is already there', async () => {
    writeFileSync(
      join(projectDir(), '.gitignore'),
      '.orbitmap/docs/\n.orbitmap/link.json\n.mcp.json\n',
      'utf-8',
    );
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    expect(output()).not.toContain('.gitignore already ignores');
    expect(output()).not.toContain('to .gitignore');
  });

  it('writes nothing anywhere when validation fails', async () => {
    mockCloudApi({ areasStatus: 401 });

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    expect(process.exitCode).toBe(1);
    expectNoConfigFilesWritten();
    expect(existsSync(credentialsPath())).toBe(false);
    expect(output()).toContain('Validation failed');
    expect(output()).not.toContain(API_KEY);
  });

  it('names the update command when the server needs a newer CLI (426)', async () => {
    const refusal = {
      error: {
        code: 'CLI_UPGRADE_REQUIRED',
        message: 'This OrbitMap CLI (0.17.0) is too old for this server; version 0.18.0 or newer is required.',
        status: 426,
        details: { minimum_version: '0.18.0', current_version: '0.17.0', update_command: 'npx orbitmap@latest' },
      },
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify(refusal), { status: 426, headers: { 'content-type': 'application/json' } }),
    );

    await initCommand({ key: API_KEY, area: 'my-app', skills: false });

    expect(process.exitCode).toBe(1);
    expectNoConfigFilesWritten();
    expect(output()).toContain('Validation failed: This OrbitMap CLI (0.17.0) is too old');
    expect(output()).toMatch(/Update: (npx|npm i)/);
  });
});

/**
 * `init` in a folder a newer CLI set up on a storage this version does not
 * know (`mode: "mongodb"`) refuses on every path — scripted key, `--local`, `--cloud` —
 * and leaves the folder's config untouched; it must never be re-initialised over.
 */
describe('init in a folder with a mode this CLI does not know', () => {
  afterEach(() => setWorkspaceFlag(undefined));

  function writeUnknownMode(): string {
    mkdirSync(join(projectDir(), '.orbitmap'), { recursive: true });
    const before = JSON.stringify({ mode: 'mongodb', workspace: 'team' });
    writeFileSync(projectConfigPath(), before, 'utf-8');
    return before;
  }

  for (const [label, opts, env] of [
    ['a scripted key', { key: 'om_live_test_key_not_real', skills: false }, undefined],
    ['--local', { local: true, skills: false }, undefined],
    ['--cloud', { cloud: true, skills: false }, undefined],
    ['the global --workspace flag', { local: true, workspace: 'ws', skills: false }, 'flag'],
    ['ORBITMAP_MODE=local', { local: true, skills: false }, 'local'],
  ] as const) {
    it(`refuses with ${label} and writes nothing`, async () => {
      const before = writeUnknownMode();
      // The global `--workspace` flag forces local in resolveMode() before any config is read.
      if (env === 'flag') setWorkspaceFlag(join(projectDir(), 'ws'));
      else if (env) process.env['ORBITMAP_MODE'] = env;
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await initCommand({ ...opts, skipUpdateCheck: true });

      expect(process.exitCode).toBe(1);
      expect(output()).toContain('UNSUPPORTED_MODE');
      expect(output()).toContain('npm install -g orbitmap@latest');
      expect(readFileSync(projectConfigPath(), 'utf-8')).toBe(before);
      expect(existsSync(join(projectDir(), 'ws'))).toBe(false);
      expect(existsSync(join(projectDir(), '.orbitmap', 'link.json'))).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }

  it('the mode refusal comes before the off/on handling, which would otherwise write', async () => {
    mkdirSync(join(projectDir(), '.orbitmap'), { recursive: true });
    const before = JSON.stringify({ mode: 'mongodb', disabled: true });
    writeFileSync(projectConfigPath(), before, 'utf-8');

    await initCommand({ local: true, skills: false, skipUpdateCheck: true });

    expect(output()).toContain('UNSUPPORTED_MODE');
    expect(readFileSync(projectConfigPath(), 'utf-8')).toBe(before);
  });
});

/**
 * A folder set up on the team Postgres database is never re-initialised — init
 * rewrites `mode`, so every path (scripted key, --local, --cloud, a bare non-TTY run)
 * refuses and leaves the committed config byte-for-byte alone.
 */
describe('init in a folder whose mode is postgres', () => {
  afterEach(() => setWorkspaceFlag(undefined));

  function writePostgresMode(): string {
    mkdirSync(join(projectDir(), '.orbitmap'), { recursive: true });
    const before = JSON.stringify({ mode: 'postgres', database: 'db.example.com/team' });
    writeFileSync(projectConfigPath(), before, 'utf-8');
    return before;
  }

  for (const [label, opts, env] of [
    ['a scripted key', { key: 'om_live_test_key_not_real', skills: false }, undefined],
    ['--local', { local: true, skills: false }, undefined],
    ['--cloud', { cloud: true, skills: false }, undefined],
    ['a non-TTY run with no flags', { skills: false }, undefined],
    ['the global --workspace flag', { local: true, workspace: 'ws', skills: false }, 'flag'],
    ['ORBITMAP_MODE=local', { local: true, skills: false }, 'local'],
  ] as const) {
    it(`refuses with ${label} and writes nothing`, async () => {
      const before = writePostgresMode();
      if (env === 'flag') setWorkspaceFlag(join(projectDir(), 'ws'));
      else if (env) process.env['ORBITMAP_MODE'] = env;
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await initCommand({ ...opts, skipUpdateCheck: true });

      expect(process.exitCode).toBe(1);
      expect(output()).toContain('INIT_REFUSED_POSTGRES');
      expect(readFileSync(projectConfigPath(), 'utf-8')).toBe(before);
      expect(existsSync(join(projectDir(), 'ws'))).toBe(false);
      expect(existsSync(join(projectDir(), '.orbitmap', 'link.json'))).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }
});

describe('init in a folder that holds a files workspace with work in it', () => {
  const CANNOT_MOVE = 'cannot be moved to the cloud by a script today';
  const orbitmapDir = (): string => join(projectDir(), ORBITMAP_DIR);

  /** Every file of `.orbitmap/` except the project configuration, which init owns. */
  function workspaceFiles(): Record<string, string> {
    const files: Record<string, string> = {};
    for (const entry of readdirSync(orbitmapDir(), { withFileTypes: true, recursive: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile() && path !== projectConfigPath()) files[path] = readFileSync(path, 'utf-8');
    }
    return files;
  }

  beforeEach(async () => {
    await initCommand({ local: true, workspaceName: 'Acme', area: 'web', skills: false });
    const adapter = new LocalAdapter({ workspacePath: orbitmapDir(), area: 'web' });
    await adapter.createTask({ title: 'Keep me' });
    await adapter.importDocument({ title: 'Guide', type: 'guide', content: 'Text.' } as never);
    logs = [];
  });

  it('choosing files leaves every file as it was, by flag and by answer', async () => {
    const before = workspaceFiles();

    await initCommand({ local: true, skills: false });
    expect(workspaceFiles()).toEqual(before);

    scriptStdin(['', '', '']);
    await localInit({ skills: false }, { interactive: true });
    expect(workspaceFiles()).toEqual(before);
  });

  it('choosing the cloud says what cannot be moved and whom to ask, and leaves the files alone', async () => {
    const before = workspaceFiles();
    mockCloud({ name: 'My App', id: AREA_UUID, slug: 'my-app' });
    scriptStdin([API_KEY]);

    await initCommand({ cloud: true, area: 'my-app', skills: false });

    expect(readJson(projectConfigPath())['mode']).toBe('cloud');
    expect(output()).toContain(`files workspace "Acme". Its work ${CANNOT_MOVE}`);
    // Said before the key is asked for, and again at the end with the place of the files.
    const [first, last] = [output().indexOf('hello@orbitmap.ai'), output().lastIndexOf('hello@orbitmap.ai')];
    expect(first).toBeLessThan(output().indexOf('Validating credentials'));
    expect(last).toBeGreaterThan(output().indexOf('Connected as'));
    expect(output()).toContain(`unchanged in ${orbitmapDir()}`);
    expect(workspaceFiles()).toEqual(before);

    // The folder is a cloud folder now: nothing left to say.
    logs = [];
    await initCommand({ key: API_KEY, area: 'my-app', skills: false });
    expect(output()).not.toContain(CANNOT_MOVE);
  });
});
