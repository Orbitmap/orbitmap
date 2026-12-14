import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ADAPTER_TRANSACTIONS, LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore, type TransactionKind } from '../src/adapters/local/store.js';

const AREA = 'my-app';

let dir: string;
let workspacePath: string;
let store: LocalStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-tx-'));
  workspacePath = join(dir, 'workspace');
  store = new LocalStore(workspacePath);
  await store.scaffold({ name: 'My Orbit', slug: 'my-orbit', area: { name: 'My App', slug: AREA } });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('LocalStore.transaction', () => {
  it('a write inside a read is a programming error', async () => {
    await expect(
      store.transaction('read', () => store.transaction('write', async () => 'never')),
    ).rejects.toMatchObject({ message: expect.stringContaining('Internal error') });
  });

  it('any store write inside a read is refused, not only a nested write transaction', async () => {
    const area = await store.readArea(AREA);
    const inRead = (fn: () => Promise<unknown>) =>
      expect(store.transaction('read', fn)).rejects.toMatchObject({
        message: expect.stringContaining('Internal error'),
      });
    await inRead(() => store.writeArea(area));
    await inRead(() => store.withLock(async () => undefined));
    await inRead(() => store.scaffoldArea({ name: 'Third', slug: 'third' }));
    expect((await store.listAreas()).map((a) => a.slug)).not.toContain('third');
  });

  it('a read inside a write joins it and sees its own writes', async () => {
    const seen = await store.transaction('write', async () => {
      await store.scaffoldArea({ name: 'Second', slug: 'second' });
      return store.transaction('read', async () => (await store.listAreas()).map((a) => a.slug));
    });
    expect(seen).toContain('second');
    expect(existsSync(store.lockFile)).toBe(false);
  });

  it('read-in-read and write-in-write join without deadlock', async () => {
    await expect(
      store.transaction('read', () => store.transaction('read', async () => 'r')),
    ).resolves.toBe('r');
    await expect(
      store.transaction('write', () => store.transaction('write', async () => 'w')),
    ).resolves.toBe('w');
  });

  it('a read takes no lock; a write holds it for the whole run and releases it', async () => {
    await store.transaction('read', async () => expect(existsSync(store.lockFile)).toBe(false));
    await store.transaction('write', async () => expect(existsSync(store.lockFile)).toBe(true));
    expect(existsSync(store.lockFile)).toBe(false);
  });

  it('the context does not leak out of the transaction', async () => {
    await store.transaction('read', async () => undefined);
    await expect(store.transaction('write', async () => 'ok')).resolves.toBe('ok');
  });
});

describe('LocalAdapter classification', () => {
  const methods = Object.getOwnPropertyNames(LocalAdapter.prototype).filter(
    (name) => name !== 'constructor' && name !== 'ctx',
  );

  it('classifies every method, and nothing else', () => {
    expect(Object.keys(ADAPTER_TRANSACTIONS).sort()).toEqual([...methods].sort());
    expect(methods.length).toBe(85);
  });

  /** Calls every method of `kind` with junk args and records each transaction it opens. */
  async function probe(kind: 'read' | 'write') {
    const probed = new LocalStore(workspacePath);
    const seen: Array<{ method: string; kind: TransactionKind; lockHeld: boolean }> = [];
    let current = '';
    const original = probed.transaction.bind(probed);
    probed.transaction = ((k: TransactionKind, fn: () => Promise<unknown>) =>
      original(k, async () => {
        seen.push({ method: current, kind: k, lockHeld: existsSync(probed.lockFile) });
        return fn();
      })) as typeof probed.transaction;
    const adapter = new LocalAdapter({ workspacePath, area: AREA, store: probed });
    // Building the context is lifecycle work with its own read transaction (area resolution reads
    // the store); it runs before any adapter method's transaction, so keep it out of the probe.
    await (adapter as unknown as { ctx(): Promise<unknown> }).ctx();
    seen.length = 0;
    const names = methods.filter((m) => ADAPTER_TRANSACTIONS[m as keyof typeof ADAPTER_TRANSACTIONS] === kind);
    for (const name of names) {
      current = name;
      const fn = (adapter as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!;
      await fn.call(adapter, 'x', 'x', 'x').catch(() => undefined);
    }
    return { names, seen };
  }

  it('every write method opens a write transaction and holds the lock for its run', async () => {
    const { names, seen } = await probe('write');
    for (const name of names) {
      const first = seen.find((s) => s.method === name);
      expect(first, name).toMatchObject({ kind: 'write', lockHeld: true });
    }
  });

  it('every read method opens a read transaction without the lock', async () => {
    const { names, seen } = await probe('read');
    for (const name of names) {
      const first = seen.find((s) => s.method === name);
      expect(first, name).toMatchObject({ kind: 'read', lockHeld: false });
    }
  });

  it('a read method that writes is caught by the nested-write guard', async () => {
    const guarded = new LocalStore(workspacePath);
    const adapter = new LocalAdapter({ workspacePath, area: AREA, store: guarded });
    guarded.listAreas = async () => guarded.transaction('write', async () => []);
    await expect(adapter.getAreas()).rejects.toMatchObject({
      message: expect.stringContaining('Internal error'),
    });
  });
});

describe('concurrent writes through two adapters', () => {
  it('serialise: no lost update', async () => {
    const a = new LocalAdapter({ workspacePath, area: AREA });
    const b = new LocalAdapter({ workspacePath, area: AREA });
    const created = (await a.createTask({ title: 'Shared' })) as { data: { display_number: string } };
    const number = created.data.display_number;

    const writes: Array<Promise<unknown>> = [];
    const texts = [
      'Rewrote the parser module to stream its input.',
      'Chose sqlite over postgres for the scheduler cache.',
      'Blocked on credentials for the exporter staging bucket.',
      'Renamed the validator helpers and dropped dead branches.',
      'Measured the importer at forty thousand rows per second.',
      'Documented the retry policy for flaky network calls.',
    ];
    texts.forEach((text, i) => {
      writes.push((i % 2 === 0 ? a : b).logWork(number, 'note', text));
    });
    await Promise.all(writes);

    const log = await new LocalStore(workspacePath).readWorkLog({ kind: 'task', ref: number });
    const contents = log.map((entry) => entry.content);
    for (const text of texts) expect(contents.some((c) => c.includes(text))).toBe(true);
  });

  it('two concurrent startTask calls claim different tasks', async () => {
    const a = new LocalAdapter({ workspacePath, area: AREA });
    const b = new LocalAdapter({ workspacePath, area: AREA });
    await a.createTask({ title: 'One' });
    await a.createTask({ title: 'Two' });
    const results = (await Promise.all([a.startTask(), b.startTask()])) as Array<{
      data: { task: { id: string } };
    }>;
    const ids = results.map((r) => r.data.task.id);
    expect(new Set(ids).size).toBe(2);
  });
});
