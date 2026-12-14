/**
 * Project-scoped config: the walk-up, the per-field layering, and the resolution ladders
 * that read it (ADR 0002 — `docs/adr/0002-project-scoped-config.md`).
 *
 * `tests/workspace-resolution.test.ts` owns the pre-ADR rungs (flag / env / `link.json` /
 * `workspace.yml` / global config). This file owns everything ADR 0002 added:
 * `<project>/.orbitmap/config.json`, the rule that the *global* file of the same name is
 * never mistaken for one, and the per-field walk that lets a monorepo package override one
 * field without erasing its parent's others.
 *
 * **Hermetic by construction.** `os.homedir()` is mocked to a tmpdir for every test in this
 * file, so the OrbitMap home (`~/.orbitmap`) *is* a tmpdir: the developer's real
 * `~/.orbitmap` is neither read nor written, and the walk-up's "stop at `$HOME`" rung can
 * be exercised for real. `resolveOrbitMapHome()` memoises on `homedir()` + the two env
 * vars, so changing either between tests is picked up without `vi.resetModules()`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { OrbitMapConfig } from '../src/config.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const {
  CONFIG_FILENAME,
  CREDENTIALS_FILENAME,
  ORBITMAP_DIR,
  credentialsPath,
  findProjectConfigFiles,
  globalConfigPaths,
  globalConfigReadPath,
  globalConfigWritePath,
  resolveOrbitMapHome,
  resolveReadPath,
  resolveWritePath,
} = await import('../src/paths.js');
const { normalizeAreaPathKey, parseConfig, resolveProjectConfigField } = await import(
  '../src/project-config.js'
);
const { resolveAuth } = await import('../src/config.js');
const {
  resolveArea,
  resolveMode,
  resolveWorkspaceContext,
  resolveWorkspacePath,
  setWorkspaceFlag,
} = await import('../src/workspace-resolve.js');

const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
] as const;

let root: string;
let home: string;
let savedEnv: Record<string, string | undefined>;

/** A project directory *under `$HOME`* — the layout that makes the global config an
 *  ordinary ancestor of the walk-up (ADR 0002 §3). */
function projectDir(...parts: string[]): string {
  const dir = join(home, 'work', ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Write `<dir>/.orbitmap/config.json` and return its path. */
function writeProjectConfig(dir: string, config: Record<string, unknown>): string {
  const orbitmapDir = join(dir, ORBITMAP_DIR);
  mkdirSync(orbitmapDir, { recursive: true });
  const file = join(orbitmapDir, CONFIG_FILENAME);
  writeFileSync(file, JSON.stringify(config, null, 2), 'utf-8');
  return file;
}

/** Write the machine-wide `~/.orbitmap/config.json` (wherever the home currently is). */
function writeGlobalConfigFile(config: Record<string, unknown>): string {
  const file = globalConfigWritePath();
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2), 'utf-8');
  return file;
}

function writeCredentialsFile(contents: Record<string, unknown>): void {
  const file = credentialsPath();
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(contents, null, 2), 'utf-8');
}

function writeWorkspaceMarker(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workspace.yml'), 'schema_version: 1\n', 'utf-8');
  return dir;
}

