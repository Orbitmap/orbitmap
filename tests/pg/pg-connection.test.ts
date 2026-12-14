/**
 * A connection the server closed while idle (pg_terminate_backend, idle_session_timeout, a pooler)
 * must not fail the NEXT adapter call; open() inside a transaction must not deadlock.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocalAdapter } from '../../src/adapters/local/adapter.js';
import type { PgStore } from '../../src/adapters/postgres/pg-store.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!pgAvailable)('PgStore: dropped connections', () => {
  let ws: TeamWorkspace;

  beforeAll(async () => {
    ws = await createTeamWorkspace(['Anna']);
    await ws.adapter(0).adapter.createArea({ name: 'Web' });
  });
  afterAll(async () => {
    await ws?.drop();
  });

  const open = async (): Promise<{ adapter: LocalAdapter; store: PgStore }> => {
    const who = ws.adapter(0, { area: 'web' });
    await who.store.open();
    return who;
  };
  const terminate = async (): Promise<number> =>
    (
      await ws.owner.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()`,
        [ws.people[0]!.role.name],
      )
    ).rowCount ?? 0;

  it('terminating the backend between two calls: the second call succeeds (after a pause)', async () => {
    const { adapter } = await open();
    await adapter.createTask({ title: 'Before' });
    expect(await terminate()).toBeGreaterThan(0);
    await sleep(200); // the client has seen the session end
    const created = (await adapter.createTask({ title: 'After' })) as any;
    expect(created.data.title).toBe('After');
  });

  it('terminating the backend between two calls: the second call succeeds (no pause, first statement retried)', async () => {
    const { adapter } = await open();
    await adapter.createTask({ title: 'Before, no pause' });
    expect(await terminate()).toBeGreaterThan(0);
    const created = (await adapter.createTask({ title: 'After, no pause' })) as any;
    expect(created.data.title).toBe('After, no pause');
    // and a read, repeatedly
    for (let i = 0; i < 3; i++) {
      await terminate();
      expect(((await adapter.getTasks({ all: true } as never)) as any).data.length).toBeGreaterThan(0);
    }
  });

  it('idle_session_timeout closing the idle session: the next call succeeds', async (ctx) => {
    // idle_session_timeout exists from PostgreSQL 14; the terminate-backend tests cover 13.
    const num = Number((await ws.owner.query('SHOW server_version_num')).rows[0].server_version_num);
    if (num < 140000) ctx.skip();
    await ws.owner.query(`ALTER ROLE "${ws.people[0]!.role.name}" SET idle_session_timeout = '300ms'`);
    try {
      const { adapter } = await open();
      await adapter.createTask({ title: 'Before the idle timeout' });
      await sleep(900);
      const created = (await adapter.createTask({ title: 'After the idle timeout' })) as any;
      expect(created.data.title).toBe('After the idle timeout');
    } finally {
      await ws.owner.query(`ALTER ROLE "${ws.people[0]!.role.name}" RESET idle_session_timeout`);
    }
  });

  it('a session terminated in the middle of a transaction is a clear connection error, then recovers', async () => {
    const { adapter, store } = await open();
    const failed = await store
      .transaction('write', async () => {
        await terminate();
        await sleep(100);
        await store.listAreas();
      })
      .then(() => undefined, (err: any) => err);
    expect(failed).toMatchObject({ code: 'POSTGRES_CONNECTION_FAILED' });
    expect(failed.message).toContain('administrator ended the session');
    expect(failed.message).not.toContain('idled too long');
    expect(((await adapter.createTask({ title: 'Recovered' })) as any).data.title).toBe('Recovered');
  });

  it('an idle-in-transaction timeout is reported as such', async () => {
    const store = ws.store(0, { idleInTransactionTimeoutMs: 200 });
    await store.open();
    const failed = await store
      .transaction('read', async () => {
        await store.listAreas();
        await sleep(600);
        await store.listAreas();
      })
      .then(() => undefined, (err: any) => err);
    expect(failed).toMatchObject({ code: 'POSTGRES_CONNECTION_FAILED' });
    expect(failed.message).toContain('idled too long');
  });

  it('open() inside a store transaction is refused instead of deadlocking', async () => {
    const { store } = await open();
    const err = await Promise.race([
      store.transaction('read', () => store.open()).then(() => undefined, (e: any) => e),
      sleep(3000).then(() => 'deadlock'),
    ]);
    expect(err).not.toBe('deadlock');
    expect(err).toMatchObject({ code: 'LOCAL_STORE_ERROR' });
    // the store is still usable
    await store.transaction('read', () => store.listAreas());
  });
});
