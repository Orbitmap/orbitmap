/**
 * One copy of a document per machine, globally.
 *
 * Two halves:
 *
 * - **resolution** — `<project>/.orbitmap/docs/` in cloud mode (found by walking up, not by
 *   gluing `.orbitmap/docs` onto `process.cwd()`), `<workspace>/docs/` in local mode, and
 *   the same path for both when the workspace is the usual in-project `.orbitmap`;
 * - **the local guard** — that directory holds the workspace's own documents, so no
 *   download, manifest write or cache cleanup may touch it.
 *
 * Plus the local schema v1 → v2 migration that renames `documents/` to `docs/`.
 *
 * Offline: the adapter is a stub and no `.orbitmap` outside the tmp root is ever consulted
 * (`ORBITMAP_CONFIG_HOME` points inside it, as in `tests/workspace-resolution.test.ts`).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

import {
  cleanupCache,
  docCacheFor,
  downloadDocument,
  ensureDocCacheGitignore,
  readManifest,
  resolveDocCache,
  writeManifest,
  type Manifest,
} from '../src/doc-cache.js';
import { LocalStore, schemaVersionOf } from '../src/adapters/local/store.js';
import { LOCAL_SCHEMA_VERSION } from '../src/adapters/local/types.js';
import { setWorkspaceFlag, setWorkspaceIdFlag } from '../src/workspace-resolve.js';
import type { WorkspaceAdapter } from '../src/adapters/types.js';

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

/** A project directory: `<root>/project`. */
function project(): string {
  return join(root, 'project');
}

function dir(...parts: string[]): string {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-doccache-')));
  mkdirSync(project(), { recursive: true });
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env['ORBITMAP_CONFIG_HOME'] = dir('orbitmap-home');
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

// ── Resolution ───────────────────────────────────────────────────────────────

describe('doc cache location', () => {
  it('cloud mode: walks up to the project that owns .orbitmap/', () => {
    mkdirSync(join(project(), '.orbitmap'), { recursive: true });
    const nested = dir('project', 'packages', 'api', 'src');

    const cache = docCacheFor({ mode: 'cloud' }, nested);

    expect(cache).toEqual({
      dir: join(project(), '.orbitmap', 'docs'),
      managed: true,
      gitignoreRoot: project(),
    });
  });

  it('cloud mode: falls back to <cwd>/.orbitmap/docs when nothing is initialised', () => {
    const cache = docCacheFor({ mode: 'cloud' }, project());
    expect(cache.dir).toBe(join(project(), '.orbitmap', 'docs'));
    expect(cache.managed).toBe(true);
  });

  it('local mode: the workspace\'s own docs/ directory, which the CLI does not own', () => {
    const workspace = dir('elsewhere', 'ws');
    const cache = docCacheFor({ mode: 'local', workspacePath: workspace }, project());

    expect(cache.dir).toBe(join(workspace, 'docs'));
    expect(cache.managed).toBe(false);
    expect(cache.gitignoreRoot).toBeUndefined();
  });

  it('the in-project local workspace resolves to the very same path as the cloud cache', () => {
    const workspace = join(project(), '.orbitmap');
    mkdirSync(workspace, { recursive: true });

    expect(docCacheFor({ mode: 'local', workspacePath: workspace }, project()).dir).toBe(
      docCacheFor({ mode: 'cloud' }, project()).dir,
    );
  });

  it('resolveDocCache goes through the real ladder (workspace.yml marker ⇒ local)', async () => {
    const workspace = join(project(), '.orbitmap');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'workspace.yml'), 'schema_version: 2\n', 'utf-8');

    const cache = await resolveDocCache({ cwd: dir('project', 'src') });

    expect(cache).toEqual({ dir: join(workspace, 'docs'), managed: false });
  });
});

// ── Manifest + gitignore ─────────────────────────────────────────────────────

