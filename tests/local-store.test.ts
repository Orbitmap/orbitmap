import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OrbitMapAPIError } from '../src/errors.js';
import {
  LOCK_TIMEOUT,
  LocalStore,
  locationOf,
  formatEntityNumber,
  isEntityNumber,
  kindOfEntityNumber,
  nowIso,
  parseFrontmatter,
  serialiseFrontmatter,
  slugify,
  writeAtomic,
} from '../src/adapters/local/store.js';
import { LOCAL_SCHEMA_VERSION, TREE_LAYOUT_SCHEMA_VERSION } from '../src/adapters/local/types.js';
import type {
  DocumentRecord,
  IssueRecord,
  TaskRecord,
} from '../src/adapters/local/types.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST_STORE = join(REPO_ROOT, 'dist', 'adapters', 'local', 'store.js');

let dir: string;
let store: LocalStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-store-'));
  store = new LocalStore(join(dir, 'workspace'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function taskRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = nowIso();
  return {
    id: '00000000-0000-4000-8000-000000000001',
    task_number: 'TS-000001',
    title: 'Sample task',
    status: 'todo',
    priority: 'medium',
    parent_task: null,
    intent: null,
    mission: null,
    mission_position: null,
    orbit: null,
    assigned_agent: null,
    assigned_user: null,
    branch_name: null,
    delivery_status: null,
    estimated_effort: null,
    sort_order: 0,
    depends_on: [],
    related: [],
    agent_instructions: null,
    created_by: 'agent:local-agent',
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

async function scaffold(): Promise<void> {
  await store.scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'My App', slug: 'my-app' },
  });
}

// ── Frontmatter round trip ──────────────────────────────────────────────────

describe('frontmatter round trip', () => {
  it('preserves unknown keys through read → modify → write', async () => {
    await scaffold();
    const path = store.entityPath('task', 'TS-000001');
    const original = [
      '---',
      'id: 7b1f0000-0000-4000-8000-000000000000',
      'task_number: TS-000001',
      'title: Refactor auth middleware',
      'area: my-app',
      'status: todo',
      'future_field: kept',
      'nested_unknown:',
      '  a: 1',
      '  b: [x, y]',
      'agent_instructions: |',
      '  Use the existing middleware test harness.',
      '---',
      '',
      '## Description',
      '',
      'Body text stays put.',
      '',
    ].join('\n');
    await writeFile(path, original, 'utf8');

    const file = await store.readEntity('task', 'TS-000001', { area: 'my-app' });
    expect(file.frontmatter.future_field).toBe('kept');
    expect(file.frontmatter.nested_unknown).toEqual({ a: 1, b: ['x', 'y'] });
    expect(file.frontmatter.agent_instructions).toBe(
      'Use the existing middleware test harness.\n',
    );

    file.frontmatter.status = 'in_progress';
    await store.writeEntity(file);

    const reread = await store.readEntity('task', 'TS-000001', { area: 'my-app' });
    expect(reread.frontmatter.status).toBe('in_progress');
    expect(reread.frontmatter.future_field).toBe('kept');
    expect(reread.frontmatter.nested_unknown).toEqual({ a: 1, b: ['x', 'y'] });
    expect(reread.content.description).toBe('Body text stays put.');
  });

  it('is byte-stable on a second serialise', () => {
    const raw = serialiseFrontmatter(
      { a: 1, b: null, c: ['x'], d: 'multi\nline\n' },
      '## Description\n\nHello.',
    );
    const parsed = parseFrontmatter(raw);
    expect(serialiseFrontmatter(parsed.frontmatter, parsed.body)).toBe(raw);
  });

  it('handles CRLF files and an empty body', () => {
    const parsed = parseFrontmatter('---\r\ntitle: x\r\n---\r\n');
    expect(parsed.frontmatter).toEqual({ title: 'x' });
    expect(parsed.body).toBe('');
  });

  it('rejects a file without frontmatter', () => {
    expect(() => parseFrontmatter('# Just markdown\n')).toThrowError(OrbitMapAPIError);
  });
});

// ── Scaffold ────────────────────────────────────────────────────────────────