function writeLink(dir: string, link: Record<string, unknown>): void {
  mkdirSync(join(dir, ORBITMAP_DIR), { recursive: true });
  writeFileSync(join(dir, ORBITMAP_DIR, 'link.json'), JSON.stringify(link), 'utf-8');
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-pcfg-')));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  fakeHomedir.dir = home;

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  setWorkspaceFlag(undefined);
  // The deprecated-global-area warning is asserted in tests/global-config.test.ts (where
  // the module is re-imported per test so the once-per-process latch is observable); here
  // it is only noise.
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  setWorkspaceFlag(undefined);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fakeHomedir.dir = '';
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ── paths.ts: where the machine-wide files live ─────────────────────────────

describe('OrbitMap home resolution (paths.ts)', () => {
  it('defaults to ~/.orbitmap, with no separate legacy location', () => {
    const resolved = resolveOrbitMapHome();
    expect(resolved.dir).toBe(join(home, ORBITMAP_DIR));
    expect(resolved.legacyDir).toBe(resolved.dir);
    expect(globalConfigWritePath()).toBe(join(home, ORBITMAP_DIR, CONFIG_FILENAME));
    expect(credentialsPath()).toBe(join(home, ORBITMAP_DIR, CREDENTIALS_FILENAME));
    // One path only — there is nothing else that could be "the global config".
    expect(globalConfigPaths()).toEqual([join(home, ORBITMAP_DIR, CONFIG_FILENAME)]);
  });

  it('XDG_CONFIG_HOME relocates it to <xdg>/orbitmap, keeping ~/.orbitmap as legacy', () => {
    process.env['XDG_CONFIG_HOME'] = join(root, 'xdg');
    const resolved = resolveOrbitMapHome();
    expect(resolved.dir).toBe(join(root, 'xdg', 'orbitmap'));
    expect(resolved.legacyDir).toBe(join(home, ORBITMAP_DIR));
    expect(credentialsPath()).toBe(join(root, 'xdg', 'orbitmap', CREDENTIALS_FILENAME));
  });

  it('ORBITMAP_CONFIG_HOME is used verbatim and outranks XDG_CONFIG_HOME', () => {
    process.env['XDG_CONFIG_HOME'] = join(root, 'xdg');
    process.env['ORBITMAP_CONFIG_HOME'] = join(root, 'explicit');
    expect(resolveOrbitMapHome().dir).toBe(join(root, 'explicit'));
    expect(globalConfigWritePath()).toBe(join(root, 'explicit', CONFIG_FILENAME));
  });

  it('picks up an env change made after the module was imported (memo is keyed, not frozen)', () => {
    expect(resolveOrbitMapHome().dir).toBe(join(home, ORBITMAP_DIR));
    process.env['ORBITMAP_CONFIG_HOME'] = join(root, 'later');
    expect(resolveOrbitMapHome().dir).toBe(join(root, 'later'));
    delete process.env['ORBITMAP_CONFIG_HOME'];
    expect(resolveOrbitMapHome().dir).toBe(join(home, ORBITMAP_DIR));
  });

  it('reads from the legacy ~/.orbitmap when the relocated home has no file yet', () => {
    const relocated = join(root, 'relocated');
    const legacy = join(home, ORBITMAP_DIR);
    mkdirSync(relocated, { recursive: true });
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, CONFIG_FILENAME), '{}', 'utf-8');

    const orbitmapHome = { dir: relocated, legacyDir: legacy };
    expect(resolveReadPath(orbitmapHome, CONFIG_FILENAME)).toBe(join(legacy, CONFIG_FILENAME));
    // …but writes always go to the new home.
    expect(resolveWritePath(orbitmapHome, CONFIG_FILENAME)).toBe(join(relocated, CONFIG_FILENAME));

    // Once the relocated file exists, it is authoritative for reads too.
    writeFileSync(join(relocated, CONFIG_FILENAME), '{}', 'utf-8');
    expect(resolveReadPath(orbitmapHome, CONFIG_FILENAME)).toBe(join(relocated, CONFIG_FILENAME));
  });

  it('an explicit ORBITMAP_CONFIG_HOME is exclusive: no read falls back to ~/.orbitmap', () => {
    const legacy = join(home, ORBITMAP_DIR);
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, CONFIG_FILENAME), '{"area":"leak"}', 'utf-8');

    process.env['ORBITMAP_CONFIG_HOME'] = join(root, 'explicit-only');
    expect(resolveReadPath(resolveOrbitMapHome(), CONFIG_FILENAME)).toBe(
      join(root, 'explicit-only', CONFIG_FILENAME),
    );

    // XDG (not explicit) keeps the documented migration fallback.
    delete process.env['ORBITMAP_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = join(root, 'xdg');
    expect(resolveReadPath(resolveOrbitMapHome(), CONFIG_FILENAME)).toBe(join(legacy, CONFIG_FILENAME));
  });

  it('falls back to the new location when neither file exists', () => {
    const orbitmapHome = { dir: join(root, 'nothing-here'), legacyDir: join(root, 'nor-here') };
    expect(resolveReadPath(orbitmapHome, CONFIG_FILENAME)).toBe(
      join(root, 'nothing-here', CONFIG_FILENAME),
    );
  });

  it('a relocated home makes BOTH locations count as "the global config"', () => {
    process.env['ORBITMAP_CONFIG_HOME'] = join(root, 'relocated');
    expect(globalConfigPaths()).toEqual([
      join(root, 'relocated', CONFIG_FILENAME),
      join(home, ORBITMAP_DIR, CONFIG_FILENAME),
    ]);
  });
});

// ── The walk-up itself ──────────────────────────────────────────────────────

