import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type OrbitMapConfig } from '../src/config.js';
import { OrbitMapAPIError } from '../src/errors.js';
import { findProjectOrbitMapDir } from '../src/paths.js';
import {
  findLinkFile,
  isWithin,
  parseWorkspaceLink,
  requireArea,
  resolveArea,
  resolveAreaDirectoryMap,
  resolveMode,
  resolveAreaSlug,
  resolveWorkspaceContext,
  resolveWorkspaceId,
  resolveWorkspacePath,
  setWorkspaceFlag,
  setWorkspaceIdFlag,
} from '../src/workspace-resolve.js';

/**
 * Scrubbed for every test. `ORBITMAP_CONFIG_HOME`/`XDG_CONFIG_HOME` are in the list because
 * the ladders below consult `paths.ts` to know which file is *the global one* (ADR 0002 §3):
 * a developer with either set would otherwise exercise a different skip set than CI. The
 * project-scoped rungs themselves are covered in `tests/project-config.test.ts`.
 */
const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_WORKSPACE_ID',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
] as const;

let root: string;
let savedEnv: Record<string, string | undefined>;

/** cwd of a fake project: <root>/project */
function project(): string {
  return join(root, 'project');
}

function writeLink(dir: string, link: Record<string, unknown>): void {
  mkdirSync(join(dir, '.orbitmap'), { recursive: true });
  writeFileSync(join(dir, '.orbitmap', 'link.json'), JSON.stringify(link), 'utf-8');
}

/** A project/workspace `.orbitmap/config.json` — the committable half of the pair. */
function writeProjectConfig(dir: string, config: Record<string, unknown>): string {
  mkdirSync(join(dir, '.orbitmap'), { recursive: true });
  const file = join(dir, '.orbitmap', 'config.json');
  writeFileSync(file, JSON.stringify(config), 'utf-8');
  return file;
}

/** `mkdir -p` returning the absolute path, for building cwds inside a mapped area. */
function dir(...parts: string[]): string {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

function writeWorkspaceMarker(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workspace.yml'), 'schema_version: 1\n', 'utf-8');
  return dir;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-ws-')));
  mkdirSync(project(), { recursive: true });
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // Every global-config path the walk-up must skip now lives inside this tmp root, so no
  // test here can read (or be influenced by) the developer's real `~/.orbitmap`.
  process.env['ORBITMAP_CONFIG_HOME'] = join(root, 'orbitmap-home');
  // An empty file so the legacy `~/.orbitmap` read fallback never fires — the deprecation
  // warning below names the file it read, and that must not be the developer's own.
  mkdirSync(join(root, 'orbitmap-home'), { recursive: true });
  writeFileSync(join(root, 'orbitmap-home', 'config.json'), '{}', 'utf-8');
  setWorkspaceFlag(undefined);
  setWorkspaceIdFlag(undefined);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  setWorkspaceFlag(undefined);
  setWorkspaceIdFlag(undefined);
  rmSync(root, { recursive: true, force: true });
});

describe('mode resolution ladder', () => {
  it('rung 1: --workspace forces local even with no marker anywhere', () => {
    expect(
      resolveMode({ workspace: join(root, 'anywhere'), cwd: project(), config: {} }),
    ).toBe('local');
  });

  it('rung 1: --workspace beats ORBITMAP_MODE=cloud, a cloud project config and a cloud global config', () => {
    writeProjectConfig(project(), { mode: 'cloud' });
    process.env['ORBITMAP_MODE'] = 'cloud';
    expect(
      resolveMode({
        workspace: join(root, 'anywhere'),
        cwd: project(),
        config: { mode: 'cloud' },
      }),
    ).toBe('local');
  });

  it('rung 1: the globally captured flag (setWorkspaceFlag) also forces local', () => {
    setWorkspaceFlag(join(root, 'anywhere'));
    expect(resolveMode({ cwd: project(), config: {} })).toBe('local');
  });

  it('rung 2: ORBITMAP_MODE=cloud overrides a present .orbitmap/workspace.yml', () => {
    writeWorkspaceMarker(join(project(), '.orbitmap'));
    process.env['ORBITMAP_MODE'] = 'cloud';
    expect(resolveMode({ cwd: project(), config: { mode: 'local' } })).toBe('cloud');
  });

  it('rung 2: ORBITMAP_MODE=local overrides a cloud project config and a cloud global config', () => {
    writeProjectConfig(project(), { mode: 'cloud' });
    process.env['ORBITMAP_MODE'] = 'local';
    expect(resolveMode({ cwd: project(), config: { mode: 'cloud' } })).toBe('local');
  });

  it('rung 2: an unknown ORBITMAP_MODE value is refused, never read as cloud', () => {
    process.env['ORBITMAP_MODE'] = 'nonsense';
    expect(() => resolveMode({ cwd: project(), config: {} })).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_MODE' }),
    );
  });

  it('rung 3: .orbitmap/workspace.yml in cwd makes the project local', () => {
    writeWorkspaceMarker(join(project(), '.orbitmap'));
    expect(resolveMode({ cwd: project(), config: {} })).toBe('local');
  });

  it('rung 3: .orbitmap/link.json makes the project local', () => {
    writeLink(project(), { workspace: writeWorkspaceMarker(join(root, 'ws')) });
    expect(resolveMode({ cwd: project(), config: {} })).toBe('local');
  });

  it('rung 3: auto-detect walks up from a deeply nested subdirectory', () => {
    writeWorkspaceMarker(join(project(), '.orbitmap'));
    const nested = join(project(), 'src', 'a', 'b', 'c', 'd');
    mkdirSync(nested, { recursive: true });
    expect(resolveMode({ cwd: nested, config: {} })).toBe('local');

    const linked = join(root, 'linked-project');
    mkdirSync(linked, { recursive: true });
    writeLink(linked, { workspace: join(root, 'ws') });
    const nestedLinked = join(linked, 'packages', 'app', 'src');
    mkdirSync(nestedLinked, { recursive: true });
    expect(resolveMode({ cwd: nestedLinked, config: {} })).toBe('local');
  });

  it('rung 3: a .orbitmap dir with neither marker does not make it local', () => {
    mkdirSync(join(project(), '.orbitmap', 'docs'), { recursive: true });
    expect(resolveMode({ cwd: project(), config: {} })).toBe('cloud');
  });

  it('rung 4: falls back to the global config mode when no project config sets one', () => {
    writeProjectConfig(project(), { area: 'some-area' }); // no `mode` key at all
    expect(resolveMode({ cwd: project(), config: { mode: 'local' } })).toBe('local');
    expect(resolveMode({ cwd: project(), config: { mode: 'cloud' } })).toBe('cloud');
  });

  it('rung 4: defaults to cloud when the config has no mode (backward compatible)', () => {
    expect(resolveMode({ cwd: project(), config: {} })).toBe('cloud');
    expect(
      resolveMode({ cwd: project(), config: { api_key: 'k', area: 'a' } as OrbitMapConfig }),
    ).toBe('cloud');
  });
});

