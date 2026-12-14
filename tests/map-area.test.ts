/**
 * `orbitmap map-area <slug> <dir>` — attach an area that already
 * exists on the server to a local directory, prompt-free.
 *
 * Exists for the one case `orbitmap init` cannot serve unattended: a server-created area
 * with no checkout on disk (the onboarding demo). `init` prompts for an API key unless one
 * is passed on the command line, and an agent must not be handling the user's key — this is
 * the reconciliation step instead.
 *
 * What this file pins:
 *
 * - Writes exactly what `init`'s `writeCloudLayout` writes for a matched directory: the
 *   `areas` entry in the workspace-root `.orbitmap/config.json` and the per-directory
 *   marker `<dir>/.orbitmap/config.json` `{"area": "<slug>"}`.
 * - A subsequent area resolution from inside the mapped directory reports the slug, through
 *   the same `resolveArea` ladder every other command uses.
 * - An unknown slug is refused, naming the slugs that do exist, and writes nothing.
 * - A directory already mapped to a DIFFERENT area is refused, naming both, and writes
 *   nothing.
 * - Re-mapping the same area is a no-op success (idempotent).
 * - `--json` output shape.
 *
 * Hermetic like `tests/init-workspace.test.ts`: `os.homedir()` is mocked into a tmpdir, the
 * OrbitMap home is redirected inside it, and the network is mocked
 * (`tests/support/cloud-api-mock.ts`). Auth is the simplest rung of `resolveAuth`
 * (`ORBITMAP_API_KEY`), so no credentials file needs writing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { area, mockCloudApi } from './support/cloud-api-mock.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { mapAreaCommand } = await import('../src/commands/map-area.js');
const { ORBITMAP_DIR, CONFIG_FILENAME } = await import('../src/paths.js');
const { resolveArea } = await import('../src/workspace-resolve.js');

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
let workspaceRoot: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
let errors: string[];

function workspace(): string {
  return join(home, 'code');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

function rootConfig(): Record<string, unknown> {
  return readJson(join(workspaceRoot, ORBITMAP_DIR, CONFIG_FILENAME));
}

function markerConfig(dir: string): Record<string, unknown> {
  return readJson(join(dir, ORBITMAP_DIR, CONFIG_FILENAME));
}

function hasConfig(dir: string): boolean {
  return existsSync(join(dir, ORBITMAP_DIR, CONFIG_FILENAME));
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-map-area-')));
  home = join(root, 'home');
  workspaceRoot = workspace();
  mkdirSync(workspaceRoot, { recursive: true });
  fakeHomedir.dir = home;

  originalCwd = process.cwd();
  process.chdir(workspaceRoot);

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env['ORBITMAP_CONFIG_HOME'] = join(home, ORBITMAP_DIR);
  process.env['ORBITMAP_API_KEY'] = 'test-key';

  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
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

describe('map-area — writes what init writes', () => {
  it('writes the root areas map entry and the per-directory marker', async () => {
    mockCloudApi({ areas: [area('doctor-booking-demo')] });
    const dir = join(workspaceRoot, 'doctor-booking-demo');
    mkdirSync(dir);

    await mapAreaCommand('doctor-booking-demo', './doctor-booking-demo', { json: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(rootConfig()['areas']).toEqual({ 'doctor-booking-demo': 'doctor-booking-demo' });
    expect(markerConfig(dir)).toEqual(
      expect.objectContaining({ area: 'doctor-booking-demo' }),
    );
  });

  it('resolves the area from inside the mapped directory afterwards', async () => {
    mockCloudApi({ areas: [area('doctor-booking-demo')] });
    const dir = join(workspaceRoot, 'doctor-booking-demo');
    mkdirSync(dir);

    await mapAreaCommand('doctor-booking-demo', './doctor-booking-demo', { json: false });

    const resolved = resolveArea({ cwd: dir, config: {} });
    expect(resolved.area).toBe('doctor-booking-demo');
  });

  it('never prompts and exits 0 for a directory named "."', async () => {
    mockCloudApi({ areas: [area('this-repo')] });

    await mapAreaCommand('this-repo', '.', { json: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(rootConfig()['areas']).toEqual({ '.': 'this-repo' });
    // The root gets no separate marker (its own `areas["."]` entry already says what it is).
  });
});

describe('map-area — refusals', () => {
  it('refuses an unknown slug, naming the slugs that do exist, and writes nothing', async () => {
    mockCloudApi({ areas: [area('orbitmap-cli'), area('acme-app')] });
    const dir = join(workspaceRoot, 'ghost');
    mkdirSync(dir);

    await mapAreaCommand('ghost-area', './ghost', { json: false });

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('ghost-area');
    expect(errors.join('\n')).toContain('orbitmap-cli');
    expect(errors.join('\n')).toContain('acme-app');
    expect(hasConfig(workspaceRoot)).toBe(false);
    expect(hasConfig(dir)).toBe(false);
  });

  it('refuses a directory that does not exist', async () => {
    mockCloudApi({ areas: [area('doctor-booking-demo')] });

    await mapAreaCommand('doctor-booking-demo', './nope', { json: false });

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('nope');
    expect(hasConfig(workspaceRoot)).toBe(false);
  });

  it('refuses a directory already mapped to a different area, naming both, and writes nothing', async () => {
    mockCloudApi({ areas: [area('area-a'), area('area-b')] });
    const dir = join(workspaceRoot, 'shared-dir');
    mkdirSync(dir);

    await mapAreaCommand('area-a', './shared-dir', { json: false });
    expect(process.exitCode ?? 0).toBe(0);

    const before = rootConfig();

    await mapAreaCommand('area-b', './shared-dir', { json: false });

    expect(process.exitCode).toBe(1);
    const message = errors.join('\n');
    expect(message).toContain('area-a');
    expect(message).toContain('area-b');
    // Nothing changed: the earlier mapping to area-a is intact.
    expect(rootConfig()).toEqual(before);
    expect(markerConfig(dir)['area']).toBe('area-a');
  });

  it('re-mapping the same area is a no-op success (idempotent)', async () => {
    mockCloudApi({ areas: [area('area-a')] });
    const dir = join(workspaceRoot, 'shared-dir');
    mkdirSync(dir);

    await mapAreaCommand('area-a', './shared-dir', { json: false });
    expect(process.exitCode ?? 0).toBe(0);

    await mapAreaCommand('area-a', './shared-dir', { json: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(rootConfig()['areas']).toEqual({ 'shared-dir': 'area-a' });
    expect(markerConfig(dir)['area']).toBe('area-a');
  });
});

describe('map-area — --json', () => {
  it('reports the mapping shape', async () => {
    mockCloudApi({ areas: [area('doctor-booking-demo')] });
    const dir = join(workspaceRoot, 'doctor-booking-demo');
    mkdirSync(dir);

    await mapAreaCommand('doctor-booking-demo', './doctor-booking-demo', { json: true });

    expect(process.exitCode ?? 0).toBe(0);
    const payload = JSON.parse(logs.join('\n')) as {
      data: { area: string; dir: string; root: string; already_mapped: boolean };
    };
    expect(payload.data.area).toBe('doctor-booking-demo');
    expect(payload.data.dir).toBe(dir);
    expect(payload.data.root).toBe(workspaceRoot);
    expect(payload.data.already_mapped).toBe(false);
  });

  it('reports an error envelope for an unknown slug', async () => {
    mockCloudApi({ areas: [area('orbitmap-cli')] });
    const dir = join(workspaceRoot, 'ghost');
    mkdirSync(dir);

    await mapAreaCommand('ghost-area', './ghost', { json: true });

    expect(process.exitCode).toBe(1);
    const payload = JSON.parse(errors.join('\n')) as { error: { message: string } };
    expect(payload.error.message).toContain('ghost-area');
  });
});