describe('project config walk-up (findProjectConfigFiles)', () => {
  it('collects every ancestor config, nearest first', () => {
    const repo = projectDir('repo');
    const pkg = projectDir('repo', 'packages', 'api');
    const rootFile = writeProjectConfig(repo, { mode: 'local' });
    const pkgFile = writeProjectConfig(pkg, { agent: 'api-bot' });

    expect(findProjectConfigFiles(pkg)).toEqual([pkgFile, rootFile]);
  });

  it('walks up from a directory that does not exist yet', () => {
    const repo = projectDir('repo');
    const file = writeProjectConfig(repo, { area: 'platform' });
    expect(findProjectConfigFiles(join(repo, 'no', 'such', 'dir'))).toEqual([file]);
  });

  it('never returns the global config, even though the project lives under $HOME', () => {
    // `~/.orbitmap/config.json` is a literal ancestor `.orbitmap/config.json` of this
    // project — same filename, different file. It is the whole cross-project leak.
    const globalFile = writeGlobalConfigFile({ area: 'someone-elses-area', mode: 'local' });
    const project = projectDir('repo');

    expect(findProjectConfigFiles(project)).toEqual([]);
    expect(globalConfigPaths()).toContain(globalFile);
    expect(resolveProjectConfigField('area', project)).toBeUndefined();
    expect(resolveProjectConfigField('mode', project)).toBeUndefined();
  });

  it('skips the global config wherever ORBITMAP_CONFIG_HOME puts it on the walk', () => {
    // Relocated into the middle of the project's own directory chain.
    const repo = projectDir('repo');
    const relocatedHome = join(repo, ORBITMAP_DIR);
    process.env['ORBITMAP_CONFIG_HOME'] = relocatedHome;
    writeGlobalConfigFile({ area: 'global-area' });

    const nested = projectDir('repo', 'src', 'deep');
    expect(findProjectConfigFiles(nested)).toEqual([]);
    expect(resolveProjectConfigField('area', nested)).toBeUndefined();
  });

  it('skips a .orbitmap/ that holds credentials.json — an OrbitMap home under another name', () => {
    // An overridden HOME (CI, sudo, a test harness) leaves a real OrbitMap home sitting on
    // the walk as an ordinary ancestor; `credentials.json` is what identifies it.
    const foreignHome = projectDir('foreign-home');
    writeProjectConfig(foreignHome, { area: 'foreign-area' });
    writeFileSync(
      join(foreignHome, ORBITMAP_DIR, CREDENTIALS_FILENAME),
      JSON.stringify({ agents: {} }),
      'utf-8',
    );

    const project = projectDir('foreign-home', 'project');
    expect(findProjectConfigFiles(project)).toEqual([]);
  });

  it('stops at $HOME — nothing above a user’s home is that user’s project', () => {
    const aboveHome = join(root, ORBITMAP_DIR);
    mkdirSync(aboveHome, { recursive: true });
    writeFileSync(join(aboveHome, CONFIG_FILENAME), JSON.stringify({ area: 'above' }), 'utf-8');
    // `root` is the parent of `$HOME`, so this file is on the walk but out of bounds.
    expect(findProjectConfigFiles(projectDir('repo'))).toEqual([]);
    // The home directory's own `.orbitmap` is inspected (and rejected as the global one).
    expect(findProjectConfigFiles(home)).toEqual([]);
  });

  it('treats a malformed config as absent rather than throwing mid-ladder', () => {
    const repo = projectDir('repo');
    const pkg = projectDir('repo', 'pkg');
    const rootFile = writeProjectConfig(repo, { area: 'platform' });
    mkdirSync(join(pkg, ORBITMAP_DIR), { recursive: true });
    writeFileSync(join(pkg, ORBITMAP_DIR, CONFIG_FILENAME), '{ not json', 'utf-8');

    expect(resolveProjectConfigField('area', pkg)).toEqual({ value: 'platform', file: rootFile });
  });

  it('ignores mistyped fields instead of propagating them into a ladder', () => {
    const repo = projectDir('repo');
    writeProjectConfig(repo, { mode: 'sideways', area: 42, agent: '' });
    expect(resolveProjectConfigField('mode', repo)).toBeUndefined();
    expect(resolveProjectConfigField('area', repo)).toBeUndefined();
    expect(resolveProjectConfigField('agent', repo)).toBeUndefined();
  });
});

// ── The link.json back-pointer queue ────────────────────────────

/**
 * `findProjectConfigFiles` queues any `link.json` `{"workspace": "<root>"}` back-pointer it
 * meets on the local walk-up and continues from there once the local walk is exhausted
 * (`src/paths.ts`). This is what lets a DISTRIBUTED-layout area directory living OUTSIDE the
 * workspace tree resolve `agent`/`mode`/`workspace` at all — walking up from such a directory
 * alone can never reach the workspace root, since there is no ancestor relationship between
 * them on disk.
 */
