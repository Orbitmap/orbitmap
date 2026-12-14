/**
 * `orbitmap context` as the primary context source for agents.
 *
 * Everything runs against a real on-disk local workspace through the REAL `createAdapter`,
 * so the ladder under test is the one a user actually gets: the command reports the
 * workspace, the directory → area map and the area the current directory resolves to,
 * together with the rung that produced it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { contextCommand, type ContextOutput } from '../src/commands/context.js';
import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { printError } from '../src/output.js';
import { requireArea } from '../src/workspace-resolve.js';

/** Scrubbed for every test: any of these would silently outrank the rungs under test. */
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
let appDir: string;
let savedEnv: Record<string, string | undefined>;
let originalCwd: string;
let logs: string[];
let errors: string[];

function out(): string {
  return logs.join('\n');
}

function json(): ContextOutput {
  return JSON.parse(logs.join('\n')) as ContextOutput;
}

beforeEach(async () => {
  originalCwd = process.cwd();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-context-')));
  repo = join(root, 'repo');
  cliDir = join(repo, 'packages', 'cli');
  appDir = join(repo, 'packages', 'app');
  mkdirSync(cliDir, { recursive: true });
  mkdirSync(appDir, { recursive: true });

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // Never read (or migrate) the developer's real ~/.orbitmap. The empty file matters:
  // `resolveReadPath` falls back to the legacy `~/.orbitmap/config.json` when the
  // relocated home has none, and a machine-wide `area` there would win the `config` rung.
  const configHome = join(root, 'home');
  mkdirSync(configHome, { recursive: true });
  writeFileSync(join(configHome, 'config.json'), '{}', 'utf-8');
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;

  // A workspace living inside the repo: <repo>/.orbitmap is both the workspace and the
  // project's own OrbitMap directory, which is what makes the mode local.
  const store = new LocalStore(join(repo, '.orbitmap'));
  await store.scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'My CLI', slug: CLI_AREA },
  });
  await store.scaffoldArea({ name: 'My App', slug: APP_AREA });

  // Schema v2 committable half: workspace identity + the directory → area map.
  writeFileSync(
    join(repo, '.orbitmap', 'config.json'),
    JSON.stringify({
      workspace: 'my-orbit',
      areas: { 'packages/cli': CLI_AREA, 'packages/app': APP_AREA },
    }),
    'utf-8',
  );

  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });
  process.exitCode = undefined;
  process.chdir(cliDir);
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

