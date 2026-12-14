/**
 * Entity codes in files mode: random 6-char codes like the cloud's, unique across all six
 * kinds, retried on a clash, and looked up case-insensitively. Old sequential workspaces
 * (`TS-000001`) keep working: local-tree-layout.test.ts opens one written by CLI 0.20.1.
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { selectContextIntents } from '../src/adapters/local/shapes.js';
import { LocalStore } from '../src/adapters/local/store.js';

type Dict = Record<string, unknown>;
type Envelope<T = Dict> = { data: T };

const AREA = 'my-app';
const CODE = /^(TS|IS|ID|VB|IN|MS)-[abcdefghjkmnpqrstuvwxyz23456789]{6}$/;
let root: string;
let workspacePath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orbitmap-entity-codes-'));
  workspacePath = join(root, 'workspace');
  await new LocalStore(workspacePath).scaffold({
    name: 'Codes',
    slug: 'codes',
    area: { name: 'My App', slug: AREA },
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** An adapter whose store draws codes from `codes`, then fails the test if it runs dry. */
function adapterWithCodes(codes: string[]): LocalAdapter {
  const queue = [...codes];
  return new LocalAdapter({
    workspacePath,
    area: AREA,
    storeOptions: {
      generateCode: () => {
        const next = queue.shift();
        if (next === undefined) throw new Error('generator ran dry');
        return next;
      },
    },
  });
}

const numberOf = (response: unknown): string =>
  (response as Envelope).data.display_number as string;

describe('random entity codes', () => {
  it('mints a well-formed code for every kind', async () => {
    const adapter = new LocalAdapter({ workspacePath, area: AREA });
    const numbers = [
      numberOf(await adapter.createTask({ title: 'T' })),
      numberOf(await adapter.registerIssue({ title: 'I', description: 'D.' } as never)),
      numberOf(await adapter.createIdea({ content: 'Idea.' })),
      numberOf(await adapter.logVibe({ content: 'Vibe.', type: 'note' })),
      numberOf(await adapter.createIntent({ name: 'Intent' })),
      numberOf(await adapter.createMission({ name: 'Mission' })),
    ];

    expect(numbers.map((n) => n.slice(0, 2))).toEqual(['TS', 'IS', 'ID', 'VB', 'IN', 'MS']);
    for (const number of numbers) expect(number).toMatch(CODE);
    expect(new Set(numbers.map((n) => n.slice(3))).size).toBe(numbers.length);
  });

  it('retries a clash and takes the next code', async () => {
    const adapter = adapterWithCodes(['aaaaaa', 'aaaaaa', 'bbbbbb']);
    expect(numberOf(await adapter.createTask({ title: 'First' }))).toBe('TS-aaaaaa');
    expect(numberOf(await adapter.createTask({ title: 'Second' }))).toBe('TS-bbbbbb');
  });

  it('treats a code as taken across kinds', async () => {
    const adapter = adapterWithCodes(['aaaaaa', 'aaaaaa', 'bbbbbb']);
    expect(numberOf(await adapter.createTask({ title: 'Task' }))).toBe('TS-aaaaaa');
    expect(
      numberOf(await adapter.registerIssue({ title: 'Issue', description: 'D.' } as never)),
    ).toBe('IS-bbbbbb');
  });

  it('fails clearly, and writes nothing, when every attempt clashes', async () => {
    await adapterWithCodes(['aaaaaa']).createTask({ title: 'Holds the code' });
    const before = await readdir(join(workspacePath, 'inbox', 'tasks'));

    const stuck = new LocalAdapter({
      workspacePath,
      area: AREA,
      storeOptions: { generateCode: () => 'aaaaaa' },
    });
    await expect(stuck.createTask({ title: 'Never written' })).rejects.toThrow(
      /Could not find a free task number after 10 attempts/,
    );

    expect(await readdir(join(workspacePath, 'inbox', 'tasks'))).toEqual(before);
  });
});

describe('code lookups', () => {
  it('is case-insensitive on the code, and accepts a bare code', async () => {
    const adapter = adapterWithCodes(['abcdef']);
    const created = (await adapter.createTask({ title: 'Findable' })) as Envelope;
    expect(created.data.display_number).toBe('TS-abcdef');

    for (const ref of ['TS-abcdef', 'ts-ABCDEF', 'Ts-AbCdEf', 'abcdef', 'ABCDEF']) {
      const shown = (await adapter.getTask(ref)) as Envelope;
      expect((shown.data.task as Dict).display_number, ref).toBe('TS-abcdef');
    }
  });
});