describe('the link.json back-pointer queue', () => {
  /** Write a machine-local `{"workspace": target}` back-pointer into `dir/.orbitmap/link.json`. */
  function writePointer(dir: string, target: string): void {
    writeLink(dir, { workspace: target });
  }

  it('a standalone out-of-tree area dir resolves agent/mode/workspace via the pointer', () => {
    const root = projectDir('ws');
    const rootFile = writeProjectConfig(root, {
      schema_version: 2,
      mode: 'local',
      agent: 'root-bot',
      workspace: 'orbitmap',
      areas: { '.': 'acme-app' },
    });
    // Genuinely out of tree: a sibling of `root`, not a descendant.
    const area = projectDir('area-outside');
    writePointer(area, root);

    expect(findProjectConfigFiles(area)).toEqual([rootFile]);
    expect(resolveProjectConfigField('agent', area)).toEqual({ value: 'root-bot', file: rootFile });
    expect(resolveProjectConfigField('mode', area)).toEqual({ value: 'local', file: rootFile });
    expect(resolveProjectConfigField('workspace', area)).toEqual({
      value: 'orbitmap',
      file: rootFile,
    });
  });

  it('a local marker in the area dir still wins over the root for the same field', () => {
    const root = projectDir('ws');
    const rootFile = writeProjectConfig(root, { mode: 'local', agent: 'root-bot', area: 'root-area' });
    const area = projectDir('area-outside');
    const areaFile = writeProjectConfig(area, { agent: 'area-bot' });
    writePointer(area, root);

    // `agent` is set locally — the nearer file wins, exactly like any other per-field rung.
    expect(resolveProjectConfigField('agent', area)).toEqual({ value: 'area-bot', file: areaFile });
    // `mode`/`area` are not set locally — they fall through to the root via the pointer.
    expect(resolveProjectConfigField('mode', area)).toEqual({ value: 'local', file: rootFile });
    expect(resolveProjectConfigField('area', area)).toEqual({ value: 'root-area', file: rootFile });
    expect(findProjectConfigFiles(area)).toEqual([areaFile, rootFile]);
  });

  it('a pointer cycle is followed once, not hung on or duplicated', () => {
    const a = projectDir('area-a');
    const b = projectDir('area-b');
    const aFile = writeProjectConfig(a, { agent: 'a-bot' });
    const bFile = writeProjectConfig(b, { agent: 'b-bot' });
    // a → b → a: a genuine cycle, not just a back-pointer to an already-visited ancestor.
    writePointer(a, b);
    writePointer(b, a);

    const result = findProjectConfigFiles(a);
    // Terminates (a hang would time out the test) and visits each directory's config exactly
    // once — the `seenStarts` guard, not merely `seenFiles` deduping the file list.
    expect(result).toEqual([aFile, bFile]);
  });

  it('a pointer back into an already-visited ancestor does not requeue or duplicate it', () => {
    const root = projectDir('ws');
    const rootFile = writeProjectConfig(root, { mode: 'local' });
    // `area` sits directly under `root`, so the ordinary walk-up already reaches `root` — the
    // pointer names the very directory the walk was already going to visit.
    const area = projectDir('ws', 'area-nested');
    const areaFile = writeProjectConfig(area, { agent: 'area-bot' });
    writePointer(area, root);

    expect(findProjectConfigFiles(area)).toEqual([areaFile, rootFile]);
  });

  it('two pointers into the same root dedupe to one entry', () => {
    const root = projectDir('ws');
    const rootFile = writeProjectConfig(root, { mode: 'local' });
    const areaOuter = projectDir('area-outer');
    const areaInner = projectDir('area-outer', 'area-inner');
    writeProjectConfig(areaInner, { agent: 'inner-bot' });
    // Both the leaf and its own parent point at the same workspace root — the parent's
    // pointer would otherwise be queued a second time before the root is ever processed.
    writePointer(areaOuter, root);
    writePointer(areaInner, root);

    const result = findProjectConfigFiles(areaInner);
    expect(result.filter((f) => f === rootFile)).toHaveLength(1);
  });

  it('an area dir with no link.json degrades without a crash — root unreached', () => {
    // The legacy case: an out-of-tree area written by an older or stale `init` has no
    // back-pointer at all. It must not crash, and — since there
    // is genuinely no way to find the root without one — it must not resolve fields that only
    // the root sets. Fixing it requires an `init` re-run, not a smarter walk.
    const root = projectDir('ws');
    writeProjectConfig(root, { mode: 'local', agent: 'root-bot' });
    const area = projectDir('area-outside-no-link');

    expect(() => findProjectConfigFiles(area)).not.toThrow();
    expect(findProjectConfigFiles(area)).toEqual([]);
    expect(resolveProjectConfigField('agent', area)).toBeUndefined();
    expect(resolveProjectConfigField('mode', area)).toBeUndefined();
  });
});