describe('manifest and gitignore follow the resolved cache', () => {
  it('writes the manifest into the resolved directory and reads it back', () => {
    const cache = docCacheFor({ mode: 'cloud' }, project());
    const manifest: Manifest = {
      spec: {
        doc_id: 'doc-1',
        version: 3,
        downloaded_at: '2026-07-30T10:00:00.000Z',
        last_accessed: '2026-07-30T10:00:00.000Z',
        size_bytes: 12,
        file: 'spec.md',
      },
    };

    writeManifest(cache, manifest);

    expect(existsSync(join(cache.dir, '.manifest.json'))).toBe(true);
    expect(readManifest(cache)).toEqual(manifest);
  });

  it('local mode has no manifest: reads are empty and writes are dropped', () => {
    const workspace = dir('ws');
    const cache = docCacheFor({ mode: 'local', workspacePath: workspace }, project());

    writeManifest(cache, {
      spec: {
        doc_id: 'doc-1',
        version: 1,
        downloaded_at: '2026-07-30T10:00:00.000Z',
        last_accessed: '2026-07-30T10:00:00.000Z',
        size_bytes: 1,
        file: 'spec.md',
      },
    });

    expect(existsSync(join(workspace, 'docs', '.manifest.json'))).toBe(false);
    expect(readManifest(cache)).toEqual({});
  });

  it('gitignores the cache in the project root that covers it, not in the cwd', () => {
    mkdirSync(join(project(), '.orbitmap'), { recursive: true });
    const nested = dir('project', 'packages', 'api');
    const cache = docCacheFor({ mode: 'cloud' }, nested);

    expect(ensureDocCacheGitignore(cache)).toEqual(['.orbitmap/docs/', '.orbitmap/link.json']);

    expect(readFileSync(join(project(), '.gitignore'), 'utf-8').split('\n')).toContain(
      '.orbitmap/docs/',
    );
    expect(existsSync(join(nested, '.gitignore'))).toBe(false);
    // Idempotent.
    expect(ensureDocCacheGitignore(cache)).toEqual([]);
  });

  it('never gitignores a local workspace — those documents are meant to be committed', () => {
    const workspace = join(project(), '.orbitmap');
    mkdirSync(workspace, { recursive: true });
    const cache = docCacheFor({ mode: 'local', workspacePath: workspace }, project());

    expect(ensureDocCacheGitignore(cache)).toEqual([]);
    expect(existsSync(join(project(), '.gitignore'))).toBe(false);
  });
});

// ── Download + cleanup ───────────────────────────────────────────────────────

/** Minimal adapter stub: only `getDocument` is ever reached from `downloadDocument`. */
function stubAdapter(doc: Record<string, unknown>): WorkspaceAdapter {
  return {
    getDocument: async () => ({ data: doc }),
  } as unknown as WorkspaceAdapter;
}

describe('downloadDocument', () => {
  it('cloud mode: writes the file, the manifest and the gitignore entries', async () => {
    mkdirSync(join(project(), '.orbitmap'), { recursive: true });
    const cache = docCacheFor({ mode: 'cloud' }, project());
    const client = stubAdapter({ id: 'doc-1', slug: 'spec', title: 'Spec', version: 2, content: '# Spec\n' });

    const result = await downloadDocument(client, 'spec', cache);

    expect(result).toMatchObject({ slug: 'spec', version: 2, cached: false });
    expect(result.filePath).toBe(join(cache.dir, 'spec.md'));
    expect(readFileSync(result.filePath, 'utf-8')).toBe('# Spec\n');
    expect(readManifest(cache)['spec']).toMatchObject({ doc_id: 'doc-1', version: 2, file: 'spec.md' });
    expect(readFileSync(join(project(), '.gitignore'), 'utf-8')).toContain('.orbitmap/docs/');

    // Same version again — served from the cache, not re-downloaded.
    expect((await downloadDocument(client, 'spec', cache)).cached).toBe(true);
  });

  it('local mode: returns the workspace file untouched and writes nothing', async () => {
    const workspace = dir('ws');
    const docsDir = dir('ws', 'docs');
    const file = join(docsDir, 'spec.md');
    const onDisk = '---\nid: doc-1\nslug: spec\nversion: 2\n---\n\n# Spec\n';
    writeFileSync(file, onDisk, 'utf-8');

    const cache = docCacheFor({ mode: 'local', workspacePath: workspace }, project());
    const client = stubAdapter({ id: 'doc-1', slug: 'spec', title: 'Spec', version: 2, content: '# Spec\n' });

    const result = await downloadDocument(client, 'spec', cache);

    expect(result).toEqual({ filePath: file, version: 2, cached: true, slug: 'spec' });
    // The frontmatter is still there — the body-only "download" did not overwrite it.
    expect(readFileSync(file, 'utf-8')).toBe(onDisk);
    expect(existsSync(join(docsDir, '.manifest.json'))).toBe(false);
  });
});

