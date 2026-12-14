/**
 * `orbitmap init` — the workspace-first onboarding (schema v2).
 *
 * What the command does, and what this file therefore asserts:
 *
 * - **Validation goes through `GET /areas`**, not `GET /context`: a key whose agent spans
 *   several workspaces has no single context, so `/context` rejects exactly the setups the
 *   workspace question exists for. `/areas` also *is* the discovery call — every entry names
 *   its workspace, which is what the grouping and the workspace question are built on.
 * - **The config is workspace-first**: `<root>/.orbitmap/config.json` records `workspace` plus
 *   a directory → area `areas` map, and **never** an `area` field. One root can hold several
 *   areas; a single `area` could only ever name one of them. Each mapped subdirectory gets a
 *   marker config of its own (`{"area": "<slug>"}`) — that is what pins the area when a
 *   command runs from inside it.
 * - **Directories are identified, not guessed**: name == slug, git remote == `area.git_url`,
 *   slugified name — and otherwise asked about (interactively) or left unmapped.
 * - **Areas outside the tree go to `link.json`**, whose `areas` map is the machine-local
 *   inverse of the committable one (an absolute path means nothing in another checkout).
 * - **Incremental and idempotent**: `init` inside a new area's directory extends the workspace
 *   map that already exists above it instead of starting a rival one, and a re-run merges.
 *
 * Hermetic like `tests/init-local.test.ts`: `os.homedir()` is mocked into a tmpdir, the
 * OrbitMap home is redirected inside it, and the network is mocked (`tests/support`).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { area, mockCloudApi, OTHER_WORKSPACE, WORKSPACE } from './support/cloud-api-mock.js';
import { docCacheFor } from '../src/doc-cache.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand } = await import('../src/commands/init.js');
const { ORBITMAP_DIR, globalConfigWritePath } = await import('../src/paths.js');
const {
  detectAreaDirectories,
  detectAreaForDirectory,
  listCandidateDirectories,
  normalizeGitUrl,
  readGitRemoteUrl,
} = await import('../src/area-directories.js');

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

const API_KEY = 'orbitmap_workspace_test_key';

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];

/** The umbrella checkout every scenario runs in; it lives *under* the fake `$HOME`. */
function umbrella(): string {
  return join(home, 'code');
}

