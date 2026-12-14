/**
 * An entity's long text is typed `content` fields, and the files store is
 * the only place that knows the Markdown layout. Per kind: create -> read content -> update
 * content -> the exact bytes on disk; a hand-edited file written back with unchanged content
 * keeps its bytes; a file lacking a section reads that field as null.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalStore, locationOf } from '../src/adapters/local/store.js';
import type { EntityKind, FoundEntity } from '../src/adapters/local/types.js';

let root: string;
let store: LocalStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orbitmap-store-content-'));
  store = new LocalStore(join(root, 'workspace'));
  await store.scaffold({ name: 'Content', slug: 'content', area: { name: 'Main', slug: 'main' } });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const NOW = '2026-01-02T03:04:05.000Z';

/** A minimal frontmatter for `kind`; the store only needs the number and the area. */
function record(kind: EntityKind, n: string): never {
  const base = { id: n, created_at: NOW, updated_at: NOW };
  const rec: Record<string, unknown> = {
    task: { ...base, task_number: n, title: 'T', area: 'main', status: 'todo' },
    issue: { ...base, issue_number: n, title: 'I', area: 'main', status: 'open' },
    intent: { ...base, intent_number: n, name: 'N', status: 'new' },
    mission: { ...base, mission_number: n, name: 'M', status: 'new' },
    idea: { ...base, idea_number: n, title: 'D', areas: [], status: 'pending' },
    vibe: { ...base, vibe_number: n, area: 'main', type: 'note' },
  }[kind] as Record<string, unknown>;
  return rec as never;
}

async function create<K extends EntityKind>(kind: K, content: FoundEntity<K>['content']) {
  return store.createEntity(kind, (n) => ({ frontmatter: record(kind, n), content }), {
    area: 'main',
  });
}

/** Everything after the closing `---` line of the file. */
async function bodyOf(file: FoundEntity): Promise<string> {
  const raw = await readFile(locationOf(file), 'utf8');
  return raw.slice(raw.indexOf('\n---\n', 4) + 5);
}

const WORK_LOG = '## Work Log\n\n<!-- Append-only. Written by `orbitmap log` only. One entry per call. -->\n';

describe('content fields per kind', () => {
  it('task: description, with the empty work-log section attached', async () => {
    const file = await create('task', { description: '  Do it.  ' });
    expect(file.content).toEqual({ description: 'Do it.' });
    expect(await bodyOf(file)).toBe(`\n## Description\n\nDo it.\n\n${WORK_LOG}`);

    const read = await store.readEntity('task', file.frontmatter.task_number);
    expect(read.content).toEqual({ description: 'Do it.' });
    read.content.description = 'Do it better.';
    await store.writeEntity(read);
    expect(await bodyOf(read)).toBe(`\n## Description\n\nDo it better.\n\n${WORK_LOG}`);

    read.content.description = null;
    await store.writeEntity(read);
    expect(await bodyOf(read)).toBe(`\n## Description\n\n\n\n${WORK_LOG}`);
    expect((await store.readEntity('task', file.frontmatter.task_number)).content).toEqual({
      description: null,
    });
  });

  it('issue: description and resolution sections', async () => {
    const file = await create('issue', { description: 'Broken.', resolution: null });
    expect(await bodyOf(file)).toBe('\n## Description\n\nBroken.\n');

    const read = await store.readEntity('issue', file.frontmatter.issue_number);
    expect(read.content).toEqual({ description: 'Broken.', resolution: null });
    read.content.resolution = 'Fixed it.';
    await store.writeEntity(read);
    expect(await bodyOf(read)).toBe('\n## Description\n\nBroken.\n\n## Resolution\n\nFixed it.\n');
    expect((await store.readEntity('issue', file.frontmatter.issue_number)).content).toEqual({
      description: 'Broken.',
      resolution: 'Fixed it.',
    });

    read.content.description = 'Still broken.';
    read.content.resolution = null;
    await store.writeEntity(read);
    expect(await bodyOf(read)).toBe('\n## Description\n\nStill broken.\n');
  });

  it('intent: the body is the outcome', async () => {
    const file = await create('intent', { outcome: 'Ship it.' });
    expect(await bodyOf(file)).toBe('\nShip it.\n');
    const read = await store.readEntity('intent', file.frontmatter.intent_number);
    expect(read.content).toEqual({ outcome: 'Ship it.' });
    read.content.outcome = '1. one\n2. two';
    await store.writeEntity(read);
    expect(await bodyOf(read)).toBe('\n1. one\n2. two\n');
  });

  it('mission: the body is the description; empty reads as null', async () => {
    const file = await create('mission', { description: null });
    expect(await bodyOf(file)).toBe('');
    expect(file.content).toEqual({ description: null });
    const read = await store.readEntity('mission', file.frontmatter.mission_number);
    read.content.description = 'Why.';
    await store.writeEntity(read);
    expect(await bodyOf(read)).toBe('\nWhy.\n');
  });

  it.each(['idea', 'vibe'] as const)('%s: the body is the content', async (kind) => {
    const file = await create(kind, { content: 'Raw thought.' });
    expect(await bodyOf(file)).toBe('\nRaw thought.\n');
    const number = String((file.frontmatter as Record<string, unknown>)[`${kind}_number`]);
    const read = await store.readEntity(kind, number);
    expect(read.content).toEqual({ content: 'Raw thought.' });
    read.content.content = 'Second thought.';
    await store.writeEntity(read);
    expect(await bodyOf(read)).toBe('\nSecond thought.\n');
  });
});