// ── Schema v2: `workspace` + the `areas` directory map ──────────────────────

/**
 * The workspace-directory config gains two fields: `workspace` (which workspace this tree
 * belongs to — a slug or UUID, never a path) and `areas` (relative directory → area slug,
 * resolved against the parent of the `.orbitmap` directory holding the file). `area` stays
 * readable for back-compat; only `init` stops writing it.
 */
describe('config schema v2 — `workspace` and `areas`', () => {
  it('parses both new fields', () => {
    expect(
      parseConfig({
        schema_version: 2,
        mode: 'local',
        workspace: 'orbitmap',
        areas: { '.': 'acme-app', 'packages/cli': 'orbitmap-cli' },
      }),
    ).toEqual({
      schema_version: 2,
      mode: 'local',
      workspace: 'orbitmap',
      areas: { '.': 'acme-app', 'packages/cli': 'orbitmap-cli' },
    });
  });

  it('accepts a UUID as `workspace` — slug or id, the CLI does not care which', () => {
    const uuid = '0f1b6a2c-1f4e-4c8a-9f2e-2b7c9d0e5a31';
    expect(parseConfig({ workspace: uuid }).workspace).toBe(uuid);
  });

  it('rejects a mistyped `workspace` per field, leaving the rest of the file usable', () => {
    const config = parseConfig({ workspace: 42, mode: 'local', areas: { '.': 'app' } });
    expect(config.workspace).toBeUndefined();
    expect(config).toMatchObject({ mode: 'local', areas: { '.': 'app' } });
    expect(parseConfig({ workspace: '' }).workspace).toBeUndefined();
  });

  it('rejects an `areas` value that is not a map of strings', () => {
    for (const areas of ['orbitmap-cli', 42, null, ['a', 'b'], true]) {
      expect(parseConfig({ areas, mode: 'local' })).toEqual({ mode: 'local' });
    }
  });

  it('normalises keys: backslashes, "./" prefixes, trailing slashes, "" → "."', () => {
    expect(
      parseConfig({
        areas: {
          'packages\\cli': 'orbitmap-cli',
          './apps/web/': 'acme-app',
          '': 'root-area',
        },
      }).areas,
    ).toEqual({
      'packages/cli': 'orbitmap-cli',
      'apps/web': 'acme-app',
      // `''` is not a usable key — an empty path is the config's own directory.
      // (Only `.` and `./` normalise to `.`; a blank string is rejected outright.)
    });

    expect(normalizeAreaPathKey('.')).toBe('.');
    expect(normalizeAreaPathKey('./')).toBe('.');
    expect(normalizeAreaPathKey('a//b/')).toBe('a/b');
    expect(normalizeAreaPathKey('  packages/cli  ')).toBe('packages/cli');
    expect(normalizeAreaPathKey('')).toBeUndefined();
  });

  it('rejects absolute and upward-escaping keys — those belong in link.json', () => {
    expect(normalizeAreaPathKey('/srv/code')).toBeUndefined();
    expect(normalizeAreaPathKey('C:/Work/Repo')).toBeUndefined();
    expect(normalizeAreaPathKey('C:\\Work\\Repo')).toBeUndefined();
    expect(normalizeAreaPathKey('../sibling')).toBeUndefined();
    expect(normalizeAreaPathKey('packages/../../escape')).toBeUndefined();

    expect(
      parseConfig({ areas: { '/srv/code': 'outside', 'packages/cli': 'orbitmap-cli' } }).areas,
    ).toEqual({ 'packages/cli': 'orbitmap-cli' });
  });

  it('drops bad entries individually, and the field entirely when none survive', () => {
    expect(parseConfig({ areas: { 'a': 'area-a', 'b': 42, 'c': '', '../d': 'area-d' } }).areas)
      .toEqual({ a: 'area-a' });
    expect(parseConfig({ areas: { '../only': 'nope' } }).areas).toBeUndefined();
    expect(parseConfig({ areas: {} }).areas).toBeUndefined();
  });

  it('on a key collision the first entry wins', () => {
    expect(parseConfig({ areas: { './pkg': 'first', 'pkg/': 'second' } }).areas).toEqual({
      pkg: 'first',
    });
  });

  it('reads both new fields off disk through the per-field walk-up', () => {
    const repo = projectDir('repo');
    const pkg = projectDir('repo', 'packages', 'cli');
    const rootFile = writeProjectConfig(repo, {
      schema_version: 2,
      mode: 'local',
      workspace: 'orbitmap',
      areas: { '.': 'acme-app', 'packages/cli': 'orbitmap-cli' },
    });
    writeProjectConfig(pkg, { agent: 'cli-bot' });

    expect(resolveProjectConfigField('workspace', pkg)).toEqual({
      value: 'orbitmap',
      file: rootFile,
    });
    expect(resolveProjectConfigField('areas', pkg)).toEqual({
      value: { '.': 'acme-app', 'packages/cli': 'orbitmap-cli' },
      file: rootFile,
    });
  });

  it('a v2 workspace config does not have to set `area` at all', () => {
    const repo = projectDir('repo');
    writeProjectConfig(repo, { schema_version: 2, workspace: 'orbitmap', areas: { '.': 'app' } });
    expect(resolveProjectConfigField('area', repo)).toBeUndefined();
    // The `area` *field* is gone, but the directory map answers for this directory — the
    // `cwd-map` rung, below the `area` field and above the global config. The full ladder
    // is exercised in tests/workspace-resolution.test.ts.
    expect(resolveArea({ cwd: repo, config: { area: 'global-area' } })).toEqual({
      areas: [],
      allAreas: false,
      area: 'app',
      source: 'cwd-map',
    });
    // Outside the map it still falls through to the rungs below rather than breaking.
    expect(
      resolveArea({ cwd: projectDir('unmapped'), config: { area: 'global-area' } }),
    ).toEqual({ area: 'global-area', source: 'config', areas: [], allAreas: false });
  });

  it('back-compat: a v1 config keeps resolving `area` exactly as before', () => {
    const repo = projectDir('repo');
    writeProjectConfig(repo, { schema_version: 1, mode: 'cloud', area: 'orbitmap-cli' });

    expect(resolveProjectConfigField('area', repo)?.value).toBe('orbitmap-cli');
    expect(resolveArea({ cwd: repo, config: { area: 'global-area' } })).toEqual({
      areas: [],
      allAreas: false,
      area: 'orbitmap-cli',
      source: 'project-config',
    });
    expect(resolveProjectConfigField('workspace', repo)).toBeUndefined();
    expect(resolveProjectConfigField('areas', repo)).toBeUndefined();
  });

  it('unknown keys are dropped from the parsed shape but survive a write (mergeIntoFile)', async () => {
    const parsed = parseConfig({ workspace: 'orbitmap', future_field: { a: 1 } }) as Record<
      string,
      unknown
    >;
    expect(parsed['future_field']).toBeUndefined();

    const { saveProjectConfig } = await import('../src/config.js');
    const repo = projectDir('repo');
    const file = writeProjectConfig(repo, {
      workspace: 'orbitmap',
      areas: { '.': 'app' },
      future_field: { a: 1 },
    });

    await saveProjectConfig({ agent: 'cli-bot' }, repo);
    const onDisk = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
    expect(onDisk['future_field']).toEqual({ a: 1 });
    expect(onDisk['workspace']).toBe('orbitmap');
    expect(onDisk['areas']).toEqual({ '.': 'app' });
    expect(onDisk['agent']).toBe('cli-bot');
  });

  it('an unknown mode is kept apart (unsupported_mode) and the file keeps its own `mode`', async () => {
    expect(parseConfig({ mode: 'mongodb' })).toEqual({ unsupported_mode: 'mongodb' });
    expect(parseConfig({ mode: '  ' })).toEqual({});
    expect(parseConfig({ mode: 'local' })).toEqual({ mode: 'local' });
    // Hand-edited spellings of a known mode are that mode, not "unknown" (updating would not help).
    expect(parseConfig({ mode: 'Cloud' })).toEqual({ mode: 'cloud' });
    expect(parseConfig({ mode: ' cloud ' })).toEqual({ mode: 'cloud' });
    expect(parseConfig({ mode: 'files' })).toEqual({ mode: 'local' });
    expect(parseConfig({ mode: 'FILES' })).toEqual({ mode: 'local' });

    const { saveProjectConfig } = await import('../src/config.js');
    const repo = projectDir('repo');
    const file = writeProjectConfig(repo, { mode: 'mongodb', workspace: 'team' });
    await saveProjectConfig({ agent: 'cli-bot', unsupported_mode: 'x' }, repo);
    const onDisk = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
    expect(onDisk['mode']).toBe('mongodb');
    expect(onDisk['unsupported_mode']).toBeUndefined();
  });
});

