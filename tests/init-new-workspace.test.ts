/**
 * `orbitmap init` can start a new workspace from the terminal.
 *
 * Picking only among the workspaces whose areas `/areas` shows would leave a project outside
 * every connected workspace with no path from the terminal, and a workspace with zero areas
 * invisible. With API 10.22.0 `GET /me` lists every workspace the agent reaches
 * (empty ones too) and says whether it may create one; `POST /workspaces` creates it.
 *
 * What this file pins:
 *
 * - **`Create a new workspace` is the default** in a folder outside every connected
 *   workspace — no workspace root above, no visible area matching it or its subdirectories.
 *   Every reachable workspace is listed as `Use existing: <name>  (areas: …)`.
 * - **It is not the default** when this folder matches an area; it is still offered, last,
 *   and the first existing workspace is the default.
 * - **The name has no default**: `Name for the new workspace:` re-asks an empty
 *   answer, three attempts in all, then the run stops with nothing written.
 * - **Creating waits for the manifest**: the workspace is a row of it, `POST /workspaces`
 *   happens only after the confirmation, with the name typed at that prompt.
 * - **Area creation and the onboarding scan follow in the new workspace** (`workspace_id`).
 * - **Scripted runs never create a workspace** unless `--new-workspace [name]` says so.
 * - **An older server** (404 on `/me`) gets the `/areas` grouping and no New option.
 * - **An empty workspace** from `/me` is listed and can be chosen.
 *
 * Hermetic like `tests/init-workspace.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  area,
  bodyOf,
  mockCloudApi,
  OTHER_WORKSPACE,
  WORKSPACE,
  type MockArea,
  type MockCloudOptions,
  type MockMe,
} from './support/cloud-api-mock.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand } = await import('../src/commands/init.js');
const { ORBITMAP_DIR } = await import('../src/paths.js');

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

const API_KEY = 'orbitmap_new_workspace_test_key';

/** The id the mock gives the first workspace it creates. */
const CREATED_ID = '019c9505-4444-7000-8000-000000000001';

const EMPTY_WORKSPACE = {
  id: '019c9505-0000-7000-8000-000000000009',
  name: 'Mobile app',
  slug: 'mobile-app',
};

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
let prompts: string[];

function output(): string {
  return logs.join('\n');
}