function output(): string {
  return logs.join('\n');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

function configOf(dir: string): Record<string, unknown> {
  return readJson(join(dir, ORBITMAP_DIR, 'config.json'));
}

function hasConfig(dir: string): boolean {
  return existsSync(join(dir, ORBITMAP_DIR, 'config.json'));
}

/** Create `<umbrella>/<name>`, optionally as a git checkout with an `origin` remote. */
function makeDir(name: string, gitUrl?: string): string {
  const dir = join(umbrella(), name);
  mkdirSync(dir, { recursive: true });
  if (gitUrl) writeGitRemote(dir, gitUrl);
  return dir;
}

function writeGitRemote(dir: string, url: string): void {
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(
    join(dir, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
    'utf-8',
  );
}

function scriptStdin(lines: string[]): void {
  const stream = Readable.from([
    lines.map((l) => `${l}\n`).join(''),
  ]) as unknown as NodeJS.ReadStream;
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-ws-')));
  home = join(root, 'home');
  mkdirSync(umbrella(), { recursive: true });
  fakeHomedir.dir = home;

  originalCwd = process.cwd();
  process.chdir(umbrella());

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

// ── The directory-identification helpers, on their own ───────────────────────

describe('area-directories', () => {
  it('normalises the spellings of one repository URL to a single form', () => {
    const forms = [
      'git@github.com:Acme-Corp/widget-cli.git',
      'https://github.com/Acme-Corp/widget-cli.git',
      'https://github.com/Acme-Corp/widget-cli',
      'ssh://git@github.com/Acme-Corp/widget-cli.git',
      'HTTPS://GitHub.com/Acme-Corp/widget-cli/',
    ].map(normalizeGitUrl);

    expect(new Set(forms).size).toBe(1);
    expect(forms[0]).toBe('github.com/acme-corp/widget-cli');
  });

  it('keeps different repositories apart', () => {
    expect(normalizeGitUrl('git@github.com:acme/a.git')).not.toBe(
      normalizeGitUrl('git@github.com:acme/b.git'),
    );
  });

  it('reads the origin remote out of .git/config, and only origin', () => {
    const dir = makeDir('repo', 'git@github.com:acme/repo.git');
    writeFileSync(
      join(dir, '.git', 'config'),
      '[remote "upstream"]\n\turl = git@github.com:other/repo.git\n' +
        '[remote "origin"]\n\turl = git@github.com:acme/repo.git\n',
      'utf-8',
    );

    expect(readGitRemoteUrl(dir)).toBe('git@github.com:acme/repo.git');
    expect(readGitRemoteUrl(makeDir('plain'))).toBeUndefined();
  });

  it('skips dot-directories and dependency noise when listing candidates', () => {
    makeDir('app');
    makeDir('node_modules');
    makeDir('.cache');

    expect(listCandidateDirectories(umbrella()).map((d) => d.split(/[\\/]/).pop())).toEqual(['app']);
  });

  it('matches by name, by git remote and by slugified name — in that order', () => {
    makeDir('orbitmap-cli');
    makeDir('frontend', 'git@github.com:acme/web.git');
    makeDir('My App');

    const areas = [
      area('orbitmap-cli'),
      area('web', { git_url: 'https://github.com/acme/web' }),
      area('my-app'),
    ];
    const { matched, unmatched } = detectAreaDirectories(umbrella(), areas);

    expect(unmatched).toEqual([]);
    expect(matched.map((m) => [m.area.slug, m.how])).toEqual([
      ['orbitmap-cli', 'name'],
      ['web', 'git-remote'],
      ['my-app', 'slugified-name'],
    ]);
  });

  it('never hands the same directory to two areas', () => {
    makeDir('shared');

    const { matched, unmatched } = detectAreaDirectories(umbrella(), [
      area('shared'),
      area('shared-2'),
    ]);

    expect(matched).toHaveLength(1);
    expect(unmatched.map((a) => a.slug)).toEqual(['shared-2']);
  });

  it('answers the inverse question: which area is *this* directory', () => {
    const dir = makeDir('orbitmap-cli');
    expect(detectAreaForDirectory(dir, [area('other'), area('orbitmap-cli')])?.area.slug).toBe(
      'orbitmap-cli',
    );
    expect(detectAreaForDirectory(makeDir('nothing'), [area('other')])).toBeUndefined();
  });
});

// ── The umbrella scenario ────────────────────────────────────────────────────

describe('init cloud — a parent directory with areas in subdirectories', () => {
  it('maps every recognisable subdirectory and marks each one', async () => {
    makeDir('orbitmap-cli');
    makeDir('web', 'https://github.com/acme/web.git');
    makeDir('Docs Site');
    makeDir('unrelated');

    mockCloudApi({
      areas: [
        area('orbitmap-cli'),
        area('web-app', { git_url: 'git@github.com:acme/web.git' }),
        area('docs-site'),
        area('acme-mcp'),
      ],
    });

    await initCommand({ key: API_KEY, skills: false });

    // One map, at the root, keyed by directories relative to it — and no `area` field.
    const config = configOf(umbrella());
    expect(config['workspace']).toBe(WORKSPACE.slug);
    expect(config['areas']).toEqual({
      'orbitmap-cli': 'orbitmap-cli',
      web: 'web-app',
      'Docs Site': 'docs-site',
    });
    expect(config['area']).toBeUndefined();

    // Every mapped directory carries its own marker: nothing but the area.
    expect(configOf(join(umbrella(), 'orbitmap-cli'))).toEqual({
      schema_version: 1,
      area: 'orbitmap-cli',
    });
    expect(configOf(join(umbrella(), 'web'))).toMatchObject({ area: 'web-app' });
    expect(configOf(join(umbrella(), 'Docs Site'))).toMatchObject({ area: 'docs-site' });

    // A directory that is no area keeps its hands clean, and the area with no directory is
    // reported rather than mapped to a guess.
    expect(hasConfig(join(umbrella(), 'unrelated'))).toBe(false);
    expect(output()).toContain('acme-mcp');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('is idempotent: a second identical run changes no file', async () => {
    makeDir('orbitmap-cli');
    mockCloudApi({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });
    const rootConfig = readFileSync(join(umbrella(), ORBITMAP_DIR, 'config.json'), 'utf-8');
    const marker = readFileSync(
      join(umbrella(), 'orbitmap-cli', ORBITMAP_DIR, 'config.json'),
      'utf-8',
    );
    const ignore = readFileSync(join(umbrella(), '.gitignore'), 'utf-8');

    await initCommand({ key: API_KEY, skills: false });

    expect(readFileSync(join(umbrella(), ORBITMAP_DIR, 'config.json'), 'utf-8')).toBe(rootConfig);
    expect(
      readFileSync(join(umbrella(), 'orbitmap-cli', ORBITMAP_DIR, 'config.json'), 'utf-8'),
    ).toBe(marker);
    expect(readFileSync(join(umbrella(), '.gitignore'), 'utf-8')).toBe(ignore);
  });

  it('merges into an existing map instead of replacing it', async () => {
    // A map a teammate committed, holding a directory this machine does not even have.
    mkdirSync(join(umbrella(), ORBITMAP_DIR), { recursive: true });
    writeFileSync(
      join(umbrella(), ORBITMAP_DIR, 'config.json'),
      JSON.stringify({
        schema_version: 1,
        workspace: WORKSPACE.slug,
        areas: { 'packages/legacy': 'legacy-area' },
        team_note: 'see CONTRIBUTING.md',
      }),
      'utf-8',
    );
    makeDir('orbitmap-cli');
    mockCloudApi({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(configOf(umbrella())).toMatchObject({
      areas: { 'packages/legacy': 'legacy-area', 'orbitmap-cli': 'orbitmap-cli' },
      team_note: 'see CONTRIBUTING.md',
    });
  });
});

// ── This directory IS one area ───────────────────────────────────────────────

describe('init cloud — the directory of a single area', () => {
  it('recognises the repository it is standing in and maps "."', async () => {
    const repo = makeDir('orbitmap-cli');
    process.chdir(repo);
    mockCloudApi({ areas: [area('orbitmap-cli'), area('web-app')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(configOf(repo)).toEqual({
      schema_version: 1,
      mode: 'cloud',
      agent: 'test-agent',
      // The binding is the uuid — a slug is regenerated on every rename —
      // and the slug stays beside it as a label for whoever opens the committed file.
      workspace_id: WORKSPACE.id,
      workspace: WORKSPACE.slug,
      areas: { '.': 'orbitmap-cli' },
    });
    // The root's own map already says `"."`; a second marker file would be noise.
    expect(output()).not.toContain('Marked');
  });

  it('matches by git remote when the checkout was renamed', async () => {
    const repo = makeDir('checkout-2', 'git@github.com:acme/web.git');
    process.chdir(repo);
    mockCloudApi({ areas: [area('web-app', { git_url: 'https://github.com/acme/web.git' })] });

    await initCommand({ key: API_KEY, skills: false });

    expect(configOf(repo)).toMatchObject({ areas: { '.': 'web-app' } });
  });
});

// ── The incremental scenario ─────────────────────────────────────────────────

describe('init cloud — incremental setup', () => {
  it('extends the workspace above it instead of starting a rival root', async () => {
    makeDir('orbitmap-cli');
    mockCloudApi({ areas: [area('orbitmap-cli'), area('web-app')] });

    // 1. The umbrella is set up while only one area has a checkout.
    await initCommand({ key: API_KEY, skills: false });
    expect(configOf(umbrella())['areas']).toEqual({ 'orbitmap-cli': 'orbitmap-cli' });

    // 2. The second repository is cloned later, and `init` runs *inside* it.
    const web = makeDir('web-app');
    process.chdir(web);
    await initCommand({ key: API_KEY, skills: false });

    // The map that grew is the existing one at the root — there is exactly one.
    expect(configOf(umbrella())['areas']).toEqual({
      'orbitmap-cli': 'orbitmap-cli',
      'web-app': 'web-app',
    });
    // And the new directory holds a marker, not a second workspace root.
    expect(configOf(web)).toEqual({ schema_version: 1, area: 'web-app' });
    expect(configOf(web)['workspace']).toBeUndefined();
  });

  it('takes the workspace of the tree it is in without being told', async () => {
    // Two workspaces visible, which would normally require --workspace-id…
    mkdirSync(join(umbrella(), ORBITMAP_DIR), { recursive: true });
    writeFileSync(
      join(umbrella(), ORBITMAP_DIR, 'config.json'),
      JSON.stringify({ schema_version: 1, workspace: WORKSPACE.slug }),
      'utf-8',
    );
    const web = makeDir('web-app');
    process.chdir(web);

    mockCloudApi({
      areas: [
        area('web-app'),
        area('side-thing', { workspace: OTHER_WORKSPACE }),
      ],
    });

    await initCommand({ key: API_KEY, skills: false });

    // …but the tree already declares one, so the question answers itself.
    expect(process.exitCode ?? 0).toBe(0);
    expect(configOf(umbrella())['areas']).toEqual({ 'web-app': 'web-app' });
  });
});

/**
 * One workspace = one directory = one `.orbitmap` — the write side.
 *
 * `planCloudLayout` declines to *extend* a foreign root, and must not found a rival one in
 * `cwd` without a word either: that produces the two-roots-on-one-path layout every later
 * read has to untangle. It is a refusal in a script and a confirmation interactively — in both directions, because "inside another workspace" and "above another
 * workspace" are the same layout seen from opposite ends.
 */
describe('init cloud — one workspace per directory', () => {
  /** Declare `dir` the root of workspace `slug`, as a previous `init` would have. */
  function declareWorkspace(dir: string, slug: string): void {
    mkdirSync(join(dir, ORBITMAP_DIR), { recursive: true });
    writeFileSync(
      join(dir, ORBITMAP_DIR, 'config.json'),
      JSON.stringify({ schema_version: 1, workspace: slug, areas: {} }),
      'utf-8',
    );
  }

  it('a scripted run inside another workspace stops before writing anything', async () => {
    declareWorkspace(umbrella(), OTHER_WORKSPACE.slug);
    const inner = makeDir('web-app');
    process.chdir(inner);
    mockCloudApi({ areas: [area('web-app')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('would nest workspaces');
    expect(output()).toContain(OTHER_WORKSPACE.slug);
    expect(output()).toContain('--allow-nested');
    // Nothing written: no rival root, no marker, and no credential entry either.
    expect(hasConfig(inner)).toBe(false);
    expect(existsSync(join(home, ORBITMAP_DIR, 'credentials.json'))).toBe(false);
  });

  it('names the offending workspace and its directory', async () => {
    declareWorkspace(umbrella(), OTHER_WORKSPACE.slug);
    const inner = makeDir('web-app');
    process.chdir(inner);
    mockCloudApi({ areas: [area('web-app')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(output()).toContain(umbrella());
  });

  it('--allow-nested goes ahead anyway', async () => {
    declareWorkspace(umbrella(), OTHER_WORKSPACE.slug);
    const inner = makeDir('web-app');
    process.chdir(inner);
    mockCloudApi({ areas: [area('web-app')] });

    await initCommand({ key: API_KEY, skills: false, allowNested: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(configOf(inner)).toMatchObject({ workspace: WORKSPACE.slug });
    // The ancestor's config is untouched — the two roots simply coexist, knowingly.
    expect(configOf(umbrella())['workspace']).toBe(OTHER_WORKSPACE.slug);
  });

  it('interactively: a bare Enter cancels, a typed yes proceeds', async () => {
    declareWorkspace(umbrella(), OTHER_WORKSPACE.slug);
    const inner = makeDir('web-app');
    process.chdir(inner);
    mockCloudApi({ areas: [area('web-app')] });

    // key → nesting question (blank = no)
    scriptStdin([API_KEY, '']);
    await initCommand({ cloud: true, skills: false });

    // The question itself goes to stdout through readline, not console.log; what is
    // asserted here is the answer's effect — a blank line is a "no".
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('would nest workspaces');
    expect(output()).toContain('cancelled');
    expect(hasConfig(inner)).toBe(false);

    process.exitCode = 0;
    logs.length = 0;
    scriptStdin([API_KEY, 'yes', '2']);
    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(configOf(inner)).toMatchObject({ workspace: WORKSPACE.slug });
  });

  it('catches the symmetric case: a root already sits below this directory', async () => {
    const inner = makeDir('web-app');
    declareWorkspace(inner, OTHER_WORKSPACE.slug);
    mockCloudApi({ areas: [area('web-app')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('would nest workspaces');
    expect(output()).toContain('already has a root below it');
    expect(hasConfig(umbrella())).toBe(false);
  });

  it('a root below is a conflict even for the same workspace', async () => {
    // Found in E2E: `init` in a parent above an existing root of the *same* workspace laid
    // down a second root and therefore a second copy of that workspace's documents. Going
    // up, planCloudLayout adopts the existing root and only a marker is written — coming
    // down it cannot, so this direction has to be caught here.
    const inner = makeDir('inner');
    declareWorkspace(inner, WORKSPACE.slug);
    mockCloudApi({ areas: [area('web-app')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('already has a root below it');
    expect(hasConfig(umbrella())).toBe(false);
  });

  it('says nothing when the nested root is the same workspace (the incremental case)', async () => {
    // The guard: re-running `init` inside an area of the workspace this tree
    // already belongs to is the documented flow and must stay silent.
    declareWorkspace(umbrella(), WORKSPACE.slug);
    const web = makeDir('web-app');
    process.chdir(web);
    mockCloudApi({ areas: [area('web-app')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).not.toContain('nest');
    expect(configOf(umbrella())['areas']).toEqual({ 'web-app': 'web-app' });
  });

  it('re-pointing the very same directory is not nesting', async () => {
    declareWorkspace(umbrella(), OTHER_WORKSPACE.slug);
    mockCloudApi({ areas: [area('web-app')] });

    await initCommand({ key: API_KEY, skills: false });

    // One config is rewritten in place; no second root appears anywhere.
    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).not.toContain('nest');
    expect(configOf(umbrella())['workspace']).toBe(WORKSPACE.slug);
  });

  it('an area marker below is not a rival root', async () => {
    const web = makeDir('web-app');
    mkdirSync(join(web, ORBITMAP_DIR), { recursive: true });
    writeFileSync(
      join(web, ORBITMAP_DIR, 'config.json'),
      // Identity, not location — an out-of-tree marker looks exactly like this.
      JSON.stringify({ area: 'web-app', workspace: OTHER_WORKSPACE.slug }),
      'utf-8',
    );
    mockCloudApi({ areas: [area('web-app')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(output()).not.toContain('nest');
  });
});

// ── Choosing between workspaces ──────────────────────────────────────────────

describe('init cloud — the workspace question', () => {
  it('refuses to guess when a scripted run can see several workspaces', async () => {
    mockCloudApi({
      areas: [area('orbitmap-cli'), area('side-thing', { workspace: OTHER_WORKSPACE })],
    });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode).toBe(1);
    expect(output()).toContain('--workspace-id');
    expect(hasConfig(umbrella())).toBe(false);
  });

  it('honours --workspace-id, by slug', async () => {
    makeDir('side-thing');
    mockCloudApi({
      areas: [area('orbitmap-cli'), area('side-thing', { workspace: OTHER_WORKSPACE })],
    });

    await initCommand({ key: API_KEY, workspaceId: OTHER_WORKSPACE.slug, skills: false });

    expect(configOf(umbrella())).toMatchObject({
      workspace: OTHER_WORKSPACE.slug,
      areas: { 'side-thing': 'side-thing' },
    });
  });

  it('honours --workspace-id by uuid, and rejects an unknown one without writing', async () => {
    mockCloudApi({
      areas: [area('orbitmap-cli'), area('side-thing', { workspace: OTHER_WORKSPACE })],
    });

    await initCommand({ key: API_KEY, workspaceId: 'nope', skills: false });

    expect(process.exitCode).toBe(1);
    expect(hasConfig(umbrella())).toBe(false);
    expect(existsSync(globalConfigWritePath())).toBe(false);
  });
});

// ── The interactive path, including out-of-tree areas ────────────────────────

describe('init cloud — interactive', () => {
  it('asks for the workspace, the role and the missing directories', async () => {
    makeDir('orbitmap-cli');
    const outside = join(root, 'elsewhere', 'web-app');
    mkdirSync(outside, { recursive: true });

    mockCloudApi({
      areas: [
        area('side-thing', { workspace: OTHER_WORKSPACE }),
        area('orbitmap-cli'),
        area('web-app'),
      ],
    });

    // key → workspace (2 = Orbitmap) → role (1 = parent) → directory for web-app
    scriptStdin([API_KEY, '2', '1', outside]);

    await initCommand({ cloud: true, skills: false });

    expect(process.exitCode ?? 0).toBe(0);

    // In-tree: the committable map. Out-of-tree: the machine-local link.json, because an
    // absolute path means nothing in anyone else's checkout.
    expect(configOf(umbrella())).toMatchObject({
      workspace: WORKSPACE.slug,
      areas: { 'orbitmap-cli': 'orbitmap-cli' },
    });
    expect((configOf(umbrella())['areas'] as Record<string, string>)['web-app']).toBeUndefined();

    const link = readJson(join(umbrella(), ORBITMAP_DIR, 'link.json'));
    expect(link).toEqual({ areas: { 'web-app': realpathSync(outside) } });

    // The out-of-tree directory cannot see the root config by walking up, so its own marker
    // carries the workspace too.
    expect(configOf(outside)).toMatchObject({
      mode: 'cloud',
      workspace: WORKSPACE.slug,
      area: 'web-app',
    });

    // …and the *location* of that workspace, which the slug alone cannot give: without this
    // back-pointer the directory has no way up to the root, so `orbitmap docs` would cache a
    // second copy of the same workspace's documents next to it.
    expect(readJson(join(outside, ORBITMAP_DIR, 'link.json'))).toEqual({
      workspace: realpathSync(umbrella()),
    });
    expect(docCacheFor({ mode: 'cloud' }, outside).dir).toBe(
      join(realpathSync(umbrella()), ORBITMAP_DIR, 'docs'),
    );
  });

  it('accepts "skip" (and a blank answer) for an area with no directory here', async () => {
    makeDir('orbitmap-cli');
    mockCloudApi({ areas: [area('orbitmap-cli'), area('web-app')] });

    // key → role (1 = parent) → blank for web-app
    scriptStdin([API_KEY, '1', '']);

    await initCommand({ cloud: true, skills: false });

    expect(configOf(umbrella())['areas']).toEqual({ 'orbitmap-cli': 'orbitmap-cli' });
    expect(existsSync(join(umbrella(), ORBITMAP_DIR, 'link.json'))).toBe(false);
  });
});

// ── .mcp.json ────────────────────────────────────────────────────────────────
//
// The MCP server is not offered to users: `init` neither writes
// `.mcp.json` nor ignores it, and a file the user already has is theirs to keep.

describe('init cloud — .mcp.json', () => {
  it('writes no .mcp.json and no ignore line for one', async () => {
    makeDir('orbitmap-cli');
    mockCloudApi({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(existsSync(join(umbrella(), '.mcp.json'))).toBe(false);
    const ignored = readFileSync(join(umbrella(), '.gitignore'), 'utf-8').split(/\r?\n/);
    expect(ignored).not.toContain('.mcp.json');
    expect(ignored).toContain('.orbitmap/docs/');
    expect(ignored).toContain('.orbitmap/link.json');
    expect(ignored).not.toContain('.orbitmap/');
    expect(output()).not.toMatch(/mcp/i);
  });

  it('leaves an existing .mcp.json untouched', async () => {
    const existing = JSON.stringify({
      mcpServers: { other: { type: 'http', url: 'https://example.test/' } },
    });
    writeFileSync(join(umbrella(), '.mcp.json'), existing, 'utf-8');
    mockCloudApi({ areas: [area('orbitmap-cli')] });

    await initCommand({ key: API_KEY, skills: false });

    expect(readFileSync(join(umbrella(), '.mcp.json'), 'utf-8')).toBe(existing);
    expect(hasConfig(umbrella())).toBe(true);
  });
});