describe('workspace.yml', () => {
  it('has no counters in a new workspace, even after creating entities', async () => {
    const adapter = new LocalAdapter({ workspacePath, area: AREA });
    await adapter.createTask({ title: 'T' });
    await adapter.createMission({ name: 'M' });

    expect(await readFile(join(workspacePath, 'workspace.yml'), 'utf8')).not.toContain('counters');
  });
});

describe('list order', () => {
  /** Rewrite `created_at` of a planning entity (they share one second when created in a test). */
  async function setCreatedAt(
    kind: 'intent' | 'mission',
    number: string,
    createdAt: string,
  ): Promise<void> {
    const store = new LocalStore(workspacePath);
    const file = await store.readEntity(kind, number);
    file.frontmatter.created_at = createdAt;
    await store.writeEntity(file);
  }

  // Codes in creation order are m, a, t — alphabetical order would be a, m, t.
  const CODES = ['mmmmmm', 'aaaaaa', 'tttttt'];
  // Oldest to newest: t, m, a — deliberately neither creation nor code order.
  const CREATED_AT: Record<string, string> = {
    tttttt: '2026-01-01T00:00:00Z',
    mmmmmm: '2026-01-02T00:00:00Z',
    aaaaaa: '2026-01-03T00:00:00Z',
  };
  const EXPECTED = ['tttttt', 'mmmmmm', 'aaaaaa'];

  it('lists intents oldest first by created_at, not by code', async () => {
    const adapter = adapterWithCodes(CODES);
    for (const name of ['One', 'Two', 'Three']) await adapter.createIntent({ name });
    for (const code of CODES) await setCreatedAt('intent', `IN-${code}`, CREATED_AT[code]!);

    const listed = (await adapter.listIntents()) as Envelope<Dict[]>;
    expect(listed.data.map((row) => row.display_number)).toEqual(EXPECTED.map((c) => `IN-${c}`));
  });

  it('lists missions oldest first by created_at, not by code', async () => {
    const adapter = adapterWithCodes(CODES);
    for (const name of ['One', 'Two', 'Three']) await adapter.createMission({ name });
    for (const code of CODES) await setCreatedAt('mission', `MS-${code}`, CREATED_AT[code]!);

    const listed = (await adapter.listMissions()) as Envelope<Dict[]>;
    expect(listed.data.map((row) => row.display_number)).toEqual(EXPECTED.map((c) => `MS-${c}`));
  });
  it('mission items keep same-second tasks in creation order (sort_order), not code order', async () => {
    const adapter = adapterWithCodes(['zzzzzz', 'mmmmmm', 'aaaaaa']);
    await adapter.createMission({ name: 'M' });
    const tasks: string[] = [];
    for (const title of ['First', 'Second']) {
      const created = (await adapter.createTask({ title, mission_id: 'MS-zzzzzz' })) as Envelope;
      tasks.push(String(created.data['display_number'] ?? `TS-${created.data['task_number']}`));
    }
    const store = new LocalStore(workspacePath);
    for (const number of tasks) {
      const file = await store.readEntity('task', number);
      file.frontmatter.created_at = '2026-01-01T00:00:00Z';
      await store.writeEntity(file);
    }

    const shown = (await adapter.getMission('MS-zzzzzz')) as Envelope<{
      items: { tasks: Array<{ display_number: string }> };
    }>;
    expect(shown.data.items.tasks.map((t) => t.display_number)).toEqual([
      'TS-mmmmmm',
      'TS-aaaaaa',
    ]);
  });

  it('the context backlog head is the oldest intents, not the lowest codes', () => {
    const intent = (code: string, at: string) =>
      ({
        frontmatter: { id: code, intent_number: `IN-${code}`, created_at: at, updated_at: at, mission: null },
        body: '',
      }) as unknown as Parameters<typeof selectContextIntents>[0][number];
    // 25 intents; the lower the code, the newer. The recency list takes the newest ten, so
    // only the backlog head can bring in the oldest — and a code sort would pick the newest.
    const intents = Array.from({ length: 25 }, (_, i) =>
      intent(
        `a${String.fromCharCode(122 - i)}aaaa`,
        `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
      ),
    );
    const picked = selectContextIntents(intents, []).map((f) => f.frontmatter.intent_number);
    expect(picked).toContain('IN-azaaaa'); // the oldest
    expect(picked).toHaveLength(20);
    expect(picked).not.toContain('IN-aoaaaa'); // 12th oldest: neither oldest ten nor newest ten
  });
});
