/**
 * `orbitmap tasks` outside an area.
 *
 * The listing tests run against a REAL on-disk local workspace through the real
 * `createAdapter`, so what is exercised is the resolution a user actually gets: from the
 * workspace root (no area anywhere) the command must list every area grouped, and from an
 * area it must behave exactly as it always did. How `orbitmap start` picks work is in
 * `start-pick.test.ts`. Offline throughout — no network is touched at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { tasksCommand, type TaskItem } from '../src/commands/tasks.js';
import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';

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

const CLI_AREA = 'my-cli';
const APP_AREA = 'my-app';

let root: string;
let repo: string;
let cliDir: string;
let savedEnv: Record<string, string | undefined>;
let originalCwd: string;
let logs: string[];
let errors: string[];

function out(): string {
  return logs.join('\n');
}

interface TasksJson {
  data: TaskItem[];
  meta: {
    count: number;
    total?: number;
    next_cursor?: string | null;
    per_area?: Array<{ slug: string | null; shown: number; total: number }>;
    applied_filters?: Record<string, unknown>;
    scope?: string;
    workspace?: { slug: string };
  };
}

function json(): TasksJson {
  return JSON.parse(logs.join('\n')) as TasksJson;
}

beforeEach(async () => {
  originalCwd = process.cwd();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-tasks-')));
  repo = join(root, 'repo');
  cliDir = join(repo, 'packages', 'cli');
  mkdirSync(cliDir, { recursive: true });

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const configHome = join(root, 'home');
  mkdirSync(configHome, { recursive: true });
  writeFileSync(join(configHome, 'config.json'), '{}', 'utf-8');
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;

  const store = new LocalStore(join(repo, '.orbitmap'));
  await store.scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'Alpha CLI', slug: CLI_AREA },
  });
  await store.scaffoldArea({ name: 'Beta App', slug: APP_AREA });

  // No `default_area`: a workspace with two areas and nothing pinning one.
  const workspace = await store.readWorkspace();
  delete workspace.default_area;
  await store.writeWorkspace(workspace);

  writeFileSync(
    join(repo, '.orbitmap', 'config.json'),
    JSON.stringify({
      workspace: 'my-orbit',
      areas: { 'packages/cli': CLI_AREA },
    }),
    'utf-8',
  );

  const cli = new LocalAdapter({ workspacePath: join(repo, '.orbitmap'), area: CLI_AREA });
  await cli.createTask({ title: 'CLI critical', status: 'todo', priority: 'critical' });
  await cli.createTask({ title: 'CLI low', status: 'todo', priority: 'low' });

  const app = new LocalAdapter({ workspacePath: join(repo, '.orbitmap'), area: APP_AREA });
  await app.createTask({ title: 'App high', status: 'todo', priority: 'high' });

  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });
  process.exitCode = undefined;
  process.chdir(repo);
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('orbitmap tasks — workspace scope', () => {
  it('lists every area from the workspace root, grouped, instead of failing', async () => {
    await tasksCommand({ json: false });

    expect(errors).toEqual([]);
    expect(process.exitCode).toBeUndefined();

    const rendered = out();
    // The heading names the workspace and the honest count: a list that spans
    // several areas has to say which workspace it spanned.
    expect(rendered).toContain('Tasks (3) — workspace my-orbit');
    expect(rendered).toContain(`Alpha CLI (${CLI_AREA})`);
    expect(rendered).toContain(`Beta App (${APP_AREA})`);
    expect(rendered).toContain('CLI critical');
    expect(rendered).toContain('App high');
    // Areas ordered by name: Alpha before Beta.
    expect(rendered.indexOf('Alpha CLI')).toBeLessThan(rendered.indexOf('Beta App'));
    // …and the scope line says what produced the list: the local envelope carries
    // `applied_filters`, so the command prints the real scope instead of a generic nudge.
    expect(rendered).toContain('Scope: all 2 reachable areas');
    expect(rendered).toContain('status todo,in_progress');
    expect(rendered).toContain('assignee any');
  });

  it('--json keeps the area on every task and marks the scope', async () => {
    await tasksCommand({ json: true });

    const payload = json();
    expect(payload.meta.scope).toBe('workspace');
    expect(payload.meta.workspace?.slug).toBe('my-orbit');
    expect(payload.meta.count).toBe(3);
    expect(payload.data.map((task) => task.area?.slug)).toEqual([
      CLI_AREA,
      CLI_AREA,
      APP_AREA,
    ]);
    for (const task of payload.data) {
      expect(task.area).toMatchObject({ slug: expect.any(String), name: expect.any(String) });
      expect(task.area?.id).toEqual(expect.any(String));
    }
    // Priority rank inside an area: critical before low.
    expect(payload.data.slice(0, 2).map((task) => task.priority)).toEqual([
      'critical',
      'low',
    ]);
  });

  it('honours --status in workspace scope', async () => {
    await tasksCommand({ json: true, status: 'in_progress' });
    expect(json().data).toEqual([]);
  });
});

describe('orbitmap tasks — an area is a FILTER, and only when named (API 9.0.0)', () => {
  it('--area narrows to that area, and says so in applied_filters', async () => {
    await tasksCommand({ json: true, area: CLI_AREA });

    const payload = json();
    expect(payload.data.map((task) => task.title)).toEqual(['CLI critical', 'CLI low']);
    // Rows keep their area even when only one was asked for: the shape of a row does not
    // depend on how the caller scoped the list.
    for (const task of payload.data) {
      expect(task.area?.slug).toBe(CLI_AREA);
    }
    // And the meta states the narrowing, including how much of the reach it hid.
    expect(payload.meta.applied_filters?.areas).toBe(`${CLI_AREA} (1 of 2)`);
    expect(payload.meta.per_area).toEqual([{ slug: CLI_AREA, shown: 2, total: 2 }]);
    expect(payload.meta.count).toBe(2);
    expect(payload.meta.total).toBe(2);
  });

  it('the DIRECTORY area does not narrow the listing', async () => {
    // Standing in `packages/cli` resolves the CLI area (the write target), but a list must
    // still span the workspace: an agent that could not see the other area's work had no
    // way to learn the list was lying by omission.
    process.chdir(cliDir);
    await tasksCommand({ json: false });

    const rendered = out();
    expect(rendered).toMatch(/^Tasks \(3\) — workspace my-orbit:/);
    expect(rendered).toContain('CLI critical');
    expect(rendered).toContain('App high');
    expect(rendered).toContain('Scope: all 2 reachable areas');
  });

  it('--area all clears an ORBITMAP_AREA narrowing', async () => {
    process.env['ORBITMAP_AREA'] = CLI_AREA;
    await tasksCommand({ json: true, area: 'all' });

    const payload = json();
    expect(payload.meta.applied_filters?.areas).toBe('all reachable (2)');
    expect(payload.data).toHaveLength(3);
  });

  it('--area a,b takes both areas even though neither is the context', async () => {
    await tasksCommand({ json: true, area: `${APP_AREA},${CLI_AREA}` });

    const payload = json();
    expect(payload.meta.applied_filters?.areas).toBe('all reachable (2)');
    expect(payload.data).toHaveLength(3);
  });
});
