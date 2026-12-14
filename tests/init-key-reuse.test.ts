/**
 * `orbitmap init` reuses a key already saved on this machine.
 *
 * Fetching a second key from the app is where a non-developer stalls, so before the
 * `Agent API Key` prompt each saved profile asks `GET /me`, and a key whose agent reaches
 * **all** workspaces is used without a prompt. Every saved key that answers `/me` is listed,
 * labelled so keys of different accounts can be told apart, and Enter in the pick means
 * "a new key".
 *
 * What this file pins:
 *
 * - **One all-mode profile, nobody to ask (piped stdin)** is used without a prompt: one line
 *   naming the agent and its label, and the key is saved again under the agent's slug.
 * - **One key, a person at a TTY** is never used silently (a saved key can belong
 *   to ANOTHER account than the one being set up): one hidden question carries the label;
 *   Enter reuses it, a pasted key wins.
 * - **A selected-mode profile** is listed for a person but never reused unasked.
 * - **Several profiles** are a numbered pick — all-mode keys first, then selected, each in
 *   profile order (the nearest project config's agent first) — labelled `(all workspaces ·
 *   <first workspace>)` or `(workspaces: <first 3> +N)`, with `[k]` as the Enter default.
 * - **`--key` bypasses reuse** entirely: no saved key is even tried.
 * - **A failing `GET /me`** (network error, older server) falls back to the prompt.
 *
 * Hermetic like `tests/init-workspace.test.ts`: `os.homedir()` is mocked into a tmpdir, the
 * OrbitMap home is redirected inside it, and the network is the shared mock.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  area,
  mockCloudApi,
  WORKSPACE,
  type MockCloudOptions,
  type MockMe,
} from './support/cloud-api-mock.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));
/** Whether `canAskUser()` says a person is at the terminal. The harness pipes stdin, so no. */
const asking = vi.hoisted(() => ({ interactive: false }));

vi.mock('../src/write-target.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/write-target.js')>();
  return { ...actual, canAskUser: (): boolean => asking.interactive };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand } = await import('../src/commands/init.js');
const { ORBITMAP_DIR } = await import('../src/paths.js');
const { saveAgentProfile, listAgentProfiles } = await import('../src/credentials.js');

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
] as const;

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
/** Everything written straight to stdout — where the prompts go. */
let prompts: string[];

/** The project folder every scenario runs in: named like the one area, so it maps to it. */
function project(): string {
  return join(home, 'code', 'website');
}

function output(): string {
  return logs.join('\n');
}