describe('downloadDocument — a files-mode document whose file name differs from its slug', () => {
  it('returns the file the adapter read, not a path rebuilt from the slug', async () => {
    const workspace = dir('ws');
    const file = join(dir('ws', 'docs'), 'renamed.md');
    writeFileSync(file, '---\nid: doc-1\nslug: spec\nversion: 2\n---\n\n# Spec\n', 'utf-8');

    const cache = docCacheFor({ mode: 'local', workspacePath: workspace }, project());
    const client = stubAdapter({ id: 'doc-1', slug: 'spec', title: 'Spec', version: 2, file_path: file });

    expect((await downloadDocument(client, 'spec', cache)).filePath).toBe(file);
  });
});

describe('cleanupCache', () => {
  function staleEntry(file: string) {
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    return {
      doc_id: 'doc-1',
      version: 1,
      downloaded_at: old,
      last_accessed: old,
      size_bytes: 4,
      file,
    };
  }

  it('cloud mode: removes stale entries the workspace no longer offers', () => {
    const cache = docCacheFor({ mode: 'cloud' }, project());
    mkdirSync(cache.dir, { recursive: true });
    writeFileSync(join(cache.dir, 'gone.md'), 'body', 'utf-8');
    writeManifest(cache, { gone: staleEntry('gone.md') });

    expect(cleanupCache(['still-here'], cache)).toEqual({ removed: ['gone'] });
    expect(existsSync(join(cache.dir, 'gone.md'))).toBe(false);
  });

  it('local mode: never deletes anything, even with a leftover manifest naming documents', () => {
    const workspace = dir('ws');
    const docsDir = dir('ws', 'docs');
    writeFileSync(join(docsDir, 'spec.md'), '---\nslug: spec\n---\n', 'utf-8');
    // A pre-v2 doc cache could have left this behind in exactly this directory.
    writeFileSync(
      join(docsDir, '.manifest.json'),
      JSON.stringify({ spec: staleEntry('spec.md') }),
      'utf-8',
    );

    const cache = docCacheFor({ mode: 'local', workspacePath: workspace }, project());

    expect(cleanupCache([], cache)).toEqual({ removed: [] });
    expect(existsSync(join(docsDir, 'spec.md'))).toBe(true);
  });
});

// ── Local schema v1 → v2 migration ───────────────────────────────────────────