describe('scaffold', () => {
  it('creates the full layout, workspace.yml and area.yml', async () => {
    const workspace = await store.scaffold({
      name: 'My Orbit',
      area: { name: 'My App' },
    });

    expect(workspace.slug).toBe('my-orbit');
    expect(workspace.schema_version).toBe(TREE_LAYOUT_SCHEMA_VERSION);
    expect(workspace.counters).toBeUndefined();

    for (const sub of ['missions', 'intents', 'ideas', 'docs', 'inbox/tasks', 'inbox/issues', 'vibes', 'areas']) {
      expect(existsSync(join(store.root, sub))).toBe(true);
    }
    // The area folder holds only area.yml (v3: the area is a record field).
    expect(await readdir(store.areaDir('my-app'))).toEqual(['area.yml']);
    expect(existsSync(join(store.root, 'logs'))).toBe(false);
    expect(existsSync(join(store.root, 'issues'))).toBe(false);
    expect(existsSync(store.workspaceFile)).toBe(true);
    expect(existsSync(store.areaFile('my-app'))).toBe(true);

    const yml = await readFile(store.workspaceFile, 'utf8');
    expect(yml).toContain(`schema_version: ${TREE_LAYOUT_SCHEMA_VERSION}`);
    expect(yml).not.toContain('---');
    expect(yml).not.toContain('counters');

    const area = await store.readArea('my-app');
    expect(area.default_branch).toBe('main');
    expect(area.git_url).toBeNull();
  });

  it('pins the first area as the workspace default_area', async () => {
    const workspace = await store.scaffold({ name: 'My Orbit', area: { name: 'My App' } });
    expect(workspace.default_area).toBe('my-app');
    expect(await readFile(store.workspaceFile, 'utf8')).toContain('default_area: my-app');
  });

  it('omits default_area when the workspace is scaffolded without an area', async () => {
    const workspace = await store.scaffold({ name: 'My Orbit' });
    expect(workspace.default_area).toBeUndefined();
  });

  it('fills in a missing default_area on re-scaffold but never clobbers one', async () => {
    // A workspace written by a CLI that predates the key.
    await store.scaffold({ name: 'My Orbit', area: { name: 'My App' } });
    const legacy = await store.readWorkspace();
    delete legacy.default_area;
    await store.writeWorkspace(legacy);

    await store.scaffold({ name: 'My Orbit', area: { name: 'Other', slug: 'other' } });
    expect((await store.readWorkspace()).default_area).toBe('other');

    await store.scaffold({ name: 'My Orbit', area: { name: 'Third', slug: 'third' } });
    expect((await store.readWorkspace()).default_area).toBe('other');
  });

  it('is idempotent and leaves a legacy counters block alone', async () => {
    await scaffold();
    const legacy = await store.readWorkspace();
    legacy.counters = { task: 7, issue: 0, idea: 0, vibe: 0, intent: 0, mission: 0 };
    await store.writeWorkspace(legacy);
    await store.scaffold({ name: 'My Orbit', area: { name: 'My App', slug: 'my-app' } });
    const workspace = await store.readWorkspace();
    expect(workspace.counters?.task).toBe(7);
  });

  it('reports a missing workspace with WORKSPACE_NOT_FOUND', async () => {
    await expect(store.readWorkspace()).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_FOUND',
    });
  });
});

// ── Counters ────────────────────────────────────────────────────────────────

describe('entity numbers', () => {
  it('formats a kind and a code as a prefixed display number', () => {
    expect(formatEntityNumber('task', 'ggg888')).toBe('TS-ggg888');
    expect(formatEntityNumber('mission', '000010')).toBe('MS-000010');
    expect(kindOfEntityNumber('IN-0000zz')).toBe('intent');
    expect(kindOfEntityNumber('not-a-number')).toBeUndefined();
    expect(isEntityNumber('VB-000003')).toBe(true);
  });

  it('mints random codes and writes no counter', async () => {
    await scaffold();
    const numbers = [
      await store.nextEntityNumber('task'),
      await store.nextEntityNumber('task'),
      await store.nextEntityNumber('task'),
    ];
    for (const number of numbers) expect(number).toMatch(/^TS-[a-hj-km-np-z2-9]{6}$/);
    expect(new Set(numbers).size).toBe(3);
    expect((await store.readWorkspace()).counters).toBeUndefined();
    expect(await store.nextEntityNumber('issue')).toMatch(/^IS-[a-hj-km-np-z2-9]{6}$/);
  });

  it('yields distinct numbers for concurrent in-process creates', async () => {
    await scaffold();
    const created = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        store.createEntity(
          'task',
          (entityNumber) => ({
            frontmatter: taskRecord({ task_number: entityNumber, title: `T${i}` }),
            content: { description: `Task ${i}` },
          }),
          { area: 'my-app' },
        ),
      ),
    );

    const numbers = created.map((file) => file.frontmatter.task_number);
    expect(new Set(numbers).size).toBe(12);
    expect((await store.readWorkspace()).counters).toBeUndefined();

    const files = await readdir(join(store.root, 'inbox', 'tasks'));
    expect(files.filter((n) => n.endsWith('.md'))).toHaveLength(12);
    expect(files.filter((n) => n.endsWith('.tmp'))).toHaveLength(0);
  });

  const crossProcess = existsSync(DIST_STORE) ? it : it.skip;
  crossProcess(
    'yields distinct numbers for concurrent creates from separate processes',
    async () => {
      await scaffold();
      const script = join(dir, 'create.mjs');
      await writeFile(
        script,
        [
          `import { LocalStore } from ${JSON.stringify(pathToUrl(DIST_STORE))};`,
          'const store = new LocalStore(process.argv[2]);',
          "const file = await store.createEntity('task', (n) => ({",
          '  frontmatter: { id: n, task_number: n, title: n },',
          "  content: { description: null },",
          "}), { area: 'my-app' });",
          'process.stdout.write(file.frontmatter.task_number);',
        ].join('\n'),
        'utf8',
      );

      const results = await Promise.all(
        Array.from({ length: 4 }, () => runNode(script, store.root)),
      );
      expect(new Set(results).size).toBe(4);
      expect((await store.readWorkspace()).counters).toBeUndefined();
    },
    30_000,
  );
});