describe('orbitmap context --json', () => {
  it('reports the workspace, the directory map and the area resolved from cwd', async () => {
    await contextCommand({ json: true });

    expect(errors).toEqual([]);
    const payload = json();

    expect(payload.workspace).toEqual({
      slug: 'my-orbit',
      name: 'My Orbit',
      source: 'project-config',
      path: join(repo, '.orbitmap'),
    });
    expect(payload.resolved_area).toBe(CLI_AREA);
    expect(payload.area_source).toBe('cwd-map');
    expect(payload.mode).toBe('local');
    expect(payload.cwd).toBe(realpathSync(process.cwd()));

    // Deepest first, both entries from the committable config.
    expect(payload.areas_map).toEqual(
      expect.arrayContaining([
        { area: CLI_AREA, dir: cliDir, from: 'config' },
        { area: APP_AREA, dir: appDir, from: 'config' },
      ]),
    );
    expect(payload.areas_map).toHaveLength(2);
  });

  it('passes the 10.0.0 `data` envelope through untouched', async () => {
    await contextCommand({ json: true });

    const payload = json();
    expect(payload.data.agent).toBeDefined();
    expect(payload.data.area?.slug).toBe(CLI_AREA);
    expect(Array.isArray(payload.data.missions)).toBe(true);
    expect(Array.isArray(payload.data.intents)).toBe(true);
    expect(Array.isArray(payload.data.workitems)).toBe(true);
    expect(Array.isArray(payload.data.documents)).toBe(true);
    // Every workspace area rides along — one context call answers "where may I work".
    expect(payload.data.areas.map((a) => a.slug).sort()).toEqual([APP_AREA, CLI_AREA]);
    expect(payload.data.meta.more.intent).toContain('intent show IN-x');
    // Gone in 10.0.0 — a consumer reading these now gets nothing.
    expect(payload.data).not.toHaveProperty('tasks');
    expect(payload.data).not.toHaveProperty('active_mission');
    expect(payload.data).not.toHaveProperty('open_intents');
    expect(payload.data.agent).not.toHaveProperty('introduction');
  });

  it('resolves the other area when run from its directory', async () => {
    process.chdir(appDir);
    await contextCommand({ json: true });

    expect(json().resolved_area).toBe(APP_AREA);
    expect(json().area_source).toBe('cwd-map');
  });

  it('reports `flag` as the source when --area is passed', async () => {
    await contextCommand({ json: true, area: APP_AREA });

    expect(json().resolved_area).toBe(APP_AREA);
    expect(json().area_source).toBe('flag');
  });

  it('reports `env` as the source when ORBITMAP_AREA is set', async () => {
    process.env['ORBITMAP_AREA'] = APP_AREA;
    await contextCommand({ json: true });

    expect(json().resolved_area).toBe(APP_AREA);
    expect(json().area_source).toBe('env');
  });

  it('reports an empty map and a null area outside any mapped directory', async () => {
    // A workspace of its own, with no `areas` map and no area to auto-select.
    const bare = join(root, 'bare');
    mkdirSync(bare, { recursive: true });
    await new LocalStore(join(bare, '.orbitmap')).scaffold({
      name: 'Bare',
      slug: 'bare',
    });
    process.chdir(bare);

    await contextCommand({ json: true });

    const payload = json();
    expect(payload.areas_map).toEqual([]);
    expect(payload.resolved_area).toBeNull();
    expect(payload.area_source).toBeNull();
    expect(payload.workspace.name).toBe('Bare');
  });
});

