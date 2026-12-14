import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OrbitMapAPIError } from '../src/errors.js';
import { createLocalContext, resolveAreaRef } from '../src/adapters/local/context.js';
import { importDocument, requireDocument } from '../src/adapters/local/entities/documents.js';
import {
  LOCK_STALE_MS,
  LOCK_TIMEOUT,
  LocalStore,
  documentSlug,
  fileSafeSlug,
  isLockStale,
  isSafePathSegment,
  isWindowsReservedName,
  nowIso,
  pidNamespace,
  slugify,
  writeAtomic,
} from '../src/adapters/local/store.js';
import type { DocumentRecord } from '../src/adapters/local/types.js';

let dir: string;
let store: LocalStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-portability-'));
  store = new LocalStore(join(dir, 'workspace'), { lockRetries: 3, lockRetryDelayMs: 10 });
  await store.scaffold({ name: 'Test', area: { name: 'Main' } });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A pid that is certainly not running: spawn-and-wait is overkill, so take one far above pid_max. */
const DEAD_PID = 2 ** 22 + 12345;

async function writeLock(
  pid: number | string,
  ageMs: number,
  host: string = hostname(),
  ns: string = pidNamespace(),
): Promise<void> {
  const stamp = `${new Date(Date.now() - ageMs).toISOString().slice(0, 19)}Z`;
  await writeFile(store.lockFile, `${pid}\n${stamp}\n${host}\n${ns}\nnonce\n`, 'utf8');
}

