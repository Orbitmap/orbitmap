/**
 * No file paths cross the store interface (ADR 0005 decision 2).
 * The files store keeps a record's location privately; lifecycle methods own open/migrate.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore, locationOf } from '../src/adapters/local/store.js';
import type { WorkspaceStore } from '../src/adapters/local/workspace-store.js';
import type { FoundEntity } from '../src/adapters/local/types.js';

type Envelope = { data: Record<string, unknown> };

const INTERFACE_METHODS = [
  'appendWorkLog',
  'createArea',
  'createEntity',
  'deleteEntity',
  'documentLocation',
  'findAreaBySlug',
  'findDocumentBySlug',
  'findEntity',
  'listAreas',
  'listDocuments',
  'listEntities',
  'open',
  'readArea',
  'readWorkLog',
  'requireEntity',
  'transaction',
  'tryReadArea',
  'tryReadEntity',
  'writeDocument',
  'writeEntity',
];

let dir: string;
let ws: string;
let store: LocalStore;
let adapter: LocalAdapter;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-no-paths-'));
  ws = join(dir, 'workspace');
  store = new LocalStore(ws);
  await store.scaffold({ name: 'Paths', slug: 'paths', area: { name: 'Main', slug: 'main' } });
  adapter = new LocalAdapter({ workspacePath: ws, area: 'main' });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('WorkspaceStore has no file-system-shaped members', () => {
  it('lists exactly the allowed methods, none of them path-ish', () => {
    const source = readFileSync(
      new URL('../src/adapters/local/workspace-store.ts', import.meta.url),
      'utf8',
    );
    const body = source.slice(source.indexOf('export interface WorkspaceStore'));
    const names = [...new Set([...body.matchAll(/^  (\w+)[<(]/gm)].map((m) => m[1]!))].sort();
    expect(names).toEqual(INTERFACE_METHODS);
    for (const name of names) {
      expect(name).not.toMatch(/path|dir|root|file|lock|scaffold|migrate/i);
    }
    // LocalStore really implements every one of them.
    const asInterface: WorkspaceStore = store;
    for (const name of names) expect(typeof (asInterface as never)[name]).toBe('function');
  });

  it('records carry no enumerable path key', async () => {
    const task = await store.createEntity('task', (n) => ({
      frontmatter: { id: 'id-1', task_number: n, title: 'T', status: 'todo' } as never,
      content: { description: 'x' },
    }), { area: 'main' });
    const read = (await store.findEntity(task.frontmatter.task_number as string))!;
    for (const record of [task, read]) {
      expect(Object.keys(record)).not.toContain('path');
      expect(JSON.stringify(record)).not.toContain(ws);
      expect('path' in record).toBe(false);
    }
    expect(locationOf(read)).toBe(join(ws, 'inbox', 'tasks', `${read.frontmatter.task_number}.md`));

    await adapter.importDocument({ title: 'Doc', type: 'spec', content: '# Doc' });
    const doc = (await store.findDocumentBySlug('doc'))!;
    expect(Object.keys(doc).sort()).toEqual(['body', 'frontmatter']);
  });
});

describe('write-back through a copy', () => {
  it('a spread copy still writes (and moves) the original file', async () => {
    const intent = (
      (await adapter.createIntent({ name: 'Intent one', outcome: 'Out.' } as never)) as Envelope
    ).data.display_number as string;
    const created = (await adapter.createTask({ title: 'Move me', description: 'd' } as never)) as Envelope;
    const number = created.data.display_number as string;

    const original = (await store.findEntity(number))!;
    const from = locationOf(original);
    expect(from).toBe(join(ws, 'inbox', 'tasks', `${number}.md`));

    const copy: FoundEntity<'task'> = {
      ...(original as FoundEntity<'task'>),
      frontmatter: { ...(original.frontmatter as never), intent } as never,
      content: { description: 'edited through a copy' },
    };
    await store.writeEntity(copy);

    const to = join(ws, 'intents', intent, 'tasks', `${number}.md`);
    expect(locationOf(copy)).toBe(to);
    await expect(stat(from)).rejects.toThrow();
    expect(await readFile(to, 'utf8')).toContain('edited through a copy');

    // The copy keeps working after the move: a second write and a delete follow the new place.
    copy.content = { description: 'second' };
    await store.writeEntity(copy);
    expect(await readFile(to, 'utf8')).toContain('second');
    await store.deleteEntity({ ...copy });
    await expect(stat(to)).rejects.toThrow();
  });

  it('a record rebuilt without the hidden location is refused, not written somewhere', async () => {
    const created = (await adapter.createTask({ title: 'T', description: 'd' } as never)) as Envelope;
    const found = (await store.findEntity(created.data.display_number as string))!;
    const stripped = JSON.parse(JSON.stringify(found)) as FoundEntity;
    await expect(store.writeEntity(stripped)).rejects.toThrow(/no location/);
  });
});

describe('open()', () => {
  it('returns the workspace header of an existing workspace', async () => {
    const workspace = await store.open();
    expect(workspace.schema_version).toBeGreaterThan(0);
  });
});

describe('get-document in files mode', () => {
  it('still returns file_path on a full read, and only then', async () => {
    await adapter.importDocument({ title: 'Runbook', type: 'spec', content: '# Runbook\n\nbody' });
    const full = (await adapter.getDocument('runbook', 'file')) as Envelope;
    expect(full.data.file_path).toBe(join(ws, 'docs', 'runbook.md'));
    expect(full.data.content).toContain('body');
    const plain = (await adapter.getDocument('runbook')) as Envelope;
    expect(plain.data).not.toHaveProperty('file_path');
  });

  async function plant(file: string, frontmatter: string): Promise<void> {
    await mkdir(join(ws, 'docs'), { recursive: true });
    await writeFile(join(ws, 'docs', file), `---\n${frontmatter}\n---\n\nbody of ${file}\n`, 'utf8');
  }

  it('reports the file that was read when its name differs from the frontmatter slug', async () => {
    await plant('renamed.md', 'id: 11111111-1111-4111-8111-111111111111\nslug: original\ntitle: Renamed\nstatus: active\nversion: 1');
    const doc = (await adapter.getDocument('11111111-1111-4111-8111-111111111111', 'file')) as Envelope;
    expect(doc.data.file_path).toBe(join(ws, 'docs', 'renamed.md'));
  });

  it('reports the file of a document that has no slug', async () => {
    await plant('noslug.md', 'id: 22222222-2222-4222-8222-222222222222\ntitle: No slug\nstatus: active\nversion: 1');
    const doc = (await adapter.getDocument('22222222-2222-4222-8222-222222222222', 'file')) as Envelope;
    expect(doc.data.file_path).toBe(join(ws, 'docs', 'noslug.md'));
  });

  it('keeps the on-disk extension case of a document found by id', async () => {
    await plant('upper.MD', 'id: 33333333-3333-4333-8333-333333333333\nslug: upper\ntitle: Upper\nstatus: active\nversion: 1');
    const doc = (await adapter.getDocument('33333333-3333-4333-8333-333333333333', 'file')) as Envelope;
    expect(doc.data.file_path).toBe(join(ws, 'docs', 'upper.MD'));
  });

  it('a database-style document without a location omits file_path', async () => {
    expect(store.documentLocation({ frontmatter: {} as never, body: '' })).toBeUndefined();
  });
});