describe('orbitmap context (human readable)', () => {
  it('prints the workspace, the resolved area with its source and the directory map', async () => {
    await contextCommand({ json: false });

    expect(errors).toEqual([]);
    const rendered = out();
    // Values only: the label column's padding is layout, not contract.
    expect(rendered).toMatch(/Workspace:\s+My Orbit \(my-orbit\)/);
    expect(rendered).toMatch(/Source:\s+project-config/);
    expect(rendered).toContain(join(repo, '.orbitmap'));
    expect(rendered).toMatch(/Mode:\s+local/);
    expect(rendered).toContain(CLI_AREA);
    expect(rendered).toContain('cwd-map');
    expect(rendered).toContain('Mapped directories (2):');
    expect(rendered).toContain(cliDir);
    expect(rendered).toContain(appDir);
  });

  it('says so when no area resolved', async () => {
    const bare = join(root, 'bare');
    mkdirSync(bare, { recursive: true });
    await new LocalStore(join(bare, '.orbitmap')).scaffold({ name: 'Bare', slug: 'bare' });
    process.chdir(bare);

    await contextCommand({ json: false });

    expect(out()).toContain('Resolved area: (none)');
    expect(out()).toContain('Mapped directories: none');
  });

  it('renders the 10.0.0 matching material: missions, grouped intents, workitems, docs, more', async () => {
    // Seed through the REAL adapter write surface — never by hand-writing files.
    const seeder = new LocalAdapter({
      workspacePath: join(repo, '.orbitmap'),
      area: CLI_AREA,
    });
    const unwrap = (envelope: unknown): Record<string, unknown> =>
      (envelope as { data: Record<string, unknown> }).data;

    const mission = unwrap(
      await seeder.createMission({
        name: 'Ship v1',
        outcome: 'V1 is live for early users.\n---\nLonger outcome narrative.',
      }),
    );
    const missionNumber = mission.display_number as string;
    await seeder.setMissionStatus(missionNumber, { status: 'active', logs: [{ type: 'note', content: 'Activating the mission for the test.' }] });

    // An intent on the mission (explicit TL;DR rule), a backlog one, and a CLOSED one —
    // closed intents stay in the payload and must be visibly marked.
    const onMission = unwrap(
      await seeder.createIntent({
        name: 'Fast signup',
        outcome: 'Signup in under 3 steps.\n---\nFull outcome text.',
      }),
    );
    await seeder.linkMissionItem(missionNumber, {
      item_type: 'intent',
      item_id: onMission.id as string,
    });
    await seeder.createIntent({ name: 'Dark mode', outcome: 'Dark theme everywhere.' });
    await seeder.createIntent({ name: 'Old migration', status: 'done' });

    // A mission-linked, intent-less task — the definition of a workitem.
    const task = unwrap(await seeder.createTask({ title: 'Rotate signing keys' }));
    await seeder.linkMissionItem(missionNumber, {
      item_type: 'task',
      item_id: task.task_id as string,
    });

    await seeder.importDocument({
      title: 'Auth Guide',
      type: 'guide',
      context: 'When touching auth flows.',
      content: 'Body.',
    });

    await contextCommand({ json: false });

    expect(errors).toEqual([]);
    const rendered = out();

    // Missions: the active one marked, with its outcome TL;DR (not the full field).
    expect(rendered).toContain(`▸ ${missionNumber} Ship v1 [active]`);
    expect(rendered).toContain('V1 is live for early users.');
    expect(rendered).not.toContain('Longer outcome narrative.');

    // Intents grouped by mission, then the backlog; TL;DR line per intent.
    expect(rendered).toContain(`${missionNumber} — Ship v1:`);
    expect(rendered).toContain('Fast signup [new]');
    expect(rendered).toContain('Signup in under 3 steps.');
    expect(rendered).not.toContain('Full outcome text.');
    expect(rendered).toContain('Backlog / other:');
    expect(rendered).toContain('Dark mode [new]');

    // The closed intent is present AND visibly marked.
    expect(rendered).toContain('Old migration [done — closed]');

    // Workitems: mission-linked, intent-less work with its area + mission handle.
    expect(rendered).toContain('Work items (1)');
    expect(rendered).toContain(`Rotate signing keys [todo] (${CLI_AREA} · ${missionNumber})`);

    // Documents with when_to_use, and the closing meta.more pointer line.
    expect(rendered).toContain('auth-guide — Auth Guide');
    expect(rendered).toContain('When touching auth flows.');
    expect(rendered).toContain('More: intent show IN-x · tasks --intent IN-x');
  });
});

describe('AREA_CONTEXT_REQUIRED messages', () => {
  it('lists the mapped directories as paths, not [object Object]', () => {
    try {
      requireArea(undefined, ['my-cli'], { cwd: cliDir });
      expect.fail('requireArea must throw without an area');
    } catch (error) {
      printError(error, false);
    }

    const rendered = errors.join('\n');
    expect(rendered).toContain('AREA_CONTEXT_REQUIRED');
    expect(rendered).toContain('Mapped directories');
    expect(rendered).toContain(`${CLI_AREA}: ${cliDir}`);
    expect(rendered).toContain(`${APP_AREA}: ${appDir}`);
    expect(rendered).not.toContain('[object Object]');
    expect(rendered).toContain('available_areas: my-cli');
  });

  it('keeps the machine-readable details in --json mode', () => {
    try {
      requireArea(undefined, undefined, { cwd: cliDir });
      expect.fail('requireArea must throw without an area');
    } catch (error) {
      printError(error, true);
    }

    const body = JSON.parse(errors.join('\n')) as {
      error: { code: string; details?: { mapped_directories?: Array<{ area: string; dir: string }> } };
    };
    expect(body.error.code).toBe('AREA_CONTEXT_REQUIRED');
    expect(body.error.details?.mapped_directories).toEqual(
      expect.arrayContaining([{ area: CLI_AREA, dir: cliDir }]),
    );
  });
});
