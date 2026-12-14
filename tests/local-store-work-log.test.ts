/**
 * The store's record-level work-log API: `readWorkLog` / `appendWorkLog` hide how a
 * log is stored — `<DISPLAY>.log.md` beside an intent/mission/issue, the `## Work Log` section
 * of a task file — and a task record read by entity code never carries its log.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore, locationOf } from '../src/adapters/local/store.js';
import { type WorkLogEntry } from '../src/adapters/local/shapes.js';

type Envelope = { data: Record<string, unknown> };

let root: string;
let store: LocalStore;
let adapter: LocalAdapter;
const N = { intent: '', mission: '', issue: '', task: '' };

const entry = (content: string, extra: Partial<WorkLogEntry> = {}): WorkLogEntry => ({
  created_at: '2026-01-02T03:04:05.000Z',
  type: 'note',
  author: 'agent:local-agent',
  content,
  ...extra,
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orbitmap-store-log-'));
  const path = join(root, 'workspace');
  store = new LocalStore(path);
  await store.scaffold({ name: 'Logs', slug: 'logs', area: { name: 'Main', slug: 'main' } });
  adapter = new LocalAdapter({ workspacePath: path, area: 'main' });
  const number = (response: unknown, key = 'display_number'): string =>
    (response as Envelope).data[key] as string;
  N.mission = number(await adapter.createMission({ name: 'Mission one', outcome: 'Ship it.' } as never));
  N.intent = number(await adapter.createIntent({ name: 'Intent one', outcome: 'Outcome.' } as never));
  N.issue = number(await adapter.registerIssue({ title: 'Issue one', description: 'Broken.' } as never));
  N.task = number(await adapter.createTask({ title: 'Task one', description: 'Do it.' } as never));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('readWorkLog / appendWorkLog', () => {
  it.each(['task', 'intent', 'mission', 'issue'] as const)('appends and reads for a %s', async (kind) => {
    const target = { kind, ref: N[kind] };
    expect(await store.readWorkLog(target)).toEqual([]);

    expect(await store.appendWorkLog(target, [entry('First real entry.')])).toBe(1);
    expect(
      await store.appendWorkLog(target, [
        entry('Second real entry.', { type: 'decision', metadata: { why: 'because' } }),
      ]),
    ).toBe(2);

    const entries = await store.readWorkLog(target);
    expect(entries.map((e) => e.content)).toEqual(['First real entry.', 'Second real entry.']);
    expect(entries[1]).toMatchObject({ type: 'decision', metadata: { why: 'because' } });
  });

  it('reads [] for an unknown target and refuses to append to an unknown task', async () => {
    expect(await store.readWorkLog({ kind: 'task', ref: 'TS-zzzzzz' })).toEqual([]);
    expect(await store.readWorkLog({ kind: 'intent', ref: 'IN-zzzzzz' })).toEqual([]);
    await expect(store.appendWorkLog({ kind: 'task', ref: 'TS-zzzzzz' }, [entry('x')])).rejects.toMatchObject({
      status: 404,
    });
  });

  it('runs the callback form against the current entries and returns its result', async () => {
    const target = { kind: 'task', ref: N.task } as const;
    await store.appendWorkLog(target, [entry('Already there.')]);
    const seen: number[] = [];
    const result = await store.appendWorkLog(target, (current) => {
      seen.push(current.length);
      return { entries: [entry('Next one.')], result: `log-${current.length + 1}` };
    });
    expect(seen).toEqual([1]);
    expect(result).toBe('log-2');
  });

  it('keeps a log entry appended after a task record was read', async () => {
    const target = { kind: 'task', ref: N.task } as const;
    const stale = await store.readEntity('task', N.task);
    expect(stale.content).toEqual({ description: 'Do it.' });

    await store.appendWorkLog(target, [entry('Appended in between.')]);
    stale.frontmatter.title = 'Renamed from a stale copy';
    await store.writeEntity(stale);

    expect((await store.readWorkLog(target)).map((e) => e.content)).toEqual(['Appended in between.']);
    expect((await store.readEntity('task', N.task)).frontmatter.title).toBe('Renamed from a stale copy');
  });
});

describe('on-disk format', () => {
  it('writes a new task with an empty work-log section and appends byte-identically', async () => {
    const path = locationOf(await store.readEntity('task', N.task));
    expect(await readFile(path, 'utf8')).toMatch(
      /\n---\n\n## Description\n\nDo it\.\n\n## Work Log\n\n<!-- Append-only\. Written by `orbitmap log` only\. One entry per call\. -->\n$/,
    );

    await store.appendWorkLog({ kind: 'task', ref: N.task }, [
      entry('Wrote the thing.', { type: 'code_change', metadata: { files: 2 } }),
    ]);
    const raw = await readFile(path, 'utf8');
    expect(raw.endsWith(
      '## Work Log\n\n<!-- Append-only. Written by `orbitmap log` only. One entry per call. -->\n\n' +
        '### 2026-01-02T03:04:05.000Z · code_change · agent:local-agent\n\nWrote the thing.\n' +
        '<!-- orbitmap:metadata {"files":2} -->\n',
    )).toBe(true);
    expect(raw).toContain('## Description\n\nDo it.\n\n## Work Log');
  });

  it('keeps hand-edited spacing before the work log when the description is unchanged', async () => {
    const path = locationOf(await store.readEntity('task', N.task));
    const handEdited = (await readFile(path, 'utf8')).replace('Do it.\n\n## Work Log', 'Do it.\n## Work Log');
    await writeFile(path, handEdited);

    const file = await store.readEntity('task', N.task);
    file.frontmatter.title = 'Renamed';
    await store.writeEntity(file);
    expect(await readFile(path, 'utf8')).toContain('Do it.\n## Work Log');

    const edited = await store.readEntity('task', N.task);
    edited.content.description = 'Do it better.';
    await store.writeEntity(edited);
    expect(await readFile(path, 'utf8')).toContain('## Description\n\nDo it better.\n\n## Work Log');
  });

  it('returns a created task body that writes back without changing a byte', async () => {
    const template = (await store.readEntity('task', N.task)).frontmatter;
    const created = await store.createEntity(
      'task',
      (number) => ({
        frontmatter: { ...template, id: 'empty-description-task', task_number: `TS-${number}` } as never,
        content: { description: null },
      }),
      { area: 'main' },
    );
    const before = await readFile(locationOf(created), 'utf8');
    await store.writeEntity(created);
    expect(await readFile(locationOf(created), 'utf8')).toBe(before);
  });

  it('writes an intent log as <DISPLAY>.log.md: heading, note, entries', async () => {
    await store.appendWorkLog({ kind: 'intent', ref: N.intent }, [entry('Intent entry.')]);
    const raw = await readFile(await store.workLogPath(N.intent), 'utf8');
    expect(raw).toBe(
      '## Work Log\n\n<!-- Append-only. Written by `orbitmap log` only. One entry per call. -->\n\n' +
        '### 2026-01-02T03:04:05.000Z · note · agent:local-agent\n\nIntent entry.\n',
    );
  });
});