describe('workspace directory resolution ladder', () => {
  it('rung 1: --workspace flag wins over everything', () => {
    const flagDir = join(root, 'from-flag');
    const envDir = writeWorkspaceMarker(join(root, 'from-env'));
    process.env['ORBITMAP_WORKSPACE'] = envDir;
    writeLink(project(), { workspace: join(root, 'from-link') });
    writeWorkspaceMarker(join(project(), '.orbitmap'));

    const resolved = resolveWorkspacePath({
      workspace: flagDir,
      cwd: project(),
      config: { workspace_path: join(root, 'from-config') },
    });
    expect(resolved).toBe(resolve(flagDir));
  });

  it('rung 1: the flag captured globally (setWorkspaceFlag) is honoured', () => {
    const flagDir = join(root, 'global-flag');
    setWorkspaceFlag(flagDir);
    expect(resolveWorkspacePath({ cwd: project(), config: {} })).toBe(resolve(flagDir));
  });

  it('rung 2: ORBITMAP_WORKSPACE wins over link.json, cwd marker and config', () => {
    const envDir = join(root, 'from-env');
    process.env['ORBITMAP_WORKSPACE'] = envDir;
    writeLink(project(), { workspace: join(root, 'from-link') });
    writeWorkspaceMarker(join(project(), '.orbitmap'));

    expect(
      resolveWorkspacePath({
        cwd: project(),
        config: { workspace_path: join(root, 'from-config') },
      }),
    ).toBe(resolve(envDir));
  });

  it('rung 3: link.json wins over the cwd marker and config', () => {
    const linkTarget = writeWorkspaceMarker(join(root, 'external-workspace'));
    writeLink(project(), { workspace: linkTarget });
    writeWorkspaceMarker(join(project(), '.orbitmap'));

    expect(
      resolveWorkspacePath({
        cwd: project(),
        config: { workspace_path: join(root, 'from-config') },
      }),
    ).toBe(resolve(linkTarget));
  });

  it('rung 3: link.json is discovered by walking up from a nested subdirectory', () => {
    const linkTarget = writeWorkspaceMarker(join(root, 'external-workspace'));
    writeLink(project(), { workspace: linkTarget });
    const nested = join(project(), 'src', 'deep', 'nested');
    mkdirSync(nested, { recursive: true });

    expect(resolveWorkspacePath({ cwd: nested, config: {} })).toBe(resolve(linkTarget));
  });

  it('rung 3: the nearest link.json wins over an ancestor one', () => {
    const outer = writeWorkspaceMarker(join(root, 'outer-ws'));
    const inner = writeWorkspaceMarker(join(root, 'inner-ws'));
    writeLink(root, { workspace: outer });
    const sub = join(project(), 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    writeLink(sub, { workspace: inner });

    expect(resolveWorkspacePath({ cwd: sub, config: {} })).toBe(resolve(inner));
  });

  it('rung 3: a relative workspace path is resolved against the link file', () => {
    const linkTarget = writeWorkspaceMarker(join(root, 'sibling-ws'));
    // link file lives in <project>/.orbitmap/link.json → ../../sibling-ws
    writeLink(project(), { workspace: '../../sibling-ws' });
    const nested = join(project(), 'a', 'b');
    mkdirSync(nested, { recursive: true });

    expect(resolveWorkspacePath({ cwd: nested, config: {} })).toBe(resolve(linkTarget));
  });

  it('rung 3: a link.json without a workspace field falls through', () => {
    writeLink(project(), { area: 'only-area' });
    const configured = join(root, 'from-config');

    expect(
      resolveWorkspacePath({ cwd: project(), config: { workspace_path: configured } }),
    ).toBe(resolve(configured));
  });

  it('rung 4: ./.orbitmap/workspace.yml in cwd wins over the global config', () => {
    const local = writeWorkspaceMarker(join(project(), '.orbitmap'));

    expect(
      resolveWorkspacePath({
        cwd: project(),
        config: { workspace_path: join(root, 'from-config') },
      }),
    ).toBe(resolve(local));
  });

  it('rung 4: the cwd marker is found by walking up, like the mode auto-detect', () => {
    const local = writeWorkspaceMarker(join(project(), '.orbitmap'));
    const nested = join(project(), 'src', 'deep', 'nested');
    mkdirSync(nested, { recursive: true });

    expect(resolveMode({ cwd: nested, config: {} })).toBe('local');
    expect(resolveWorkspacePath({ cwd: nested, config: {} })).toBe(resolve(local));
  });

  it('rung 4: a .orbitmap dir without workspace.yml does not count', () => {
    mkdirSync(join(project(), '.orbitmap'), { recursive: true });
    const configured = join(root, 'from-config');

    expect(
      resolveWorkspacePath({ cwd: project(), config: { workspace_path: configured } }),
    ).toBe(resolve(configured));
  });

  it('rung 5: global config workspace_path', () => {
    const configured = join(root, 'configured-ws');
    expect(
      resolveWorkspacePath({ cwd: project(), config: { workspace_path: configured } }),
    ).toBe(resolve(configured));
  });

  it('rung 6: nothing found → WORKSPACE_NOT_FOUND telling the user to run init', () => {
    let thrown: unknown;
    try {
      resolveWorkspacePath({ cwd: project(), config: {} });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(OrbitMapAPIError);
    const error = thrown as OrbitMapAPIError;
    expect(error.code).toBe('WORKSPACE_NOT_FOUND');
    expect(error.message).toContain('orbitmap init');
  });
});

describe('link file discovery', () => {
  it('returns undefined when no link file exists up to the root', () => {
    expect(findLinkFile(project())).toBeUndefined();
  });

  it('returns the parsed link and its file path', () => {
    writeLink(project(), { workspace: 'D:/orbits/x', area: 'my-app' });
    const found = findLinkFile(join(project(), 'nested-missing') );
    // nested dir does not exist — walk-up still starts from the given path
    expect(found?.file).toBe(join(project(), '.orbitmap', 'link.json'));
    expect(found?.link.area).toBe('my-app');
  });

  it('ignores a malformed link.json', () => {
    mkdirSync(join(project(), '.orbitmap'), { recursive: true });
    writeFileSync(join(project(), '.orbitmap', 'link.json'), '{ not json', 'utf-8');
    expect(findLinkFile(project())).toBeUndefined();
  });

  it('ignores a link.json whose top level is not an object', () => {
    mkdirSync(join(project(), '.orbitmap'), { recursive: true });
    writeFileSync(join(project(), '.orbitmap', 'link.json'), '["a"]', 'utf-8');
    expect(findLinkFile(project())).toBeUndefined();
  });
});

/**
 * `link.json` is the machine-specific, gitignored half of the pair: it holds paths, which are
 * true only on this disk. Schema v2 adds the **workspace-level** variant — an `areas` map of
 * area slug → the directory holding that area's code, for areas that sit *outside* the
 * workspace tree and therefore cannot be expressed as a relative key in the committable
 * `config.json` `areas` map (see tests/project-config.test.ts).
 */
describe('link.json schema v2 — the workspace-level `areas` map', () => {
  it('parses a slug → absolute path map alongside the existing fields', () => {
    const outside = join(root, 'elsewhere', 'orbitmap-cli');
    writeLink(project(), {
      workspace: join(root, 'ws'),
      area: 'acme-app',
      areas: { 'orbitmap-cli': outside, 'acme-mcp': join(root, 'elsewhere', 'mcp') },
    });

    const found = findLinkFile(project());
    expect(found?.link.areas).toEqual({
      'orbitmap-cli': outside,
      'acme-mcp': join(root, 'elsewhere', 'mcp'),
    });
    expect(found?.link.workspace).toBe(join(root, 'ws'));
    expect(found?.link.area).toBe('acme-app');
  });

  it('an `areas`-only link.json is valid — the workspace-level variant', () => {
    writeLink(project(), { areas: { 'orbitmap-cli': join(root, 'elsewhere') } });
    const found = findLinkFile(project());
    expect(found?.link).toEqual({ areas: { 'orbitmap-cli': join(root, 'elsewhere') } });
  });

  it('parseWorkspaceLink drops bad entries per field, not per file', () => {
    expect(
      parseWorkspaceLink({
        workspace: 42,
        area: 'acme-app',
        areas: { good: '/srv/good', bad: 7, empty: '', '  ': '/srv/blank-slug' },
      }),
    ).toEqual({ area: 'acme-app', areas: { good: '/srv/good' } });
  });

  it('drops `areas` entirely when it is not a map of non-empty strings', () => {
    for (const areas of ['x', 42, null, ['a'], { a: null }]) {
      expect(parseWorkspaceLink({ workspace: '/ws', areas })).toEqual({ workspace: '/ws' });
    }
  });

  it('back-compat: a v1 link.json (workspace + area only) is unchanged', () => {
    expect(parseWorkspaceLink({ workspace: 'D:/orbits/x', area: 'my-app' })).toEqual({
      workspace: 'D:/orbits/x',
      area: 'my-app',
    });
  });

  it('the new field does not disturb the workspace/area ladders', () => {
    const target = writeWorkspaceMarker(join(root, 'ws'));
    writeLink(project(), {
      workspace: target,
      area: 'link-area',
      areas: { 'other-area': join(root, 'elsewhere') },
    });

    expect(resolveWorkspacePath({ cwd: project(), config: {} })).toBe(resolve(target));
    expect(resolveArea({ cwd: project(), config: { area: 'cfg' } })).toEqual({
      areas: [],
      allAreas: false,
      area: 'link-area',
      source: 'link',
    });
  });

  it('an `areas`-only link.json still marks the project local (it is a marker file)', () => {
    writeLink(project(), { areas: { 'orbitmap-cli': join(root, 'elsewhere') } });
    expect(resolveMode({ cwd: project(), config: {} })).toBe('local');
  });
});

describe('area resolution ladder', () => {
  // The `workspace.yml` `default_area` rung sits between `link.json` and the global
  // config, but reading it needs the workspace tree, so it is applied by the local
  // context (see tests/local-adapter-core.test.ts). What this resolver must provide is
  // the *provenance* of each rung: only the weakest one (global config) may be overridden there.
  it('rung 1: --area wins over everything, and is also the list filter', () => {
    writeProjectConfig(project(), { area: 'project-area' });
    process.env['ORBITMAP_AREA'] = 'env-area';
    writeLink(project(), { area: 'link-area' });
    expect(resolveArea({ area: 'flag-area', cwd: project(), config: { area: 'cfg-area' } })).toEqual({
      areas: ['flag-area'],
      allAreas: false,
      area: 'flag-area',
      source: 'flag',
    });
  });

  it('rung 2: ORBITMAP_AREA wins over link.json and both configs', () => {
    writeProjectConfig(project(), { area: 'project-area' });
    process.env['ORBITMAP_AREA'] = 'env-area';
    writeLink(project(), { area: 'link-area' });
    expect(resolveArea({ cwd: project(), config: { area: 'cfg-area' } })).toMatchObject({
      area: 'env-area',
      source: 'env',
    });
  });

  it('rung 3: link.json area wins over the project config and the global config', () => {
    writeProjectConfig(project(), { area: 'project-area' });
    writeLink(project(), { area: 'link-area' });
    expect(resolveArea({ cwd: project(), config: { area: 'cfg-area' } })).toEqual({
      areas: [],
      allAreas: false,
      area: 'link-area',
      source: 'link',
    });
  });

  it('rung 3: link.json is found by walking up', () => {
    writeLink(project(), { area: 'link-area' });
    const nested = join(project(), 'a', 'b');
    mkdirSync(nested, { recursive: true });
    expect(resolveArea({ cwd: nested, config: {} })).toMatchObject({ area: 'link-area', source: 'link' });
  });

  it('rung 4: global config area, labelled as the weakest rung', () => {
    expect(resolveArea({ cwd: project(), config: { area: 'cfg-area' } })).toMatchObject({
      area: 'cfg-area',
      source: 'config',
    });
  });

  it('returns no area and no source when nothing resolves (adapter may then auto-select)', () => {
    expect(resolveArea({ cwd: project(), config: {} })).toEqual({ areas: [], allAreas: false });
    expect(resolveAreaSlug({ cwd: project(), config: {} })).toBeUndefined();
  });

  it('is carried on the resolved workspace context in both modes', async () => {
    const cloud = await resolveWorkspaceContext({ cwd: project(), config: { area: 'cfg' } });
    expect(cloud).toMatchObject({ mode: 'cloud', area: 'cfg', areaSource: 'config' });

    const target = writeWorkspaceMarker(join(root, 'ws2'));
    writeLink(project(), { workspace: target, area: 'link-area' });
    const local = await resolveWorkspaceContext({ cwd: project(), config: { area: 'cfg' } });
    expect(local).toMatchObject({ mode: 'local', area: 'link-area', areaSource: 'link' });
  });
});

/**
 * Schema v2's headline rung: the workspace declares *which directory is which area* once,
 * and the current directory picks one — so a monorepo needs no config file per package and
 * no `--area` on every command.
 */
describe('area resolution — the cwd → areas map rung (schema v2)', () => {
  /** A workspace root mapping `.` → app and two nested packages to their own areas. */
  function mappedWorkspace(): string {
    const repo = dir('repo');
    writeProjectConfig(repo, {
      schema_version: 2,
      workspace: 'orbitmap',
      areas: { '.': 'acme-app', 'packages/api': 'orbitmap-api', './cli/': 'orbitmap-cli' },
    });
    return repo;
  }

  it('maps a directory inside the workspace tree to its area', () => {
    const repo = mappedWorkspace();
    expect(resolveArea({ cwd: dir('repo', 'packages', 'api'), config: {} })).toEqual({
      areas: [],
      allAreas: false,
      area: 'orbitmap-api',
      source: 'cwd-map',
    });
    // Keys are normalised on read, so `./cli/` and `cli` are the same directory.
    expect(resolveArea({ cwd: dir('repo', 'cli'), config: {} }).area).toBe('orbitmap-cli');
    expect(resolveArea({ cwd: repo, config: {} }).area).toBe('acme-app');
  });

  it('matches from a nested subdirectory of a mapped directory', () => {
    mappedWorkspace();
    const deep = dir('repo', 'packages', 'api', 'src', 'http', 'controllers');
    expect(resolveArea({ cwd: deep, config: {} }).area).toBe('orbitmap-api');
  });

  it('the deepest mapping wins over the enclosing one', () => {
    mappedWorkspace();
    // `packages/api` sits inside `.` — both match, the specific one must win.
    expect(resolveArea({ cwd: dir('repo', 'packages', 'api'), config: {} }).area).toBe(
      'orbitmap-api',
    );
    // …and a package with no mapping of its own still lands on the root area.
    expect(resolveArea({ cwd: dir('repo', 'packages', 'web'), config: {} }).area).toBe(
      'acme-app',
    );
  });

  it('matches whole path segments — a sibling with a shared prefix is not swallowed', () => {
    const repo = dir('repo');
    writeProjectConfig(repo, { areas: { app: 'the-app' } });
    expect(resolveArea({ cwd: dir('repo', 'app'), config: {} }).area).toBe('the-app');
    expect(resolveArea({ cwd: dir('repo', 'app-legacy'), config: {} })).toEqual({
      areas: [],
      allAreas: false });
  });

  it('a directory outside every mapping falls through to the next rung', () => {
    const repo = mappedWorkspace();
    // Unrelated tree: no map is even visible from there.
    expect(resolveArea({ cwd: dir('unrelated', 'src'), config: { area: 'cfg-area' } })).toEqual({
      areas: [],
      allAreas: false,
      area: 'cfg-area',
      source: 'config',
    });

    // A map that *is* visible but maps nothing here still falls through — matching is by
    // directory, never "any area from the nearest map".
    writeProjectConfig(repo, { areas: { 'packages/api': 'orbitmap-api' } }); // no `.` entry
    expect(resolveArea({ cwd: dir('repo', 'docs'), config: { area: 'cfg-area' } })).toEqual({
      areas: [],
      allAreas: false,
      area: 'cfg-area',
      source: 'config',
    });
  });

  /**
   * The link map covers areas outside the *workspace* tree — its reach is the walk-up from
   * cwd, exactly like every other rung, so the link file has to be discoverable from the
   * directory being matched. An area with no OrbitMap file above it at all keeps using the
   * existing mechanism: its own `.orbitmap/link.json` naming the area (rung 3).
   */
  it('also reads the link.json map, for areas outside the workspace tree', () => {
    const outside = dir('elsewhere', 'cli');
    writeLink(root, { workspace: join(root, 'ws'), areas: { 'orbitmap-cli': outside } });

    expect(resolveArea({ cwd: dir('elsewhere', 'cli', 'src'), config: {} })).toEqual({
      areas: [],
      allAreas: false,
      area: 'orbitmap-cli',
      source: 'cwd-map',
    });
    // A sibling directory the map does not name resolves nothing.
    expect(resolveArea({ cwd: dir('elsewhere', 'mcp'), config: {} })).toEqual({
      areas: [],
      allAreas: false });
  });

  it('a link.json areas value may be relative to the link file', () => {
    const project = dir('repo');
    dir('repo', 'tools', 'cli');
    // <root>/repo/.orbitmap/link.json → ../tools/cli
    writeLink(project, { areas: { 'orbitmap-cli': '../tools/cli' } });

    expect(resolveArea({ cwd: dir('repo', 'tools', 'cli'), config: {} }).area).toBe(
      'orbitmap-cli',
    );
  });
});

describe('area resolution — where the cwd map sits in the ladder', () => {
  function mappedRepo(): string {
    const repo = dir('repo');
    writeProjectConfig(repo, { areas: { 'packages/api': 'mapped-area' } });
    return repo;
  }

  it('loses to --area, ORBITMAP_AREA, link.json and a per-dir `area`', () => {
    mappedRepo();
    const cwd = dir('repo', 'packages', 'api');

    expect(resolveArea({ area: 'flag-area', cwd, config: {} }).area).toBe('flag-area');

    process.env['ORBITMAP_AREA'] = 'env-area';
    expect(resolveArea({ cwd, config: {} }).area).toBe('env-area');
    delete process.env['ORBITMAP_AREA'];

    writeLink(dir('repo', 'packages', 'api'), { area: 'link-area' });
    expect(resolveArea({ cwd, config: {} }).area).toBe('link-area');
  });

  it('the per-area marker — a config holding nothing but `area` — overrides the map', () => {
    mappedRepo();
    const cwd = dir('repo', 'packages', 'api');
    writeProjectConfig(cwd, { area: 'marker-area' });

    expect(resolveArea({ cwd, config: {} })).toEqual({
      areas: [],
      allAreas: false,
      area: 'marker-area',
      source: 'project-config',
    });
    // The marker only pins its own directory; its sibling still follows the map.
    writeProjectConfig(dir('repo'), { areas: { 'packages/api': 'mapped-area', web: 'web-area' } });
    expect(resolveArea({ cwd: dir('repo', 'web'), config: {} }).area).toBe('web-area');
  });

  it('back-compat: a v1 config that pins `area` is unaffected by the new rung', () => {
    const repo = dir('repo');
    writeProjectConfig(repo, { schema_version: 1, mode: 'cloud', area: 'pinned-area' });
    expect(resolveArea({ cwd: dir('repo', 'packages', 'api'), config: {} })).toEqual({
      areas: [],
      allAreas: false,
      area: 'pinned-area',
      source: 'project-config',
    });
  });

  it('wins over the deprecated global config area', () => {
    mappedRepo();
    expect(
      resolveArea({ cwd: dir('repo', 'packages', 'api'), config: { area: 'cfg-area' } }),
    ).toEqual({ area: 'mapped-area', source: 'cwd-map', areas: [], allAreas: false });
  });

  it('is carried on the resolved context as an explicit source', async () => {
    mappedRepo();
    const ctx = await resolveWorkspaceContext({
      cwd: dir('repo', 'packages', 'api'),
      config: {},
    });
    expect(ctx).toMatchObject({ area: 'mapped-area', areaSource: 'cwd-map', scope: 'area' });
  });
});

describe('resolveAreaDirectoryMap', () => {
  it('lists every mapping, absolute and deepest first', () => {
    const repo = dir('repo');
    writeProjectConfig(repo, { areas: { '.': 'app', 'packages/api': 'api' } });
    writeLink(repo, { areas: { cli: join(root, 'elsewhere', 'cli') } });

    expect(resolveAreaDirectoryMap({ cwd: dir('repo', 'packages'), config: {} })).toEqual([
      { area: 'api', dir: resolve(join(repo, 'packages', 'api')), from: 'config' },
      { area: 'cli', dir: resolve(join(root, 'elsewhere', 'cli')), from: 'link' },
      { area: 'app', dir: resolve(repo), from: 'config' },
    ]);
  });

  it('is empty when nothing declares a map', () => {
    expect(resolveAreaDirectoryMap({ cwd: project(), config: {} })).toEqual([]);
  });
});

describe('requireArea', () => {
  it('passes a resolved area through', () => {
    expect(requireArea('my-app')).toBe('my-app');
  });

  it('throws AREA_CONTEXT_REQUIRED when no area is available', () => {
    let thrown: unknown;
    try {
      requireArea(undefined, ['a', 'b'], { cwd: project(), config: {} });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(OrbitMapAPIError);
    const error = thrown as OrbitMapAPIError;
    expect(error.code).toBe('AREA_CONTEXT_REQUIRED');
    expect(error.details).toEqual({ available_areas: ['a', 'b'] });
  });

  it('lists the mapped directories, so the user can cd into one', () => {
    const repo = dir('repo');
    writeProjectConfig(repo, { areas: { 'packages/api': 'api' } });

    let thrown: unknown;
    try {
      // Inside the workspace but outside every mapped directory.
      requireArea(undefined, undefined, { cwd: dir('repo', 'docs'), config: {} });
    } catch (err) {
      thrown = err;
    }
    const error = thrown as OrbitMapAPIError;
    expect(error.code).toBe('AREA_CONTEXT_REQUIRED');
    expect(error.details).toEqual({
      mapped_directories: [{ area: 'api', dir: resolve(join(repo, 'packages', 'api')) }],
    });
  });
});

/**
 * Workspace *identity* (a slug or uuid the backend knows) — a different question from
 * `resolveWorkspacePath`, which answers *which directory on this disk*. `--workspace <path>`
 * keeps its old meaning and never feeds this ladder.
 */
const WS_UUID = '019c9505-0000-7000-8000-000000000001';

describe('workspace identity resolution ladder (--workspace-id)', () => {
  it('rung 1: the --workspace-id flag wins over everything', () => {
    process.env['ORBITMAP_WORKSPACE_ID'] = 'env-ws';
    writeProjectConfig(project(), { workspace: 'project-ws' });
    expect(
      resolveWorkspaceId({
        workspaceId: 'flag-ws',
        cwd: project(),
        config: { workspace: 'cfg-ws' },
      }),
    ).toEqual({ workspace: 'flag-ws', source: 'flag' });
  });

  it('rung 1: the globally captured flag (setWorkspaceIdFlag) is honoured', () => {
    setWorkspaceIdFlag('global-flag-ws');
    expect(resolveWorkspaceId({ cwd: project(), config: {} })).toEqual({
      workspace: 'global-flag-ws',
      source: 'flag',
    });
  });

  it('rung 2: ORBITMAP_WORKSPACE_ID wins over both config files', () => {
    process.env['ORBITMAP_WORKSPACE_ID'] = 'env-ws';
    writeProjectConfig(project(), { workspace: 'project-ws' });
    expect(resolveWorkspaceId({ cwd: project(), config: { workspace: 'cfg-ws' } })).toEqual({
      workspace: 'env-ws',
      source: 'env',
    });
  });

  it('rung 3: the nearest project config that sets `workspace` (per-field walk-up)', () => {
    writeProjectConfig(dir('repo'), { schema_version: 2, workspace: 'orbitmap' });
    writeProjectConfig(dir('repo', 'packages', 'api'), { agent: 'api-bot' }); // no `workspace`
    expect(
      resolveWorkspaceId({ cwd: dir('repo', 'packages', 'api'), config: { workspace: 'cfg-ws' } }),
    ).toMatchObject({ workspace: 'orbitmap', source: 'project-config' });
  });

  it('rung 4: the global config `workspace`', () => {
    expect(resolveWorkspaceId({ cwd: project(), config: { workspace: 'cfg-ws' } })).toMatchObject({
      workspace: 'cfg-ws',
      source: 'config',
    });
  });

  it('returns nothing when no rung declares one', () => {
    expect(resolveWorkspaceId({ cwd: project(), config: {} })).toEqual({});
  });

  // ── Binding by id ──
  //
  // A slug is regenerated whenever the workspace is renamed, so a folder connected before a
  // rename would send a ref that stops resolving. `workspace_id` is the binding; `workspace` is
  // kept beside it as a label and is only read when no id is there — which is every config
  // written by 0.13.0 and earlier.

  it('rung 3: `workspace_id` is the binding, `workspace` beside it is only a label', () => {
    writeProjectConfig(project(), { workspace_id: WS_UUID, workspace: 'orbitmap' });
    expect(resolveWorkspaceId({ cwd: project(), config: {} })).toMatchObject({
      workspace: WS_UUID,
      source: 'project-config',
      legacy: false,
    });
  });

  it('rung 3: a slug-only config from 0.13.0 still resolves, flagged for upgrade', () => {
    const file = writeProjectConfig(project(), { schema_version: 1, workspace: 'orbitmap' });
    expect(resolveWorkspaceId({ cwd: project(), config: {} })).toEqual({
      workspace: 'orbitmap',
      source: 'project-config',
      legacy: true,
      file,
    });
  });

  it('the nearer file wins between the two spellings, in both directions', () => {
    // An id at the root, a legacy slug in a nested package → the nested one is nearer.
    writeProjectConfig(dir('mono'), { workspace_id: WS_UUID, workspace: 'orbitmap' });
    writeProjectConfig(dir('mono', 'vendor', 'other'), { workspace: 'other-ws' });
    expect(
      resolveWorkspaceId({ cwd: dir('mono', 'vendor', 'other'), config: {} }),
    ).toMatchObject({ workspace: 'other-ws', legacy: true });

    // …and from a directory the nested config does not cover, the root's id is the answer.
    expect(resolveWorkspaceId({ cwd: dir('mono', 'packages'), config: {} })).toMatchObject({
      workspace: WS_UUID,
      legacy: false,
    });
  });

  it('rung 4: the global `workspace_id` outranks the global legacy `workspace`', () => {
    expect(
      resolveWorkspaceId({ cwd: project(), config: { workspace_id: WS_UUID, workspace: 'cfg-ws' } }),
    ).toEqual({ workspace: WS_UUID, source: 'config', legacy: false });
  });

  it('an explicit --workspace-id is never marked for upgrade', () => {
    writeProjectConfig(project(), { workspace: 'orbitmap' });
    expect(
      resolveWorkspaceId({ workspaceId: WS_UUID, cwd: project(), config: {} }),
    ).toEqual({ workspace: WS_UUID, source: 'flag' });
  });

  it('--workspace <path> is untouched by it, in both directions', () => {
    const target = writeWorkspaceMarker(join(root, 'ws'));
    // A path never becomes an identity…
    expect(
      resolveWorkspaceId({ workspace: target, cwd: project(), config: {} }),
    ).toEqual({});
    // …and an identity never becomes a mode or a directory.
    expect(resolveMode({ workspaceId: 'orbitmap', cwd: project(), config: {} })).toBe('cloud');
    expect(() =>
      resolveWorkspacePath({ workspaceId: 'orbitmap', cwd: project(), config: {} }),
    ).toThrow(OrbitMapAPIError);
  });
});

describe('resolved context — workspace identity and scope', () => {
  it('carries the workspace slug and its rung in cloud mode', async () => {
    writeProjectConfig(project(), { schema_version: 2, workspace: 'orbitmap' });
    const ctx = await resolveWorkspaceContext({ cwd: project(), config: {} });
    expect(ctx).toMatchObject({
      mode: 'cloud',
      workspace: 'orbitmap',
      workspaceSource: 'project-config',
    });
  });

  it('carries it in local mode too, alongside the workspace directory', async () => {
    const target = writeWorkspaceMarker(join(root, 'ws'));
    writeLink(project(), { workspace: target });
    writeProjectConfig(project(), { workspace: 'orbitmap' });

    const ctx = await resolveWorkspaceContext({ cwd: project(), config: {} });
    expect(ctx.mode).toBe('local');
    expect(ctx.workspacePath).toBe(resolve(target));
    expect(ctx.workspace).toBe('orbitmap');
  });

  it('scope is `area` when an area resolved and `workspace` when none did', async () => {
    const withArea = await resolveWorkspaceContext({
      cwd: project(),
      config: { area: 'cfg-area' },
    });
    expect(withArea.scope).toBe('area');

    const withoutArea = await resolveWorkspaceContext({ cwd: project(), config: {} });
    expect(withoutArea.scope).toBe('workspace');
    expect(withoutArea.area).toBeUndefined();
  });

  it('a missing area is not an error — the context resolves with workspace scope', async () => {
    writeProjectConfig(project(), { schema_version: 2, workspace: 'orbitmap' });
    await expect(
      resolveWorkspaceContext({ cwd: project(), config: {} }),
    ).resolves.toMatchObject({ scope: 'workspace', workspace: 'orbitmap' });
  });
});

/**
 * A config file that names `workspace` is the boundary of that workspace — an
 * `area`, a `link.json.area`, or an `areas` map coming from *above* that file must not name
 * an area, because it belongs to a different workspace. No config anywhere setting
 * `workspace` ⇒ no boundary ⇒ the old per-field walk-up is unchanged (back-compat).
 */
describe('area resolution — the workspace boundary', () => {
  /** Ancestor checkout pins `area`; a nested dir declares its own `workspace` + `areas` map. */
  function nestedWorkspaceUnderForeignArea(): { ancestor: string; nested: string } {
    const ancestor = dir('checkout');
    writeProjectConfig(ancestor, { area: 'acme-app' });
    const nested = dir('checkout', 'mcp-test');
    writeProjectConfig(nested, {
      schema_version: 2,
      workspace: 'mcp-test',
      areas: { '.': 'mcp-server' },
    });
    return { ancestor, nested };
  }

  it('a nested workspace+areas map wins over the ancestor area', () => {
    const { nested } = nestedWorkspaceUnderForeignArea();
    expect(resolveArea({ cwd: nested, config: {} })).toEqual({
      areas: [],
      allAreas: false,
      area: 'mcp-server',
      source: 'cwd-map',
    });
  });

  it('ancestor sets area, nested sets only workspace → area is undefined (workspace scope)', () => {
    const ancestor = dir('checkout');
    writeProjectConfig(ancestor, { area: 'acme-app' });
    const nested = dir('checkout', 'mcp-test');
    writeProjectConfig(nested, { schema_version: 2, workspace: 'mcp-test' });

    expect(resolveArea({ cwd: nested, config: {} })).toEqual({
      areas: [],
      allAreas: false });
  });

  it('the deprecated machine-wide `area` is bounded too, but only when a workspace is declared', () => {
    const declared = dir('checkout', 'mcp-test');
    writeProjectConfig(declared, { schema_version: 2, workspace: 'mcp-test' });

    // Same leak one rung lower: a slug written once in ~/.orbitmap cannot be known to name
    // an area of the workspace this directory just declared itself to be part of.
    expect(resolveArea({ cwd: declared, config: { area: 'acme-app' } })).toEqual({
      areas: [],
      allAreas: false });

    // No declared workspace ⇒ nothing changed for anyone still relying on the global rung.
    const plain = dir('plain');
    mkdirSync(plain, { recursive: true });
    expect(resolveArea({ cwd: plain, config: { area: 'acme-app' } })).toEqual({
      areas: [],
      allAreas: false,
      area: 'acme-app',
      source: 'config',
    });
  });

  it('back-compat: no config sets `workspace` anywhere → ancestor area still inherited', () => {
    const ancestor = dir('checkout');
    writeProjectConfig(ancestor, { area: 'acme-app' });
    const nested = dir('checkout', 'mcp-test');
    mkdirSync(nested, { recursive: true }); // no config of its own at all

    expect(resolveArea({ cwd: nested, config: {} })).toEqual({
      areas: [],
      allAreas: false,
      area: 'acme-app',
      source: 'project-config',
    });
  });

  it('a link.json above the boundary is ignored for `area` and its `areas` map', () => {
    const ancestor = dir('checkout');
    writeLink(ancestor, {
      area: 'link-app',
      areas: { 'foreign-area': join(root, 'elsewhere') },
    });
    const nested = dir('checkout', 'mcp-test');
    writeProjectConfig(nested, { schema_version: 2, workspace: 'mcp-test' });

    // The ancestor link.json's `area` must not win…
    expect(resolveArea({ cwd: nested, config: {} })).toEqual({
      areas: [],
      allAreas: false });
    // …nor may its `areas` map appear in the directory hint.
    expect(resolveAreaDirectoryMap({ cwd: nested, config: {} })).toEqual([]);
  });

  it('a link.json at or below the boundary still works', () => {
    const ancestor = dir('checkout');
    writeProjectConfig(ancestor, { area: 'acme-app' });
    const nested = dir('checkout', 'mcp-test');
    writeProjectConfig(nested, { schema_version: 2, workspace: 'mcp-test' });
    writeLink(nested, { area: 'nested-link-area' });

    expect(resolveArea({ cwd: nested, config: {} })).toEqual({
      areas: [],
      allAreas: false,
      area: 'nested-link-area',
      source: 'link',
    });
  });

  it('resolveAreaDirectoryMap excludes foreign-workspace directories above the boundary', () => {
    const ancestor = dir('checkout');
    writeProjectConfig(ancestor, { areas: { '.': 'ancestor-area' } });
    const nested = dir('checkout', 'mcp-test');
    writeProjectConfig(nested, {
      schema_version: 2,
      workspace: 'mcp-test',
      areas: { '.': 'mcp-server' },
    });

    const mapped = resolveAreaDirectoryMap({ cwd: nested, config: {} });
    expect(mapped).toEqual([{ area: 'mcp-server', dir: resolve(nested), from: 'config' }]);
    expect(mapped.some((m) => m.area === 'ancestor-area')).toBe(false);
  });
});

describe('resolveWorkspaceContext', () => {
  it('does not resolve a workspace directory in cloud mode', async () => {
    const ctx = await resolveWorkspaceContext({
      cwd: project(),
      config: { area: 'cfg-area' },
    });
    expect(ctx.mode).toBe('cloud');
    expect(ctx.workspacePath).toBeUndefined();
    expect(ctx.area).toBe('cfg-area');
  });

  it('resolves workspace and area together in local mode', async () => {
    const target = writeWorkspaceMarker(join(root, 'ws'));
    writeLink(project(), { workspace: target, area: 'link-area' });

    const ctx = await resolveWorkspaceContext({
      cwd: project(),
      config: { mode: 'local', area: 'cfg-area' },
    });
    expect(ctx.mode).toBe('local');
    expect(ctx.workspacePath).toBe(resolve(target));
    expect(ctx.area).toBe('link-area');
    expect(ctx.link?.file).toBe(join(project(), '.orbitmap', 'link.json'));
  });

  it('throws WORKSPACE_NOT_FOUND in local mode with nothing configured', async () => {
    await expect(
      resolveWorkspaceContext({ cwd: project(), config: { mode: 'local' } }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_NOT_FOUND' });
  });
});

/**
 * The containment question, asked once for every caller. On win32 a root recorded as
 * `C:\Work\Repo` must contain `c:\work\repo\pkg` (case-fold, same drive); otherwise `init`
 * decides the directory belongs to no workspace and lays down a second, competing `areas` map.
 */
describe('isWithin', () => {
  it('holds for a directory itself and for anything under it', () => {
    expect(isWithin(join(root, 'repo'), join(root, 'repo'))).toBe(true);
    expect(isWithin(join(root, 'repo'), join(root, 'repo', 'pkg', 'src'))).toBe(true);
  });

  it('is segment-wise, so a sibling with a shared prefix is outside', () => {
    expect(isWithin(join(root, 'repo', 'app'), join(root, 'repo', 'app-legacy'))).toBe(false);
    expect(isWithin(join(root, 'repo', 'pkg'), join(root, 'repo'))).toBe(false);
  });

  it.runIf(process.platform === 'win32')('ignores case on win32, where the filesystem does', () => {
    expect(isWithin('C:\\Work\\Repo', 'c:\\work\\repo\\pkg')).toBe(true);
    expect(isWithin('c:\\work\\repo', 'C:\\Work\\Repo\\pkg\\src')).toBe(true);
  });

  it.runIf(process.platform === 'win32')('still says no across drives', () => {
    expect(isWithin('C:\\Work\\Repo', 'D:\\Work\\Repo\\pkg')).toBe(false);
  });
});

/**
 * A config bound by `workspace_id` marks a workspace root just as a
 * slug-bound one does. A workspace whose slug the provider does not return would
 * otherwise leave a root the CLI stops recognising.
 */
describe('a workspace root is recognised by either spelling of the binding', () => {
  it('counts workspace_id with no slug label', () => {
    const workspaceRoot = dir('root-by-id');
    writeProjectConfig(workspaceRoot, {
      schema_version: 1,
      mode: 'cloud',
      workspace_id: '019c9505-0000-7000-8000-000000000001',
    });
    const inner = dir('root-by-id', 'packages', 'api');

    expect(findProjectOrbitMapDir(inner)).toBe(workspaceRoot);
  });

  it('still refuses an area marker, whichever binding sits beside it', () => {
    const marker = dir('area-marker-with-id');
    writeProjectConfig(marker, {
      schema_version: 1,
      workspace_id: '019c9505-0000-7000-8000-000000000001',
      area: 'some-area',
    });

    // An area marker is not a root: the search climbs past it rather than stopping.
    expect(findProjectOrbitMapDir(marker)).toBe(marker);
  });
});

/**
 * A project a newer CLI set up on a storage this version does not know
 * (e.g. `mode: "mongodb"`) must be refused with UNSUPPORTED_MODE — never silently resolved
 * to cloud (writes to the wrong place) or to local (a leftover marker).
 */
describe('a mode this CLI does not know is refused', () => {
  function expectRefused(run: () => unknown, mode: string, source: string | RegExp): void {
    let caught: unknown;
    try {
      run();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OrbitMapAPIError);
    const error = caught as OrbitMapAPIError;
    expect(error.code).toBe('UNSUPPORTED_MODE');
    expect(error.message).toContain(`"${mode}"`);
    expect(error.message).toContain('npm install -g orbitmap@latest');
    if (typeof source === 'string') expect(error.message).toContain(source);
    else expect(error.message).toMatch(source);
  }

  it('a project config with an unknown mode is refused, naming the file', () => {
    const file = writeProjectConfig(project(), { mode: 'mongodb' });
    expectRefused(() => resolveMode({ cwd: project(), config: {} }), 'mongodb', file);
  });

  it('a leftover workspace marker does not turn the unknown mode into local', () => {
    writeProjectConfig(project(), { mode: 'mongodb' });
    writeWorkspaceMarker(join(project(), '.orbitmap'));
    expectRefused(() => resolveMode({ cwd: project(), config: { mode: 'local' } }), 'mongodb', /config\.json/);
  });

  it('the nearest config that sets mode decides: a known nearer mode wins', () => {
    writeProjectConfig(root, { mode: 'mongodb' });
    writeProjectConfig(project(), { mode: 'local' });
    expect(resolveMode({ cwd: project(), config: {} })).toBe('local');
  });

  it('the nearest config that sets mode decides: an unknown nearer mode is refused', () => {
    writeProjectConfig(root, { mode: 'cloud' });
    writeProjectConfig(project(), { mode: 'mongodb' });
    expectRefused(() => resolveMode({ cwd: project(), config: {} }), 'mongodb', /config\.json/);
  });

  it('a config without mode does not shadow an unknown mode further up', () => {
    writeProjectConfig(root, { mode: 'mongodb' });
    writeProjectConfig(project(), { agent: 'someone' });
    expectRefused(() => resolveMode({ cwd: project(), config: {} }), 'mongodb', /config\.json/);
  });

  it('known modes in any case or spacing, and `files`, are not refused', () => {
    writeProjectConfig(project(), { mode: 'Files ' });
    expect(resolveMode({ cwd: project(), config: {} })).toBe('local');
    process.env['ORBITMAP_MODE'] = ' CLOUD';
    expect(resolveMode({ cwd: project(), config: {} })).toBe('cloud');
    process.env['ORBITMAP_MODE'] = 'files';
    expect(resolveMode({ cwd: project(), config: {} })).toBe('local');
  });

  it('ORBITMAP_MODE with a known value still outranks an unknown project mode', () => {
    writeProjectConfig(project(), { mode: 'mongodb' });
    process.env['ORBITMAP_MODE'] = 'cloud';
    expect(resolveMode({ cwd: project(), config: {} })).toBe('cloud');
  });

  it('an unknown global mode is refused when the ladder reaches it, not before', () => {
    expectRefused(
      () => resolveMode({ cwd: project(), config: { unsupported_mode: 'mongodb' } }),
      'mongodb',
      /global OrbitMap config/,
    );
    writeProjectConfig(project(), { mode: 'cloud' });
    expect(resolveMode({ cwd: project(), config: { unsupported_mode: 'mongodb' } })).toBe('cloud');
  });

  it('the full context resolution refuses too (what every command goes through)', async () => {
    writeProjectConfig(project(), { mode: 'mongodb' });
    await expect(resolveWorkspaceContext({ cwd: project() })).rejects.toMatchObject({
      code: 'UNSUPPORTED_MODE',
    });
  });
});