describe('LocalStore.migrate (v1 → v2: documents/ → docs/)', () => {
  async function v1Workspace(): Promise<LocalStore> {
    const store = new LocalStore(join(project(), '.orbitmap'));
    await store.scaffold({ name: 'Demo', area: { name: 'App', slug: 'app' } });
    // Re-create the v1 layout; the scaffold writes the current one.
    const workspace = await store.readWorkspace();
    workspace.schema_version = 1;
    await store.writeWorkspace(workspace);
    rmSync(join(store.root, 'docs'), { recursive: true, force: true });
    mkdirSync(join(store.root, 'documents'), { recursive: true });
    return store;
  }

  function document(store: LocalStore, name: string, body: string): void {
    writeFileSync(join(store.root, 'documents', name), body, 'utf-8');
  }

  it('moves the documents, bumps the version and removes the old directory', async () => {
    const store = await v1Workspace();
    document(store, 'auth-spec.md', '---\nslug: auth-spec\n---\n\nbody\n');

    const result = await store.migrate();

    expect(result).toMatchObject({ migrated: true, from: 1, to: LOCAL_SCHEMA_VERSION, movedDocuments: 1 });
    expect(existsSync(join(store.root, 'documents'))).toBe(false);
    expect(readFileSync(join(store.root, 'docs', 'auth-spec.md'), 'utf-8')).toContain('slug: auth-spec');
    expect(schemaVersionOf(await store.readWorkspace())).toBe(LOCAL_SCHEMA_VERSION);
    expect((await store.listDocuments()).map((doc) => doc.frontmatter.slug)).toEqual(['auth-spec']);
  });

  it('drops a pre-v2 doc cache that already occupies docs/, keeping the real documents', async () => {
    const store = await v1Workspace();
    document(store, 'auth-spec.md', '---\nslug: auth-spec\nversion: 4\n---\n\nreal\n');

    // The old cloud cache wrote frontmatter-less copies into `<project>/.orbitmap/docs`.
    const cacheDir = join(store.root, 'docs');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'auth-spec.md'), 'cached body, no frontmatter\n', 'utf-8');
    writeFileSync(join(cacheDir, 'other-doc.md'), 'another cached body\n', 'utf-8');
    writeFileSync(
      join(cacheDir, '.manifest.json'),
      JSON.stringify({
        'auth-spec': { file: 'auth-spec.md' },
        'other-doc': { file: 'other-doc.md' },
      }),
      'utf-8',
    );

    await store.migrate();

    expect(existsSync(join(cacheDir, '.manifest.json'))).toBe(false);
    expect(existsSync(join(cacheDir, 'other-doc.md'))).toBe(false);
    expect(readFileSync(join(cacheDir, 'auth-spec.md'), 'utf-8')).toContain('real');
    // …and nothing in `docs/` is unreadable as a document any more.
    expect((await store.listDocuments()).map((doc) => doc.frontmatter.slug)).toEqual(['auth-spec']);
  });

  it('is idempotent and free on an up-to-date workspace', async () => {
    const store = new LocalStore(join(project(), '.orbitmap'));
    await store.scaffold({ name: 'Demo' });

    expect(await store.migrate()).toMatchObject({ migrated: false });
    expect(schemaVersionOf(await store.readWorkspace())).toBe(LOCAL_SCHEMA_VERSION);
  });

  it('runs from `scaffold`, so `orbitmap init` on an old workspace migrates it', async () => {
    const store = await v1Workspace();
    document(store, 'auth-spec.md', '---\nslug: auth-spec\n---\n\nbody\n');

    await store.scaffold({ name: 'Demo' });

    expect(existsSync(join(store.root, 'documents'))).toBe(false);
    expect(existsSync(join(store.root, 'docs', 'auth-spec.md'))).toBe(true);
    const raw = parseYaml(readFileSync(store.workspaceFile, 'utf-8')) as Record<string, unknown>;
    expect(raw['schema_version']).toBe(LOCAL_SCHEMA_VERSION);
  });
});