describe('hand-edited and old-style files', () => {
  it('writes unchanged content back byte for byte, odd spacing included', async () => {
    const file = await create('issue', { description: 'Broken.', resolution: 'Fixed.' });
    const raw = (await readFile(locationOf(file), 'utf8')).replace(
      '## Description\n\nBroken.\n\n## Resolution\n\nFixed.',
      '##   description\n\n\n  Broken.\n\n\n\n## RESOLUTION\nFixed.',
    );
    await writeFile(locationOf(file), raw);

    const read = await store.readEntity('issue', file.frontmatter.issue_number);
    // Today's parser keeps the indentation of the first line.
    expect(read.content).toEqual({ description: '  Broken.', resolution: 'Fixed.' });
    read.frontmatter.title = 'Renamed';
    await store.writeEntity(read);
    const after = await readFile(locationOf(file), 'utf8');
    expect(after).toBe(raw.replace('title: I', 'title: Renamed'));
  });

  it('keeps a task work log and its spacing when only the description changes', async () => {
    const file = await create('task', { description: 'Do it.' });
    await store.appendWorkLog({ kind: 'task', ref: file.frontmatter.task_number }, [
      { created_at: NOW, type: 'note', author: 'agent:local-agent', content: 'Entry.' },
    ]);
    const read = await store.readEntity('task', file.frontmatter.task_number);
    read.content.description = 'Changed.';
    await store.writeEntity(read);
    expect(await bodyOf(read)).toBe(
      `\n## Description\n\nChanged.\n\n${WORK_LOG}\n### ${NOW} · note · agent:local-agent\n\nEntry.\n`,
    );
  });

  it('reads a section that is missing from an old file as null', async () => {
    const file = await create('issue', { description: 'Broken.', resolution: null });
    const raw = await readFile(locationOf(file), 'utf8');
    await writeFile(locationOf(file), raw.replace('## Description\n\nBroken.\n', 'Just free text.\n'));
    const read = await store.readEntity('issue', file.frontmatter.issue_number);
    // a body without headings is the description (its text must survive a later rewrite)
    expect(read.content).toEqual({ description: 'Just free text.', resolution: null });

    const task = await create('task', { description: 'x' });
    const taskRaw = await readFile(locationOf(task), 'utf8');
    await writeFile(locationOf(task), taskRaw.replace('## Description\n\nx\n\n', ''));
    expect((await store.readEntity('task', task.frontmatter.task_number)).content).toEqual({
      description: null,
    });
  });

  it('lists entities with content', async () => {
    await create('mission', { description: 'A.' });
    await create('mission', { description: null });
    const contents = (await store.listEntities('mission')).map((f) => f.content.description).sort();
    expect(contents).toEqual(['A.', null]);
  });
});