function promptText(): string {
  return prompts.join('');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

function configOf(dir: string): Record<string, unknown> {
  return readJson(join(dir, ORBITMAP_DIR, 'config.json'));
}

/** `<home>/code/<name>`, a git checkout (no remote), made the working directory. */
function enter(name: string): string {
  const dir = join(home, 'code', name);
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  process.chdir(dir);
  return dir;
}

function scriptStdin(lines: string[]): void {
  const stream = Readable.from([lines.map((l) => `${l}\n`).join('')]) as unknown as NodeJS.ReadStream;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

/** An all-workspaces agent that may create workspaces, reaching `workspaces`. */
function canCreate(workspaces: MockMe['workspaces']): MockMe {
  return {
    agent: { name: "Anna's Agent", slug: 'anna-agent', access_mode: 'all' },
    can_create_workspaces: true,
    workspaces,
  };
}

const ME_ONE_WORKSPACE = canCreate([{ ...WORKSPACE, area_count: 1 }]);

type FetchSpy = ReturnType<typeof mockCloudApi>;

function server(areas: MockArea[], options: Omit<MockCloudOptions, 'areas'> = {}): FetchSpy {
  return mockCloudApi({ areas, createAreas: true, ...options });
}

/** Bodies of every `<method> <path>` request, in order. */
function bodies(spy: FetchSpy, method: string, path: RegExp): Array<Record<string, unknown>> {
  return spy.mock.calls
    .filter(
      ([url, init]) =>
        path.test(String(url)) &&
        ((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase() === method,
    )
    .map(([, init]) => bodyOf(init as RequestInit));
}

function workspaceCreates(spy: FetchSpy): Array<Record<string, unknown>> {
  return bodies(spy, 'POST', /\/workspaces$/);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-new-workspace-')));
  home = join(root, 'home');
  mkdirSync(join(home, 'code'), { recursive: true });
  fakeHomedir.dir = home;

  originalCwd = process.cwd();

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

/** The lines of the workspace question, from its heading up to the `Choice` prompt. */
function workspaceQuestion(): string[] {
  const start = logs.indexOf('  Which workspace is this project part of?');
  expect(start).toBeGreaterThanOrEqual(0);
  const lines = [logs[start]!];
  for (const line of logs.slice(start + 1)) {
    if (!/^ {2}\[\d+\] /.test(line)) break;
    lines.push(line);
  }
  return lines;
}

/** How many times `question` was asked. */
function timesAsked(question: string): number {
  return promptText().split(question).length - 1;
}

const NAME_PROMPT = '  Name for the new workspace: ';

describe('init — Create a new workspace', () => {
  it('outside every workspace: the exact list, Enter picks Create, then the name is asked', async () => {
    const onshop = { id: '019c9505-0000-7000-8000-00000000000a', name: 'onshop', slug: 'onshop' };
    const test3 = { id: '019c9505-0000-7000-8000-00000000000b', name: 'test3', slug: 'test3' };
    enter('shop-api');
    const spy = server(
      [
        area('app', { workspace: onshop }),
        area('web', { workspace: onshop }),
        area('api', { workspace: test3 }),
      ],
      {
        me: canCreate([
          { ...onshop, area_count: 2 },
          { ...test3, area_count: 1 },
        ]),
      },
    );
    scriptStdin([API_KEY, '', 'Shop', '']);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(workspaceQuestion()).toEqual([
      '  Which workspace is this project part of?',
      '  [1] Create a new workspace   (default)',
      '  [2] Use existing: onshop  (areas: app, web)',
      '  [3] Use existing: test3   (areas: api)',
    ]);
    expect(promptText()).toContain('  Choice [1-3, Enter = 1]: ');
    // Asked once, with no default offered in brackets.
    expect(timesAsked(NAME_PROMPT)).toBe(1);
    expect(promptText()).not.toContain('Name for the new workspace [');
    expect(workspaceCreates(spy)).toEqual([{ name: 'Shop' }]);
  });

  it('the area and the scan follow in the new workspace', async () => {
    const dir = enter('shop-api');
    const spy = server([area('website')], { me: ME_ONE_WORKSPACE });
    // Key, Enter (Create a new workspace), the name, Enter (manifest).
    scriptStdin([API_KEY, '', 'shop-api', '']);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    const text = output();
    expect(text).toContain('[1] Create a new workspace   (default)');
    expect(text).toContain(`[2] Use existing: ${WORKSPACE.name}  (areas: website)`);
    // Listed in the manifest the user confirmed.
    expect(text).toContain('Workspace to create: "shop-api"');

    expect(workspaceCreates(spy)).toEqual([{ name: 'shop-api' }]);
    // Area creation runs in the new workspace, and so does the onboarding scan.
    expect(bodies(spy, 'POST', /\/areas$/)).toEqual([
      expect.objectContaining({ name: 'shop-api', workspace_id: CREATED_ID }),
    ]);
    expect(bodies(spy, 'POST', /\/onboarding\/scan$/)).toEqual([
      expect.objectContaining({ workspace_id: CREATED_ID }),
    ]);
    expect(configOf(dir)).toMatchObject({
      workspace_id: CREATED_ID,
      workspace: 'shop-api',
      areas: { '.': 'shop-api' },
    });
  });

  it('is created only after the manifest is confirmed: cancelling creates nothing', async () => {
    enter('shop-api');
    const spy = server([area('website')], { me: ME_ONE_WORKSPACE });
    scriptStdin([API_KEY, '', 'shop-api', 'n']);

    await initCommand({ cloud: true, skills: false });

    expect(output()).toContain('Workspace to create: "shop-api"');
    expect(output()).toContain('Cancelled');
    expect(workspaceCreates(spy)).toEqual([]);
    expect(bodies(spy, 'POST', /\/areas$/)).toEqual([]);
  });

  it('createWorkspace is called with the name typed at the name prompt', async () => {
    enter('shop-api');
    const spy = server([area('website')], { me: ME_ONE_WORKSPACE });
    scriptStdin([API_KEY, '', 'Shop API']);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(workspaceCreates(spy)).toEqual([{ name: 'Shop API' }]);
    expect(output()).toContain('Created workspace "Shop API".');
  });

  it('an empty name is asked again, and the name typed next is used', async () => {
    enter('shop-api');
    const spy = server([area('website')], { me: ME_ONE_WORKSPACE });
    scriptStdin([API_KEY, '', '', '  ', 'Shop API', '']);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(timesAsked(NAME_PROMPT)).toBe(3);
    expect(logs.filter((line) => line === '  Please type a name for the new workspace.')).toHaveLength(2);
    expect(workspaceCreates(spy)).toEqual([{ name: 'Shop API' }]);
  });

  it('three empty names stop the run with nothing written', async () => {
    const dir = enter('shop-api');
    const spy = server([area('website')], { me: ME_ONE_WORKSPACE });
    scriptStdin([API_KEY, '', '', '', '']);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode).toBe(1);
    expect(timesAsked(NAME_PROMPT)).toBe(3);
    expect(output()).toContain('Error: no workspace name given.');
    expect(workspaceCreates(spy)).toEqual([]);
    expect(bodies(spy, 'POST', /\/areas$/)).toEqual([]);
    expect(existsSync(join(dir, ORBITMAP_DIR))).toBe(false);
    expect(existsSync(join(home, ORBITMAP_DIR, 'credentials.json'))).toBe(false);
  });

  it('is not the default when this folder matches an area — existing first, Create last', async () => {
    const dir = enter('website');
    const spy = server([area('website'), area('blog', { workspace: OTHER_WORKSPACE })], {
      me: canCreate([
        { ...WORKSPACE, area_count: 1 },
        { ...OTHER_WORKSPACE, area_count: 1 },
      ]),
    });
    scriptStdin([API_KEY]);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(workspaceQuestion()).toEqual([
      '  Which workspace is this project part of?',
      `  [1] Use existing: ${WORKSPACE.name}      (areas: website)   (default)`,
      `  [2] Use existing: ${OTHER_WORKSPACE.name}  (areas: blog)`,
      '  [3] Create a new workspace',
    ]);
    expect(timesAsked(NAME_PROMPT)).toBe(0);
    expect(workspaceCreates(spy)).toEqual([]);
    expect(configOf(dir)).toMatchObject({ workspace_id: WORKSPACE.id });
  });

  it('is not the default inside an existing workspace root', async () => {
    const dir = enter('website');
    // The root above is written by a first run…
    const spy = server([area('website')], { me: ME_ONE_WORKSPACE });
    await initCommand({ key: API_KEY, skills: false });
    expect(configOf(dir)).toMatchObject({ workspace_id: WORKSPACE.id });

    // …and a sub-folder of it that matches nothing still belongs to that workspace.
    const sub = join(dir, 'tools');
    mkdirSync(sub, { recursive: true });
    process.chdir(sub);
    logs.length = 0;
    scriptStdin([]);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).not.toContain('(default)');
    expect(workspaceCreates(spy)).toEqual([]);
  });

  it('a brand-new account keeps its one empty workspace rather than defaulting to a second', async () => {
    const dir = enter('shop-api');
    const spy = server([], { me: canCreate([{ ...WORKSPACE, area_count: 0 }]) });
    scriptStdin([API_KEY]);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(workspaceCreates(spy)).toEqual([]);
    expect(bodies(spy, 'POST', /\/areas$/)).toEqual([
      expect.objectContaining({ name: 'shop-api', workspace_id: WORKSPACE.id }),
    ]);
    expect(configOf(dir)).toMatchObject({ workspace_id: WORKSPACE.id });
  });

  it('a key that may not create workspaces is not offered one', async () => {
    enter('shop-api');
    const spy = server([area('website')], {
      me: { ...ME_ONE_WORKSPACE, can_create_workspaces: false },
    });
    scriptStdin([API_KEY]);

    await initCommand({ cloud: true, skills: false });

    expect(output()).not.toContain('Create a new workspace');
    expect(workspaceCreates(spy)).toEqual([]);
  });
});

describe('init — scripted runs and --new-workspace', () => {
  it('a scripted run never creates a workspace on its own', async () => {
    const dir = enter('shop-api');
    const spy = server([area('website')], { me: ME_ONE_WORKSPACE });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(workspaceCreates(spy)).toEqual([]);
    expect(configOf(dir)).toMatchObject({ workspace_id: WORKSPACE.id });
  });

  it('--new-workspace creates one named after the folder, then its area', async () => {
    const dir = enter('shop-api');
    const spy = server([area('website')], { me: ME_ONE_WORKSPACE });

    await initCommand({ key: API_KEY, newWorkspace: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(workspaceCreates(spy)).toEqual([{ name: 'shop-api' }]);
    expect(bodies(spy, 'POST', /\/areas$/)).toEqual([
      expect.objectContaining({ workspace_id: CREATED_ID }),
    ]);
    expect(configOf(dir)).toMatchObject({ workspace_id: CREATED_ID });
    // The scripted summary names it too.
    expect(output()).toContain('Workspace created: "shop-api"');
  });

  it('--new-workspace <name> uses that name', async () => {
    enter('shop-api');
    const spy = server([area('website')], { me: ME_ONE_WORKSPACE });

    await initCommand({ key: API_KEY, newWorkspace: 'Shop', skills: false });

    expect(workspaceCreates(spy)).toEqual([{ name: 'Shop' }]);
  });

  it('--new-workspace with a key that may not create one stops before writing anything', async () => {
    const dir = enter('shop-api');
    const spy = server([area('website')], {
      me: { ...ME_ONE_WORKSPACE, can_create_workspaces: false },
    });

    await initCommand({ key: API_KEY, newWorkspace: true, skills: false });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('cannot create workspaces');
    expect(workspaceCreates(spy)).toEqual([]);
    expect(existsSync(join(dir, ORBITMAP_DIR))).toBe(false);
    expect(existsSync(join(home, ORBITMAP_DIR, 'credentials.json'))).toBe(false);
  });

  it('a refused create (409) stops the run and leaves the machine untouched', async () => {
    const dir = enter('shop-api');
    const spy = server([area('website')], {
      me: ME_ONE_WORKSPACE,
      workspaceError: {
        code: 'WORKSPACE_SLUG_TAKEN',
        message: "A workspace with slug 'shop-api' already exists in this account.",
        status: 409,
      },
    });

    await initCommand({ key: API_KEY, newWorkspace: true, skills: false });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('could not create workspace "shop-api"');
    expect(bodies(spy, 'POST', /\/areas$/)).toEqual([]);
    expect(existsSync(join(dir, ORBITMAP_DIR))).toBe(false);
    expect(existsSync(join(home, ORBITMAP_DIR, 'credentials.json'))).toBe(false);
  });
});

describe('init — workspaces from GET /me', () => {
  it('an older server (404 on /me) gets the /areas grouping and no Create option', async () => {
    const dir = enter('shop-api');
    const spy = server([area('website'), area('blog', { workspace: OTHER_WORKSPACE })], {
      me: 'not-found',
    });
    scriptStdin([API_KEY, '2']);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    const text = output();
    expect(text).toContain(`[1] Use existing: ${WORKSPACE.name}`);
    expect(text).toContain(`[2] Use existing: ${OTHER_WORKSPACE.name}`);
    expect(text).not.toContain('Create a new workspace');
    expect(workspaceCreates(spy)).toEqual([]);
    expect(configOf(dir)).toMatchObject({ workspace_id: OTHER_WORKSPACE.id });
  });

  it('an empty workspace from /me is listed and can be chosen with Use existing', async () => {
    const dir = enter('shop-api');
    const spy = server([area('website')], {
      me: canCreate([
        { ...WORKSPACE, area_count: 1 },
        { ...EMPTY_WORKSPACE, area_count: 0 },
      ]),
    });
    // [1] Create a new workspace (default), [2] Orbitmap, [3] Mobile app.
    scriptStdin([API_KEY, '3']);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(workspaceQuestion()).toEqual([
      '  Which workspace is this project part of?',
      '  [1] Create a new workspace   (default)',
      `  [2] Use existing: ${WORKSPACE.name}    (areas: website)`,
      `  [3] Use existing: ${EMPTY_WORKSPACE.name}  (areas: none yet)`,
    ]);
    expect(timesAsked(NAME_PROMPT)).toBe(0);
    expect(workspaceCreates(spy)).toEqual([]);
    expect(bodies(spy, 'POST', /\/areas$/)).toEqual([
      expect.objectContaining({ name: 'shop-api', workspace_id: EMPTY_WORKSPACE.id }),
    ]);
    expect(configOf(dir)).toMatchObject({ workspace_id: EMPTY_WORKSPACE.id });
  });

  it('a scripted run can name an empty workspace with --workspace-id', async () => {
    const dir = enter('shop-api');
    server([area('website')], {
      me: canCreate([
        { ...WORKSPACE, area_count: 1 },
        { ...EMPTY_WORKSPACE, area_count: 0 },
      ]),
    });

    await initCommand({ key: API_KEY, workspaceId: 'mobile-app', skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(configOf(dir)).toMatchObject({ workspace_id: EMPTY_WORKSPACE.id });
  });

  it('a scripted run still picks the one workspace with areas when /me adds empty ones', async () => {
    const dir = enter('shop-api');
    server([area('website')], {
      me: canCreate([
        { ...WORKSPACE, area_count: 1 },
        { ...EMPTY_WORKSPACE, area_count: 0 },
      ]),
    });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(configOf(dir)).toMatchObject({ workspace_id: WORKSPACE.id });
  });
});