/** Guard against an accidental per-area layout: one flat directory, no subdirectories. */
describe('no per-area subdirectories', () => {
  it('every document of every area lands directly in docs/', async () => {
    const store = new LocalStore(join(project(), '.orbitmap'));
    await store.scaffold({ name: 'Demo', area: { name: 'App', slug: 'app' } });
    await store.scaffoldArea({ name: 'Api', slug: 'api' });

    const file = await store.writeDocument(
      { id: 'doc-1', slug: 'shared-spec', title: 'Shared', type: 'spec', version: 1, areas: ['app', 'api'] } as never,
      'body',
    );

    expect(store.documentLocation(file)).toBe(
      join(store.root, 'docs', 'shared-spec.md'),
    );
  });

  /**
   * `init` writes a bare `{"area": "<slug>"}` marker into every area directory. A walk-up
   * that stopped at the first `.orbitmap/` it met would make a docs command run from inside
   * an area produce a second copy under that area — exactly the per-area duplication the
   * global cache exists to prevent. The walk must climb past markers to the declaring
   * workspace root.
   */
  it('an area marker does not become the cache root — the workspace root does', () => {
    const root = project();
    mkdirSync(join(root, '.orbitmap'), { recursive: true });
    writeFileSync(
      join(root, '.orbitmap', 'config.json'),
      JSON.stringify({ mode: 'cloud', workspace: 'demo', areas: { cli: 'demo-cli' } }),
      'utf-8',
    );

    const area = dir('project', 'cli');
    mkdirSync(join(area, '.orbitmap'), { recursive: true });
    writeFileSync(
      join(area, '.orbitmap', 'config.json'),
      JSON.stringify({ area: 'demo-cli' }),
      'utf-8',
    );

    const fromArea = docCacheFor({ mode: 'cloud' }, area);
    expect(fromArea.dir).toBe(join(root, '.orbitmap', 'docs'));
    expect(fromArea.dir).toBe(docCacheFor({ mode: 'cloud' }, root).dir);
    // Deeper still, inside the area's own sources.
    expect(docCacheFor({ mode: 'cloud' }, dir('project', 'cli', 'src')).dir).toBe(
      join(root, '.orbitmap', 'docs'),
    );
  });

  it('a link.json-only marker still identifies the workspace root', () => {
    const root = project();
    mkdirSync(join(root, '.orbitmap'), { recursive: true });
    writeFileSync(
      join(root, '.orbitmap', 'link.json'),
      JSON.stringify({ areas: { 'demo-api': 'C:/elsewhere/api' } }),
      'utf-8',
    );

    const area = dir('project', 'cli');
    mkdirSync(join(area, '.orbitmap'), { recursive: true });
    writeFileSync(
      join(area, '.orbitmap', 'config.json'),
      JSON.stringify({ area: 'demo-cli' }),
      'utf-8',
    );

    expect(docCacheFor({ mode: 'cloud' }, area).dir).toBe(join(root, '.orbitmap', 'docs'));
  });

  it('an area directory with no workspace root above it still resolves to itself', () => {
    const area = dir('project', 'standalone');
    mkdirSync(join(area, '.orbitmap'), { recursive: true });
    writeFileSync(
      join(area, '.orbitmap', 'config.json'),
      JSON.stringify({ area: 'solo' }),
      'utf-8',
    );

    expect(docCacheFor({ mode: 'cloud' }, area).dir).toBe(join(area, '.orbitmap', 'docs'));
  });
});

/**
 * One workspace = one directory = one `.orbitmap`.
 *
 * The walk does not hunt for *a* `.orbitmap` that looks workspace-shaped; it reads the files
 * that exist to say where the workspace is. Two mistakes would break that: climbing past the
 * first declaring config (so the furthest ancestor wins — by construction not the owner), and
 * reading an out-of-tree area marker's `workspace` **identity** as a claim to be a workspace
 * **root**. Both end the same way: two directories holding `docs/` for one workspace, in a
 * flat `<slug>.md` namespace that silently overwrites.
 */