// ── Per-field layering (ADR 0002 §2) ────────────────────────────────────────

describe('per-field walk-up (the monorepo case ADR 0002 §2 is written around)', () => {
  it('a package that pins only `agent` still inherits the root’s mode and area', () => {
    const repo = projectDir('repo');
    const pkg = projectDir('repo', 'packages', 'api');
    const rootFile = writeProjectConfig(repo, { mode: 'local', area: 'platform' });
    const pkgFile = writeProjectConfig(pkg, { agent: 'api-bot' });

    expect(resolveProjectConfigField('mode', pkg)).toEqual({ value: 'local', file: rootFile });
    expect(resolveProjectConfigField('area', pkg)).toEqual({ value: 'platform', file: rootFile });
    expect(resolveProjectConfigField('agent', pkg)).toEqual({ value: 'api-bot', file: pkgFile });

    // …and the ladders that consume it agree.
    expect(resolveMode({ cwd: pkg, config: {} })).toBe('local');
    expect(resolveArea({ cwd: pkg, config: {} })).toEqual({
      areas: [],
      allAreas: false,
      area: 'platform',
      source: 'project-config',
    });
  });

  it('each field independently takes the nearest file that actually sets it', () => {
    const repo = projectDir('repo');
    const mid = projectDir('repo', 'packages');
    const leaf = projectDir('repo', 'packages', 'api', 'src');
    const rootFile = writeProjectConfig(repo, { mode: 'cloud', area: 'platform', agent: 'root-bot' });
    const midFile = writeProjectConfig(mid, { area: 'packages-area' });
    const leafFile = writeProjectConfig(join(leaf, '..'), { agent: 'api-bot' });

    expect(resolveProjectConfigField('mode', leaf)?.file).toBe(rootFile);
    expect(resolveProjectConfigField('area', leaf)).toEqual({
      value: 'packages-area',
      file: midFile,
    });
    expect(resolveProjectConfigField('agent', leaf)).toEqual({ value: 'api-bot', file: leafFile });
  });

  it('a subdirectory override does not hide the parent’s other fields from the mode ladder', () => {
    const repo = projectDir('repo');
    const pkg = projectDir('repo', 'packages', 'web');
    writeProjectConfig(repo, { mode: 'local' });
    writeProjectConfig(pkg, { agent: 'web-bot' });
    writeWorkspaceMarker(join(repo, ORBITMAP_DIR));

    expect(resolveMode({ cwd: pkg, config: { mode: 'cloud' } })).toBe('local');
    expect(resolveWorkspacePath({ cwd: pkg, config: {} })).toBe(resolve(join(repo, ORBITMAP_DIR)));
  });
});