// ── Locking ─────────────────────────────────────────────────────────────────

describe('advisory lock', () => {
  it('retries then fails with a clear error', async () => {
    await scaffold();
    await writeFile(store.lockFile, 'someone-else\n', 'utf8');

    const locked = new LocalStore(store.root, {
      lockRetries: 3,
      lockRetryDelayMs: 20,
    });
    const started = Date.now();
    const error = await locked
      .withLock(async () => 'never')
      .then(
        () => undefined,
        (err: unknown) => err as OrbitMapAPIError,
      );

    expect(error).toBeInstanceOf(OrbitMapAPIError);
    expect(error?.code).toBe(LOCK_TIMEOUT);
    expect(error?.status).toBe(409);
    expect(error?.message).toContain('locked by another process');
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    // The foreign lock is left alone.
    expect(existsSync(store.lockFile)).toBe(true);
  });

  it('releases the lock even when the operation throws', async () => {
    await scaffold();
    await expect(
      store.withLock(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(existsSync(store.lockFile)).toBe(false);
  });

  it('is reentrant', async () => {
    await scaffold();
    const result = await store.withLock(async () =>
      store.withLock(async () => store.nextEntityNumber('idea')),
    );
    expect(result).toMatch(/^ID-[a-hj-km-np-z2-9]{6}$/);
    expect(existsSync(store.lockFile)).toBe(false);
  });
});

// ── Atomic writes ───────────────────────────────────────────────────────────

describe('atomic writes', () => {
  it('leaves no .tmp file behind when the write fails', async () => {
    const target = join(dir, 'out', 'blocked.md');
    await mkdir(target, { recursive: true }); // target path is a directory → rename fails

    await expect(writeAtomic(target, 'hello')).rejects.toMatchObject({
      code: 'LOCAL_STORE_ERROR',
    });

    const entries = await readdir(join(dir, 'out'));
    expect(entries.filter((name) => name.endsWith('.tmp'))).toHaveLength(0);
  });

  it('replaces an existing file and creates missing directories', async () => {
    const target = join(dir, 'nested', 'deep', 'file.md');
    await writeAtomic(target, 'first');
    await writeAtomic(target, 'second');
    expect(await readFile(target, 'utf8')).toBe('second');
    const entries = await readdir(join(dir, 'nested', 'deep'));
    expect(entries).toEqual(['file.md']);
  });
});

// ── Lookups ─────────────────────────────────────────────────────────────────

describe('lookups', () => {
  it('finds entities by number and by uuid, across scopes', async () => {
    await scaffold();
    await store.scaffoldArea({ name: 'Other', slug: 'other' });

    const task = await store.createEntity(
      'task',
      (n) => ({
        frontmatter: taskRecord({
          task_number: n,
          id: 'aaaaaaaa-0000-4000-8000-000000000001',
        }),
        content: { description: 'first' },
      }),
      { area: 'other' },
    );
    const areaIssue = await store.createEntity(
      'issue',
      (n) => ({
        frontmatter: issueRecord(n, 'my-app'),
        content: { description: 'in area' },
      }),
      { area: 'my-app' },
    );
    const workspaceIssue = await store.createEntity('issue', (n) => ({
      frontmatter: issueRecord(n, null),
      content: { description: 'no area' },
    }));

    // By number, without knowing the scope.
    const byNumber = await store.findEntity(task.frontmatter.task_number);
    expect(byNumber?.kind).toBe('task');
    expect(byNumber?.area).toBe('other');
    expect(byNumber?.content).toEqual({ description: 'first' });

    // Case-insensitive prefix.
    expect(
      locationOf((await store.findEntity(task.frontmatter.task_number.toLowerCase()))!),
    ).toBe(locationOf(task));

    // By uuid.
    const byUuid = await store.findEntity('aaaaaaaa-0000-4000-8000-000000000001');
    expect(byUuid?.frontmatter.id).toBe('aaaaaaaa-0000-4000-8000-000000000001');

    // Issues resolve in both placements.
    expect((await store.findEntity(areaIssue.frontmatter.issue_number))?.area).toBe(
      'my-app',
    );
    expect((await store.findEntity(workspaceIssue.frontmatter.issue_number))?.area).toBe(
      null,
    );

    expect(await store.findEntity('TS-zzzzzz')).toBeUndefined();
    await expect(store.requireEntity('TS-zzzzzz')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('lists entities per scope', async () => {
    await scaffold();
    await store.scaffoldArea({ name: 'Other', slug: 'other' });
    for (const area of ['my-app', 'my-app', 'other']) {
      await store.createEntity(
        'task',
        (n) => ({ frontmatter: taskRecord({ task_number: n }), content: { description: null } }),
        { area },
      );
    }
    await store.createEntity('issue', (n) => ({ frontmatter: issueRecord(n, null), content: { description: null, resolution: null } }));
    await store.createEntity(
      'issue',
      (n) => ({ frontmatter: issueRecord(n, 'other'), content: { description: null, resolution: null } }),
      { area: 'other' },
    );
    await store.createEntity('mission', (n) => ({
      frontmatter: {
        id: n,
        mission_number: n,
        name: 'M',
        status: 'new',
        outcome: null,
        start_date: null,
        end_date: null,
        sort_order: 0,
        created_by: 'agent:local-agent',
        created_at: nowIso(),
        updated_at: nowIso(),
      },
      content: { description: null },
    }));

    expect(await store.listEntities('task', { area: 'my-app' })).toHaveLength(2);
    expect(await store.listEntities('task', { area: 'other' })).toHaveLength(1);
    expect(await store.listEntities('task')).toHaveLength(3);
    expect(await store.listEntities('issue')).toHaveLength(2);
    expect(await store.listEntities('issue', { area: 'other' })).toHaveLength(1);
    expect(await store.listEntities('mission')).toHaveLength(1);

    // Sorted by entity number.
    const numbers = (await store.listEntities('task')).map(
      (t) => t.frontmatter.task_number,
    );
    expect(numbers).toEqual([...numbers].sort());
  });

  it('finds areas by slug and returns them all', async () => {
    await scaffold();
    await store.scaffoldArea({ name: 'Other Area' });
    expect((await store.findAreaBySlug('my-app'))?.name).toBe('My App');
    expect(await store.findAreaBySlug('nope')).toBeUndefined();
    expect((await store.listAreas()).map((a) => a.slug)).toEqual(['my-app', 'other-area']);
    await expect(store.readArea('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('finds documents by slug', async () => {
    await scaffold();
    const record: DocumentRecord = {
      id: 'dddddddd-0000-4000-8000-000000000001',
      title: 'Architecture',
      slug: 'architecture',
      type: 'architecture',
      version: 1,
      status: 'published',
      context: 'Read when changing the adapter layer.',
      source_path: null,
      created_by: 'agent:local-agent',
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    await store.writeDocument(record, '# Architecture\n\n## Adapters\n\nText.');

    const found = await store.findDocumentBySlug('architecture');
    expect(found?.frontmatter.version).toBe(1);
    expect(found?.body).toContain('## Adapters');
    expect(store.documentLocation(found!)).toBe(store.documentPath('architecture'));
    expect(await store.findDocumentBySlug('missing')).toBeUndefined();
    expect((await store.listDocuments()).map((d) => d.frontmatter.slug)).toEqual([
      'architecture',
    ]);
    await expect(store.readDocument('missing')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('slugifies names for defaults', () => {
    expect(slugify('My App')).toBe('my-app');
    expect(slugify('Moja Orbita – wersja 2')).toBe('moja-orbita-wersja-2');
    expect(slugify('!!!')).toBe('workspace');
  });
});

// ── Helpers ─────────────────────────────────────────────────────────────────

function issueRecord(entityNumber: string, area: string | null): IssueRecord {
  const now = nowIso();
  return {
    id: `id-${entityNumber}`,
    issue_number: entityNumber,
    title: 'Something broke',
    status: 'open',
    severity: 'medium',
    area,
    intent: null,
    mission: null,
    mission_position: null,
    related_task: null,
    resolved_task: null,
    assigned_agent: null,
    assigned_user: null,
    reported_by: 'agent:local-agent',
    resolved_by: null,
    created_at: now,
    updated_at: now,
  };
}

function pathToUrl(path: string): string {
  return pathToFileURL(resolve(path)).href;
}

function runNode(script: string, workspace: string): Promise<string> {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [script, workspace], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      err += String(chunk);
    });
    child.on('error', rej);
    child.on('close', (code) => {
      if (code === 0) res(out.trim());
      else rej(new Error(`child exited ${code}: ${err}`));
    });
  });
}