describe('workspace location comes from the files, not from the deepest walk', () => {
  /** `<root>/.orbitmap/<file>` with JSON `content`. */
  function orbitmapFile(at: string, file: string, content: unknown): void {
    mkdirSync(join(at, '.orbitmap'), { recursive: true });
    writeFileSync(join(at, '.orbitmap', file), JSON.stringify(content), 'utf-8');
  }

  function cacheDir(cwd: string): { dir: string } {
    return docCacheFor({ mode: 'cloud' }, cwd);
  }

  it('two workspaces side by side under a declaring ancestor keep their own docs', () => {
    // C:\Praca\.orbitmap (workspace "stary") over two real workspaces — the exact repro.
    const ancestor = dir('praca');
    orbitmapFile(ancestor, 'config.json', { workspace: 'stary', areas: {} });

    const a = dir('praca', 'firma-a');
    orbitmapFile(a, 'config.json', { workspace: 'firma-a', areas: { api: 'api' } });
    const b = dir('praca', 'firma-b');
    orbitmapFile(b, 'config.json', { workspace: 'firma-b', areas: { api: 'api' } });

    const aApi = dir('praca', 'firma-a', 'api');
    orbitmapFile(aApi, 'config.json', { area: 'api' });

    expect(cacheDir(aApi).dir).toBe(join(a, '.orbitmap', 'docs'));
    expect(cacheDir(b).dir).toBe(join(b, '.orbitmap', 'docs'));
    // And nothing of either lands in the ancestor's namespace.
    expect(cacheDir(aApi).dir).not.toBe(join(ancestor, '.orbitmap', 'docs'));
  });

  it('a workspace nested inside another resolves to the inner one', () => {
    const outer = dir('outer');
    orbitmapFile(outer, 'config.json', { workspace: 'outer', areas: { inner: 'inner' } });

    const inner = dir('outer', 'inner');
    orbitmapFile(inner, 'config.json', { workspace: 'inner', areas: { '.': 'solo' } });

    expect(cacheDir(dir('outer', 'inner', 'src')).dir).toBe(join(inner, '.orbitmap', 'docs'));
    expect(cacheDir(outer).dir).toBe(join(outer, '.orbitmap', 'docs'));
  });

  it('an out-of-tree area follows its link.json back-pointer to the workspace docs', () => {
    const ws = dir('workspace');
    orbitmapFile(ws, 'config.json', { workspace: 'demo', areas: { app: 'app' } });
    orbitmapFile(ws, 'link.json', { areas: { legacy: join(root, 'legacy') } });

    // The out-of-tree area: an identity marker plus the machine-local pointer home.
    const legacy = dir('legacy');
    orbitmapFile(legacy, 'config.json', { mode: 'cloud', area: 'legacy', workspace: 'demo' });
    orbitmapFile(legacy, 'link.json', { workspace: ws });

    expect(cacheDir(legacy).dir).toBe(join(ws, '.orbitmap', 'docs'));
    expect(cacheDir(dir('legacy', 'src')).dir).toBe(join(ws, '.orbitmap', 'docs'));
  });

  it('the back-pointer may name the .orbitmap directory itself (local-mode spelling)', () => {
    const ws = dir('workspace2');
    orbitmapFile(ws, 'config.json', { workspace: 'demo', areas: { app: 'app' } });

    const legacy = dir('legacy2');
    orbitmapFile(legacy, 'config.json', { area: 'legacy', workspace: 'demo' });
    orbitmapFile(legacy, 'link.json', { workspace: join(ws, '.orbitmap') });

    expect(cacheDir(legacy).dir).toBe(join(ws, '.orbitmap', 'docs'));
  });

  it('an out-of-tree marker naming a workspace is NOT a root of its own', () => {
    // Same directory as above, minus the back-pointer: naming the workspace it belongs to
    // must never be read as "I am that workspace's root" (that would make a second copy).
    const stray = dir('stray');
    orbitmapFile(stray, 'config.json', { mode: 'cloud', area: 'legacy', workspace: 'demo' });

    // Nothing above it declares a workspace, so it falls back to itself — but as the
    // *nearest* `.orbitmap`, not as a declared root, which is what the next case proves.
    const parent = dir('stray-parent');
    orbitmapFile(parent, 'config.json', { workspace: 'demo', areas: { child: 'child' } });
    const child = dir('stray-parent', 'child');
    orbitmapFile(child, 'config.json', { area: 'child', workspace: 'demo' });

    expect(cacheDir(stray).dir).toBe(join(stray, '.orbitmap', 'docs'));
    expect(cacheDir(child).dir).toBe(join(parent, '.orbitmap', 'docs'));
  });

  it('"areas": null does not make a directory a workspace root', () => {
    const ws = dir('nullws');
    orbitmapFile(ws, 'config.json', { workspace: 'demo', areas: { pkg: 'pkg' } });

    const pkg = dir('nullws', 'pkg');
    orbitmapFile(pkg, 'config.json', { areas: null });

    // `typeof null === 'object'` once made this rung claim the root.
    expect(cacheDir(pkg).dir).toBe(join(ws, '.orbitmap', 'docs'));
  });

  it('a link.json holding only a pointer is not a root either', () => {
    const ws = dir('ptrws');
    orbitmapFile(ws, 'config.json', { workspace: 'demo', areas: { pkg: 'pkg' } });

    const pkg = dir('ptrws', 'pkg');
    orbitmapFile(pkg, 'config.json', { area: 'pkg' });
    orbitmapFile(pkg, 'link.json', { workspace: ws });

    expect(cacheDir(pkg).dir).toBe(join(ws, '.orbitmap', 'docs'));
  });
});