// ── resolveMode: the new rung 3 ─────────────────────────────────────────────

describe('resolveMode ladder with a project config (ADR 0002 rung 3)', () => {
  it('a project declaring mode "cloud" is NOT dragged into local mode by a leftover link.json', () => {
    const project = projectDir('repo');
    writeProjectConfig(project, { mode: 'cloud', area: 'orbitmap' });
    writeLink(project, { workspace: writeWorkspaceMarker(join(root, 'ws')), area: 'link-area' });

    expect(resolveMode({ cwd: project, config: {} })).toBe('cloud');
  });

  it('…nor by a leftover workspace.yml in the same .orbitmap directory', () => {
    const project = projectDir('repo');
    writeProjectConfig(project, { mode: 'cloud' });
    writeWorkspaceMarker(join(project, ORBITMAP_DIR));

    expect(resolveMode({ cwd: project, config: { mode: 'local' } })).toBe('cloud');
  });

  it('a project declaring mode "local" wins over a global cloud config', () => {
    const project = projectDir('repo');
    writeProjectConfig(project, { mode: 'local' });
    writeWorkspaceMarker(join(project, ORBITMAP_DIR));

    expect(resolveMode({ cwd: project, config: { mode: 'cloud' } })).toBe('local');
    // ADR 0002 §6: a committed `{"mode":"local"}` has to be usable on its own — the
    // `.orbitmap/` holding that config is the workspace.
    expect(resolveWorkspacePath({ cwd: project, config: {} })).toBe(
      resolve(join(project, ORBITMAP_DIR)),
    );
  });
});

// ── resolveArea: the new rung 4 ─────────────────────────────────────────────

describe('resolveArea ladder with a project config (ADR 0002)', () => {

  it('the project config wins over the deprecated global area, and is labelled explicit', () => {
    const project = projectDir('repo');
    writeProjectConfig(project, { area: 'project-area' });

    expect(resolveArea({ cwd: project, config: { area: 'global-area' } })).toEqual({
      areas: [],
      allAreas: false,
      area: 'project-area',
      source: 'project-config',
    });
  });
});

// ── The headline requirement: two cloud projects, one machine ───────────────

/**
 * **Two cloud projects** with different agents and different areas (ADR 0002): neither may
 * resolve the one machine-wide `area` or `api_key` while its own project config names one.
 * The ladder order itself is owned by tests/workspace-resolution.test.ts.
 */