function promptText(): string {
  return prompts.join('');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

function credentials(): Record<string, unknown> {
  return readJson(join(home, ORBITMAP_DIR, 'credentials.json'));
}

function scriptStdin(rawLines: string[]): void {
  // A person at the terminal is first asked where the data lives; these runs
  // are about the saved-key questions that follow, so the harness answers 1 (cloud) up front.
  const lines = asking.interactive ? ['1', ...rawLines] : rawLines;
  const stream = Readable.from([lines.map((l) => `${l}\n`).join('')]) as unknown as NodeJS.ReadStream;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

/** An agent that reaches every workspace. */
function allMode(name: string, slug: string, first: string = WORKSPACE.name): MockMe {
  return {
    agent: { name, slug, access_mode: 'all' },
    can_create_workspaces: false,
    workspaces: [{ ...WORKSPACE, name: first, area_count: 1 }],
  };
}

/** An agent limited to the workspaces named (the first one holds the project's area). */
function selectedMode(name: string, slug: string, workspaces: string[], canCreate = false): MockMe {
  return {
    agent: { name, slug, access_mode: 'selected' },
    can_create_workspaces: canCreate,
    workspaces: workspaces.map((wsName, index) =>
      index === 0
        ? { ...WORKSPACE, name: wsName, area_count: 1 }
        : {
            id: `019c9505-0000-7000-8000-0000000001${String(index).padStart(2, '0')}`,
            name: wsName,
            slug: wsName,
            area_count: 0,
          },
    ),
  };
}

const SELECTED: MockMe = {
  agent: { name: 'Picky Agent', slug: 'picky-agent', access_mode: 'selected' },
  can_create_workspaces: false,
  workspaces: [{ ...WORKSPACE, area_count: 1 }],
};

/** The shared mock with the one area this project maps to. */
function server(options: Omit<MockCloudOptions, 'areas'> = {}) {
  return mockCloudApi({ areas: [area('website')], ...options });
}

type FetchSpy = ReturnType<typeof mockCloudApi>;

/** The bearer token of every request to `path` (matched on the URL's end). */
function bearersFor(spy: FetchSpy, path: RegExp): string[] {
  return spy.mock.calls
    .filter(([url]) => path.test(String(url)))
    .map(([, init]) =>
      String(((init as RequestInit | undefined)?.headers as Record<string, string>)['Authorization']).replace(
        /^Bearer /,
        '',
      ),
    );
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-key-reuse-')));
  home = join(root, 'home');
  mkdirSync(project(), { recursive: true });
  fakeHomedir.dir = home;

  originalCwd = process.cwd();
  process.chdir(project());

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env['ORBITMAP_CONFIG_HOME'] = join(home, ORBITMAP_DIR);

  logs = [];
  for (const channel of ['log', 'error', 'warn'] as const) {
    vi.spyOn(console, channel).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  asking.interactive = false;
  prompts = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    prompts.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
});

afterEach(() => {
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

describe('init — a saved profile with the same name', () => {
  const mine = { agent: { id: 'agent-1', name: 'Claude', slug: 'claude', access_mode: 'all' as const }, can_create_workspaces: false, workspaces: [{ ...WORKSPACE, area_count: 1 }] };
  const theirs = { ...mine, agent: { ...mine.agent, id: 'agent-2' } };

  it("keeps another agent's key and saves this one under its own name, also on a second run", async () => {
    await saveAgentProfile('claude', { api_key: 'key-other-account' });
    server({ meByKey: { 'key-mine': mine, 'key-other-account': theirs } });

    for (let run = 0; run < 2; run += 1) {
      await initCommand({ key: 'key-mine', skills: false });
      expect(process.exitCode ?? 0).toBe(0);
      expect(credentials()['agents']).toEqual({
        claude: { api_key: 'key-other-account' },
        'claude-2': { api_key: 'key-mine' },
      });
      expect(readJson(join(project(), ORBITMAP_DIR, 'config.json'))).toMatchObject({ agent: 'claude-2' });
    }
  });

  it.each([
    ['the same agent’s earlier key', mine, true],
    ['a key the server refuses', 'refused', true],
    ['a key the server cannot judge', 'network', false],
  ] as const)('%s', async (_label, answer, replaced) => {
    await saveAgentProfile('claude', { api_key: 'key-saved' });
    server({ meByKey: { 'key-mine': mine, 'key-saved': answer } });

    await initCommand({ key: 'key-mine', skills: false });

    expect(credentials()['agents']).toEqual(
      replaced
        ? { claude: { api_key: 'key-mine' } }
        : { claude: { api_key: 'key-saved' }, 'claude-2': { api_key: 'key-mine' } },
    );
  });
});

describe('init — a saved profile with the same name, on another server', () => {
  it('--key neither sends the saved key there nor replaces it', async () => {
    process.env['ORBITMAP_API_URL'] = 'https://staging.example.test/api/agent';
    await saveAgentProfile('claude', { api_key: 'key-production' });
    const me = { agent: { name: 'Claude', slug: 'claude', access_mode: 'all' as const }, can_create_workspaces: false, workspaces: [{ ...WORKSPACE, area_count: 1 }] };
    const spy = server({ meByKey: { 'key-staging': me, 'key-production': 'refused' } });

    await initCommand({ key: 'key-staging', skills: false });

    expect(bearersFor(spy, /./)).not.toContain('key-production');
    expect(credentials()['agents']).toEqual({
      claude: { api_key: 'key-production' },
      'claude-2': { api_key: 'key-staging' },
    });
  });
});

describe('init — reusing a saved key', () => {
  it('lists the saved profiles that hold a key', async () => {
    await saveAgentProfile('anna', { api_key: 'key-anna' });
    await saveAgentProfile('bob', { api_key: 'key-bob' });

    expect(await listAgentProfiles()).toEqual(['anna', 'bob']);
  });

  it('one all-mode profile, piped stdin: used without a key prompt, says which, saved again under its slug', async () => {
    await saveAgentProfile('old-name', { api_key: 'key-anna' });
    const spy = server({ meByKey: { 'key-anna': allMode("Anna's Agent", 'anna-agent') } });
    // No input at all: a key prompt would read an empty line and stop the run.
    scriptStdin([]);

    await initCommand({ skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(promptText()).not.toContain('Agent API Key');
    expect(output()).toContain(
      `Using the saved key of Anna's Agent (all workspaces \u00b7 ${WORKSPACE.name}). ` +
        'Run with --key to use another.',
    );
    // The reused key is what the run talks with…
    expect(bearersFor(spy, /\/areas$/)).toEqual(['key-anna']);
    // …and it lands under the agent's own slug, which the config names.
    expect(credentials()['agents']).toMatchObject({
      'old-name': { api_key: 'key-anna' },
      'anna-agent': { api_key: 'key-anna' },
    });
    expect(readJson(join(project(), ORBITMAP_DIR, 'config.json'))).toMatchObject({
      agent: 'anna-agent',
      workspace_id: WORKSPACE.id,
    });
  });

  it('a selected-mode profile is not reused: the key is asked for as before', async () => {
    await saveAgentProfile('picky-agent', { api_key: 'key-picky' });
    const spy = server({ meByKey: { 'key-picky': SELECTED } });
    scriptStdin(['typed-key']);

    await initCommand({ skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(promptText()).toContain('Agent API Key');
    expect(output()).not.toContain('Using the saved key');
    expect(bearersFor(spy, /\/areas$/)).toEqual(['typed-key']);
  });

  it('two all-mode profiles: a numbered pick, the nearest config\'s agent first, a number picks it', async () => {
    await saveAgentProfile('anna-agent', { api_key: 'key-anna' });
    await saveAgentProfile('bob-agent', { api_key: 'key-bob' });
    // This tree already names bob's profile — so it is offered first.
    mkdirSync(join(project(), ORBITMAP_DIR), { recursive: true });
    writeFileSync(
      join(project(), ORBITMAP_DIR, 'config.json'),
      JSON.stringify({ agent: 'bob-agent' }),
      'utf-8',
    );
    const spy = server({
      meByKey: {
        'key-anna': allMode("Anna's Agent", 'anna-agent'),
        'key-bob': allMode("Bob's Agent", 'bob-agent'),
      },
    });
    scriptStdin(['1']);

    await initCommand({ skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    const text = output();
    expect(text).toContain("[1] Bob's Agent (all workspaces \u00b7 Orbitmap)");
    expect(text).toContain("[2] Anna's Agent (all workspaces \u00b7 Orbitmap)");
    expect(text).toContain('[k] Enter or paste a new key');
    expect(promptText()).toContain('Choice [1-2, k, Enter = k]');
    expect(promptText()).not.toContain('Agent API Key');
    expect(bearersFor(spy, /\/areas$/)).toEqual(['key-bob']);
  });

  it('--key bypasses reuse: no saved key is even tried', async () => {
    await saveAgentProfile('anna-agent', { api_key: 'key-anna' });
    const spy = server({ meByKey: { 'key-anna': allMode("Anna's Agent", 'anna-agent') } });

    await initCommand({ key: 'explicit-key', skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).not.toContain('Using the saved key');
    const bearers = spy.mock.calls.map(([, init]) =>
      ((init as RequestInit | undefined)?.headers as Record<string, string>)['Authorization'],
    );
    expect(bearers).not.toContain('Bearer key-anna');
    expect(bearersFor(spy, /\/areas$/)).toEqual(['explicit-key']);
  });

  it('a GET /me that fails (network error) falls back to the key prompt', async () => {
    await saveAgentProfile('anna-agent', { api_key: 'key-anna' });
    const spy = server({ meByKey: { 'key-anna': 'network' } });
    scriptStdin(['typed-key']);

    await initCommand({ skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(promptText()).toContain('Agent API Key');
    expect(output()).not.toContain('Using the saved key');
    expect(bearersFor(spy, /\/areas$/)).toEqual(['typed-key']);
  });

  it('an older server (404 on /me) falls back to the key prompt', async () => {
    await saveAgentProfile('anna-agent', { api_key: 'key-anna' });
    server({ meByKey: { 'key-anna': 'not-found' } });
    scriptStdin(['typed-key']);

    await initCommand({ skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(promptText()).toContain('Agent API Key');
  });

  it('no saved profile: the prompt is exactly as before, and no /me is tried before it', async () => {
    const spy = server();
    scriptStdin(['typed-key']);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(promptText()).toContain('Agent API Key');
    // The typed key validates through /areas first.
    expect(String(spy.mock.calls[0]![0])).toMatch(/\/areas$/);
  });
});

describe('init — a saved key is asked about, not taken, in an interactive run', () => {
  const KEY_QUESTION =
    `Agent API Key (Enter = use the saved key of Anna's Agent (all workspaces \u00b7 ${WORKSPACE.name})): `;

  it('one usable key: the prompt names the agent and its workspaces, Enter reuses it', async () => {
    asking.interactive = true;
    await saveAgentProfile('anna-agent', { api_key: 'key-anna' });
    const spy = server({ meByKey: { 'key-anna': allMode("Anna's Agent", 'anna-agent') } });
    scriptStdin(['']);

    await initCommand({ skills: false, skipUpdateCheck: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(promptText()).toContain(KEY_QUESTION);
    // Asked, not announced: the silent-reuse line is the non-interactive path only.
    expect(output()).not.toContain('Using the saved key');
    expect(bearersFor(spy, /\/areas$/)).toEqual(['key-anna']);
  });

  it('one usable key: a pasted key wins, is never printed, and the saved key is not used', async () => {
    asking.interactive = true;
    await saveAgentProfile('anna-agent', { api_key: 'key-anna' });
    const spy = server({ meByKey: { 'key-anna': allMode("Anna's Agent", 'anna-agent') } });
    scriptStdin(['pasted-new-key']);

    await initCommand({ skills: false, skipUpdateCheck: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(promptText()).toContain(KEY_QUESTION);
    expect(bearersFor(spy, /\/areas$/)).toEqual(['pasted-new-key']);
    expect(promptText()).not.toContain('pasted-new-key');
    expect(output()).not.toContain('pasted-new-key');
    expect(output()).not.toContain('key-anna');
  });

  it('several usable keys: the numbered list is kept and offers a new key; k then asks for it', async () => {
    asking.interactive = true;
    await saveAgentProfile('anna-agent', { api_key: 'key-anna' });
    await saveAgentProfile('bob-agent', { api_key: 'key-bob' });
    const spy = server({
      meByKey: {
        'key-anna': allMode("Anna's Agent", 'anna-agent'),
        'key-bob': allMode("Bob's Agent", 'bob-agent'),
      },
    });
    scriptStdin(['k', 'typed-key']);

    await initCommand({ skills: false, skipUpdateCheck: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).toContain("[1] Anna's Agent (all workspaces \u00b7 Orbitmap)");
    expect(output()).toContain('[k] Enter or paste a new key');
    expect(promptText()).toContain('Choice [1-2, k, Enter = k]');
    expect(bearersFor(spy, /\/areas$/)).toEqual(['typed-key']);
  });

  it('a selected-mode key alone: the prompt carries its workspace label, Enter reuses it', async () => {
    asking.interactive = true;
    await saveAgentProfile('picky-agent', { api_key: 'key-picky' });
    const spy = server({
      meByKey: { 'key-picky': selectedMode('Picky Agent', 'picky-agent', [WORKSPACE.name]) },
    });
    scriptStdin(['']);

    await initCommand({ skills: false, skipUpdateCheck: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(promptText()).toContain(
      `Agent API Key (Enter = use the saved key of Picky Agent (workspaces: ${WORKSPACE.name})): `,
    );
    expect(bearersFor(spy, /\/areas$/)).toEqual(['key-picky']);
  });
});

describe('init — the saved-key pick lists every key with its access', () => {
  /** Two onboarding agents of different accounts, and a selected one with five workspaces. */
  async function saveMixed(order: 'docs-first' | 'natural' = 'natural'): Promise<FetchSpy> {
    const profiles =
      order === 'docs-first'
        ? ['docs-agent', 'ai-one', 'ai-two']
        : ['ai-one', 'docs-agent', 'ai-two'];
    for (const name of profiles) await saveAgentProfile(name, { api_key: `key-${name}` });
    return server({
      meByKey: {
        'key-ai-one': allMode('AI Agent', 'ai-agent', 'acme-web'),
        'key-ai-two': allMode('AI Agent', 'ai-agent-2', 'acme-lab'),
        'key-docs-agent': selectedMode('Docs-Agent', 'docs-agent', [
          'acme-web',
          'test3',
          'portfolio-main',
          'alpha',
          'beta',
        ]),
      },
    });
  }

  it('mixed keys: all-mode first, then selected, each labelled with its workspaces', async () => {
    asking.interactive = true;
    await saveMixed();
    scriptStdin(['k', 'typed-key']);

    await initCommand({ skills: false, skipUpdateCheck: true });

    const lines = logs.join('\n');
    const order = ['[1] AI Agent', 'acme-web', '[2] AI Agent', 'acme-lab', '[3] Docs-Agent', 'portfolio-main', '[k]'];
    let previous = -1;
    for (const needle of order) {
      const index = lines.indexOf(needle, previous + 1);
      expect(index, `${needle} out of order`).toBeGreaterThan(previous);
      previous = index;
    }
    expect(promptText()).toContain('Choice [1-3, k, Enter = k]');
    // Not one key is ever printed.
    expect(lines).not.toContain('key-ai');
    expect(promptText()).not.toContain('key-ai');
    expect(promptText()).not.toContain('key-docs');
  });

  it('all-mode agent that lists no workspace: the label omits the name', async () => {
    asking.interactive = true;
    await saveAgentProfile('ai-one', { api_key: 'key-ai' });
    server({
      meByKey: {
        'key-ai': { ...allMode('AI Agent', 'ai-agent'), workspaces: [] },
      },
    });
    scriptStdin(['']);

    await initCommand({ skills: false, skipUpdateCheck: true });

    expect(promptText()).toContain('Agent API Key (Enter = use the saved key of AI Agent (all workspaces)): ');
  });

  it('a key whose /me fails is left out of the list', async () => {
    asking.interactive = true;
    await saveAgentProfile('ai-one', { api_key: 'key-ai-one' });
    await saveAgentProfile('ai-two', { api_key: 'key-ai-two' });
    await saveAgentProfile('dead', { api_key: 'key-dead' });
    server({
      meByKey: {
        'key-ai-one': allMode('AI Agent', 'ai-agent', 'acme-web'),
        'key-ai-two': allMode('AI Agent', 'ai-agent-2', 'acme-lab'),
        'key-dead': 'network',
      },
    });
    scriptStdin(['k', 'typed-key']);

    await initCommand({ skills: false, skipUpdateCheck: true });

    expect(promptText()).toContain('Choice [1-2, k, Enter = k]');
    expect(logs.filter((line) => /^\s+\[\d\] AI Agent/.test(line))).toHaveLength(2);
    expect(output()).not.toContain('dead');
  });

  it('Enter in the pick is "a new key": the hidden key prompt follows, no saved key is used', async () => {
    asking.interactive = true;
    await saveAgentProfile('ai-one', { api_key: 'key-ai-one' });
    await saveAgentProfile('ai-two', { api_key: 'key-ai-two' });
    const spy = server({
      meByKey: {
        'key-ai-one': allMode('AI Agent', 'ai-agent', 'acme-web'),
        'key-ai-two': allMode('AI Agent', 'ai-agent-2', 'acme-lab'),
      },
    });
    scriptStdin(['', 'typed-key']);

    await initCommand({ skills: false, skipUpdateCheck: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(promptText()).toContain('Agent API Key');
    expect(bearersFor(spy, /\/areas$/)).toEqual(['typed-key']);
  });

  it('picking a selected key: the workspace question offers only its workspaces, never Create a new workspace', async () => {
    asking.interactive = true;
    await saveAgentProfile('ai-one', { api_key: 'key-ai-one' });
    await saveAgentProfile('docs-agent', { api_key: 'key-docs' });
    const spy = server({
      meByKey: {
        'key-ai-one': allMode('AI Agent', 'ai-agent', 'acme-web'),
        // Even a server that claimed it could create workspaces must not get the offer.
        'key-docs': selectedMode('Docs-Agent', 'docs-agent', [WORKSPACE.name, 'second-one'], true),
      },
    });
    scriptStdin(['2', '1']);

    await initCommand({ skills: false, skipUpdateCheck: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).toContain('[2] Docs-Agent (workspaces: Orbitmap, second-one)');
    expect(bearersFor(spy, /\/areas$/)).toEqual(['key-docs']);
    const text = output();
    expect(text).toContain('Which workspace is this project part of?');
    expect(text).toContain(`[1] Use existing: ${WORKSPACE.name}`);
    expect(text).toContain('[2] Use existing: second-one');
    expect(text).not.toContain('Create a new workspace');
  });

  it('piped, one all-mode key beside a selected one: the all-mode key is reused and its label printed', async () => {
    await saveAgentProfile('docs-agent', { api_key: 'key-docs' });
    await saveAgentProfile('ai-one', { api_key: 'key-ai-one' });
    const spy = server({
      meByKey: {
        'key-docs': selectedMode('Docs-Agent', 'docs-agent', [WORKSPACE.name]),
        'key-ai-one': allMode('AI Agent', 'ai-agent', 'acme-web'),
      },
    });
    scriptStdin([]);

    await initCommand({ skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).toContain(
      'Using the saved key of AI Agent (all workspaces \u00b7 acme-web). Run with --key to use another.',
    );
    expect(bearersFor(spy, /\/areas$/)).toEqual(['key-ai-one']);
  });
});