describe('stale lock recovery', () => {
  it('breaks a lock whose pid is dead on this host', async () => {
    await writeLock(DEAD_PID, 1000);
    await expect(store.withLock(async () => 'ok')).resolves.toBe('ok');
    expect(existsSync(store.lockFile)).toBe(false);
  });

  it('still times out on a fresh lock owned by a live process', async () => {
    await writeLock(process.ppid, 1000);
    const error = await store.withLock(async () => 'never').catch((err: unknown) => err as { code?: string });
    expect(error.code).toBe(LOCK_TIMEOUT);
    expect(existsSync(store.lockFile)).toBe(true);
  });

  it('breaks a lock older than the stale threshold even if its pid looks alive', async () => {
    await writeLock(process.ppid, LOCK_STALE_MS + 5000);
    await expect(store.withLock(async () => 'ok')).resolves.toBe('ok');
  });

  it('ignores the pid of a lock written on another host (age rule only)', async () => {
    await writeLock(DEAD_PID, 1000, 'some-other-machine');
    await expect(store.withLock(async () => 'never')).rejects.toMatchObject({ code: LOCK_TIMEOUT });
    await writeLock(DEAD_PID, LOCK_STALE_MS + 5000, 'some-other-machine');
    await expect(store.withLock(async () => 'ok')).resolves.toBe('ok');
  });

  it('treats a fresh garbage lock as held and an old garbage lock as stale', async () => {
    await writeFile(store.lockFile, '\u0000not a lock\n', 'utf8');
    await expect(store.withLock(async () => 'never')).rejects.toMatchObject({ code: LOCK_TIMEOUT });

    const old = new Date(Date.now() - LOCK_STALE_MS - 5000);
    await utimes(store.lockFile, old, old);
    await expect(store.withLock(async () => 'ok')).resolves.toBe('ok');
  });

  it('lets exactly one of several racing processes-in-one win a stale lock', async () => {
    await writeLock(DEAD_PID, 1000);
    const stores = Array.from({ length: 4 }, () => new LocalStore(store.root, { lockRetries: 50, lockRetryDelayMs: 5 }));
    let inside = 0;
    let maxInside = 0;
    await Promise.all(
      stores.map((s) =>
        s.withLock(async () => {
          inside += 1;
          maxInside = Math.max(maxInside, inside);
          await new Promise((res) => setTimeout(res, 15));
          inside -= 1;
        }),
      ),
    );
    expect(maxInside).toBe(1);
    expect(existsSync(store.lockFile)).toBe(false);
    expect((await readdir(store.root)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('writes pid, timestamp and hostname into the lock', async () => {
    await store.withLock(async () => {
      const [pid, stamp, host] = (await readFile(store.lockFile, 'utf8')).trim().split('\n');
      expect(pid).toBe(String(process.pid));
      expect(Number.isNaN(Date.parse(stamp!))).toBe(false);
      expect(host).toBe(hostname());
    });
  });

  it('does not delete a lock another holder took after ours was broken', async () => {
    const foreign = `4242\n${nowIso()}\nelsewhere\n\nother-nonce\n`;
    await store.withLock(async () => {
      await writeFile(store.lockFile, foreign, 'utf8');
    });
    expect(await readFile(store.lockFile, 'utf8')).toBe(foreign);
    expect((await readdir(store.root)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('puts a fresh lock back and does not contend when it was taken mid-break', async () => {
    await writeLock(DEAD_PID, 1000);
    const fresh = `4242\n${nowIso()}\nelsewhere\n\nfresh-nonce\n`;
    const internals = store as unknown as { graveName: () => string; breakStaleLock: () => Promise<boolean> };
    const original = internals.graveName.bind(store);
    // graveName runs after the stale verdict and before the rename: swap in a fresh lock there.
    internals.graveName = () => {
      writeFileSync(store.lockFile, fresh, 'utf8');
      return original();
    };
    expect(await internals.breakStaleLock()).toBe(false);
    expect(await readFile(store.lockFile, 'utf8')).toBe(fresh);
    expect((await readdir(store.root)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('restores a moved lock with a fresh create when the hard link fails', async () => {
    const internals = store as unknown as { restoreLock: (g: string, c: string) => Promise<void> };
    const grave = join(store.root, '.lock.1.ab.tmp');
    await writeFile(grave, 'held\n', 'utf8');
    await rm(grave); // link source is gone, so only the content-based restore can work
    await internals.restoreLock(grave, 'held\n');
    expect(await readFile(store.lockFile, 'utf8')).toBe('held\n');
  });

  it('isLockStale is a pure function of content, mtime and now', () => {
    const now = Date.now();
    const ns = pidNamespace();
    expect(isLockStale(`${DEAD_PID}\n${nowIso()}\n${hostname()}\n${ns}\nn\n`, now, now)).toBe(
      process.platform !== 'linux' || ns !== '',
    );
    expect(isLockStale(`${process.ppid}\n${nowIso()}\n${hostname()}\n${ns}\nn\n`, now, now)).toBe(false);
    // Our own pid is never "stale" by the pid rule (another container may share it).
    expect(isLockStale(`${process.pid}\n${nowIso()}\n${hostname()}\n${ns}\nn\n`, now, now)).toBe(false);
    // A different pid namespace, or an older 3-line format: the age rule only.
    expect(isLockStale(`${DEAD_PID}\n${nowIso()}\n${hostname()}\npid:[1]\nn\n`, now, now)).toBe(false);
    expect(isLockStale(`${DEAD_PID}\n${nowIso()}\n${hostname()}\n`, now, now)).toBe(false);
    expect(isLockStale(`${DEAD_PID}\n${nowIso()}\n`, now, now)).toBe(false);
    expect(isLockStale('', now - LOCK_STALE_MS - 1, now)).toBe(true);
    expect(isLockStale('', now, now)).toBe(false);
  });
});

describe('writeAtomic retries and temp names', () => {
  it('retries the rename on EPERM and succeeds', async () => {
    const target = join(dir, 'out.md');
    let calls = 0;
    await writeAtomic(target, 'data', {
      renameDelayMs: 1,
      rename: async (from, to) => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error('locked'), { code: 'EPERM' });
        const { rename } = await import('node:fs/promises');
        await rename(from, to);
      },
    });
    expect(calls).toBe(3);
    expect(await readFile(target, 'utf8')).toBe('data');
    expect((await readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('gives up after the attempt budget and removes the temp file', async () => {
    const target = join(dir, 'out.md');
    let calls = 0;
    await expect(
      writeAtomic(target, 'data', {
        renameAttempts: 4,
        renameDelayMs: 1,
        rename: async () => {
          calls += 1;
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        },
      }),
    ).rejects.toMatchObject({ code: 'LOCAL_STORE_ERROR' });
    expect(calls).toBe(4);
    expect((await readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('does not retry other errors', async () => {
    let calls = 0;
    await expect(
      writeAtomic(join(dir, 'x.md'), 'data', {
        renameDelayMs: 1,
        rename: async () => {
          calls += 1;
          throw Object.assign(new Error('nope'), { code: 'ENOSPC' });
        },
      }),
    ).rejects.toMatchObject({ code: 'LOCAL_STORE_ERROR' });
    expect(calls).toBe(1);
  });
});

describe('Windows reserved names', () => {
  it('recognises device names, with or without an extension', () => {
    for (const name of ['con', 'PRN', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9', 'con.txt']) {
      expect(isWindowsReservedName(name)).toBe(true);
    }
    for (const name of ['console', 'com0', 'com10', 'lpt', 'my-con']) {
      expect(isWindowsReservedName(name)).toBe(false);
    }
  });

  it('suffixes reserved document and area slugs; leaves others alone', () => {
    expect(documentSlug('CON')).toBe('con-doc');
    expect(documentSlug('COM1')).toBe('com1-doc');
    expect(documentSlug('Release notes')).toBe('release-notes');
    expect(fileSafeSlug(slugify('nul'), 'area')).toBe('nul-area');
    expect(fileSafeSlug('backend', 'area')).toBe('backend');
  });

  it('gives a title with no usable characters a unique doc-<random> slug', () => {
    const a = documentSlug('!!! ???');
    const b = documentSlug('!!! ???');
    expect(a).toMatch(/^doc-[0-9a-f]{6}$/);
    expect(a).not.toBe(b);
    // slugify keeps its own fallback for every other caller.
    expect(slugify('!!!')).toBe('workspace');
  });

  it('scaffolds a reserved area name under a safe directory', async () => {
    const area = await store.scaffoldArea({ name: 'CON' });
    expect(area.slug).toBe('con-area');
    expect(existsSync(join(store.root, 'areas', 'con-area', 'area.yml'))).toBe(true);
  });

  it('finds a document by its title even when the slug was suffixed', async () => {
    const record: DocumentRecord = {
      id: '00000000-0000-4000-8000-0000000000d1',
      title: 'con',
      slug: documentSlug('con'),
      type: 'other',
      version: 1,
      status: 'draft',
      context: null,
      source_path: null,
      created_by: 'local',
      created_at: nowIso(),
      updated_at: nowIso(),
    } as DocumentRecord;
    await store.writeDocument(record, 'body');
    const ctx = await createLocalContext({ workspacePath: store.root, store });
    expect((await requireDocument(ctx, 'con')).frontmatter.slug).toBe('con-doc');
  });
});

describe('existing reserved-named data stays reachable', () => {
  const docRecord = (slug: string, title: string): DocumentRecord =>
    ({
      id: `id-${slug}`,
      title,
      slug,
      type: 'other',
      version: 1,
      status: 'draft',
      context: null,
      source_path: null,
      created_by: 'local',
      created_at: nowIso(),
      updated_at: nowIso(),
    }) as DocumentRecord;

  it('reads an existing docs/con.md by its raw slug and refuses a duplicate import', async () => {
    await store.writeDocument(docRecord('con', 'Con'), 'body');
    const ctx = await createLocalContext({ workspacePath: store.root, store });
    expect((await requireDocument(ctx, 'con')).frontmatter.slug).toBe('con');
    await expect(
      importDocument(ctx, { title: 'Con', type: 'other', content: 'x' }),
    ).rejects.toBeInstanceOf(OrbitMapAPIError);
  });

  it('reads an existing areas/con/ and resolves --area con to con-area otherwise', async () => {
    await mkdir(join(store.root, 'areas', 'con'), { recursive: true });
    await writeFile(
      join(store.root, 'areas', 'con', 'area.yml'),
      'area_id: a1\nname: Con\nslug: con\n',
      'utf8',
    );
    expect((await store.readArea('con')).slug).toBe('con');
    const withCon = await createLocalContext({ workspacePath: store.root, store, area: 'con' });
    expect(withCon.areaSlug).toBe('con');

    const other = new LocalStore(join(dir, 'ws2'));
    await other.scaffold({ name: 'W', area: { name: 'Main' } });
    await other.scaffoldArea({ name: 'Con' });
    const ctx = await createLocalContext({ workspacePath: other.root, store: other, area: 'con' });
    expect(ctx.areaSlug).toBe('con-area');
    expect((await resolveAreaRef(ctx, 'con')).slug).toBe('con-area');
  });
});

describe('path traversal guards', () => {
  it('accepts plain names and rejects anything path-like', () => {
    expect(isSafePathSegment('my-doc')).toBe(true);
    expect(isSafePathSegment('Notes_2024.v2')).toBe(true);
    for (const bad of ['', '.', '..', '../x', '..\\x', 'a/b', 'a\\b', 'a\u0000b']) {
      expect(isSafePathSegment(bad)).toBe(false);
    }
    // Lookups stay open for names a unix user may already have (device names, `:` …).
    for (const ok of ['con', 'c:x', 'a*b', 'a.']) expect(isSafePathSegment(ok)).toBe(true);
  });

  it('never reads outside docs/ for a document ref', async () => {
    await writeFile(join(store.root, 'outside.md'), '---\nid: x\nslug: outside\n---\nsecret', 'utf8');
    expect(await store.findDocumentBySlug('../outside')).toBeUndefined();
    const ctx = await createLocalContext({ workspacePath: store.root, store });
    for (const ref of ['../workspace', '..\\x', '../outside', 'a:b', 'a*b']) {
      await expect(requireDocument(ctx, ref)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  it('treats an unsafe area ref as not found', async () => {
    await mkdir(join(dir, 'secret-area'), { recursive: true });
    await writeFile(join(dir, 'secret-area', 'area.yml'), 'area_id: x\nslug: x\nname: X\n', 'utf8');
    expect(await store.tryReadArea('../../secret-area')).toBeUndefined();
    expect(await store.findAreaBySlug('..\\..\\secret-area')).toBeUndefined();
    await expect(store.readArea('../x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('only resolves well-formed entity numbers by prefix', async () => {
    expect(await store.findEntity('TS-../../x')).toBeUndefined();
    expect(await store.findEntity('..\\workspace')).toBeUndefined();
  });
});

describe('git hygiene scaffold', () => {
  it('writes .gitattributes once and never clobbers an existing one', async () => {
    const file = join(store.root, '.gitattributes');
    expect(await readFile(file, 'utf8')).toBe('* text=auto eol=lf\n');

    await writeFile(file, '*.md -text\n', 'utf8');
    await store.scaffold({ name: 'Test', area: { name: 'Main' } });
    expect(await readFile(file, 'utf8')).toBe('*.md -text\n');
  });
});