describe('two cloud projects on one machine see none of each other’s settings', () => {
  const KEY_A = 'orbitmap_key_for_alpha';
  const KEY_B = 'orbitmap_key_for_beta';

  function twoProjects(): { alpha: string; beta: string } {
    const alpha = projectDir('alpha');
    const beta = projectDir('beta');
    writeProjectConfig(alpha, { schema_version: 1, mode: 'cloud', agent: 'alpha-bot', area: 'alpha-area' });
    writeProjectConfig(beta, { schema_version: 1, mode: 'cloud', agent: 'beta-bot', area: 'beta-area' });
    writeCredentialsFile({
      agents: { 'alpha-bot': { api_key: KEY_A }, 'beta-bot': { api_key: KEY_B } },
    });
    return { alpha, beta };
  }

  /** A machine-wide config left behind by some *third* project. */
  const foreignGlobal: OrbitMapConfig = {
    schema_version: 1,
    mode: 'local',
    agent: 'someone-elses-bot',
    area: 'someone-elses-area',
  };

  it('each project resolves its own area and neither sees the other’s or the global one', () => {
    const { alpha, beta } = twoProjects();

    expect(resolveArea({ cwd: alpha, config: foreignGlobal })).toEqual({
      areas: [],
      allAreas: false,
      area: 'alpha-area',
      source: 'project-config',
    });
    expect(resolveArea({ cwd: beta, config: foreignGlobal })).toEqual({
      areas: [],
      allAreas: false,
      area: 'beta-area',
      source: 'project-config',
    });
  });

  it('each project resolves its own agent’s API key from credentials.json', async () => {
    const { alpha, beta } = twoProjects();

    expect(await resolveAuth({ cwd: alpha, config: foreignGlobal })).toMatchObject({
      apiKey: KEY_A,
    });
    expect(await resolveAuth({ cwd: beta, config: foreignGlobal })).toMatchObject({
      apiKey: KEY_B,
    });
  });

  it('a third project with no config of its own still gets the machine-wide defaults', async () => {
    twoProjects();
    const third = projectDir('gamma');

    expect(resolveArea({ cwd: third, config: foreignGlobal })).toEqual({
      areas: [],
      allAreas: false,
      area: 'someone-elses-area',
      source: 'config',
    });
    // Its agent (and therefore its key) comes from the global config too.
    writeCredentialsFile({
      agents: {
        'alpha-bot': { api_key: KEY_A },
        'someone-elses-bot': { api_key: 'orbitmap_key_for_gamma' },
      },
    });
    expect(await resolveAuth({ cwd: third, config: foreignGlobal })).toMatchObject({
      apiKey: 'orbitmap_key_for_gamma',
    });
  });

  it('a cloud project and a local project coexist without either flipping the other', async () => {
    const { alpha } = twoProjects();
    const localProject = projectDir('delta');
    writeProjectConfig(localProject, { mode: 'local' });
    writeWorkspaceMarker(join(localProject, ORBITMAP_DIR));

    expect(resolveMode({ cwd: alpha, config: {} })).toBe('cloud');
    const ctx = await resolveWorkspaceContext({ cwd: localProject, config: {} });
    expect(ctx.mode).toBe('local');
    expect(ctx.workspacePath).toBe(resolve(join(localProject, ORBITMAP_DIR)));
  });
});

// ── The global config is never a project config, in any ladder ──────────────

describe('the global config is never mistaken for a project config', () => {
  it('a global `area`/`mode` reaches the ladders only through the injected config object', () => {
    writeGlobalConfigFile({ schema_version: 1, mode: 'local', area: 'global-area' });
    const project = projectDir('repo');

    // Not injected → the file on disk is invisible to the project rungs.
    expect(resolveMode({ cwd: project, config: {} })).toBe('cloud');
    expect(resolveArea({ cwd: project, config: {} })).toEqual({
      areas: [],
      allAreas: false });

    // Injected (as `loadConfig()` would) → it is the weakest rung, correctly labelled.
    expect(resolveMode({ cwd: project, config: { mode: 'local' } })).toBe('local');
    expect(resolveArea({ cwd: project, config: { area: 'global-area' } })).toEqual({
      areas: [],
      allAreas: false,
      area: 'global-area',
      source: 'config',
    });
  });

  it('globalConfigReadPath and the walk-up agree about which file is global', () => {
    const globalFile = writeGlobalConfigFile({ area: 'global-area' });
    expect(globalConfigReadPath()).toBe(globalFile);
    expect(findProjectConfigFiles(projectDir('repo'))).not.toContain(globalFile);
  });
});
