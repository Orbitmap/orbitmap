import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCK_TIMEOUT } from '../../src/adapters/local/store.js';
import { ADVISORY_NAMESPACE, MIGRATION_LOCK_KEY } from '../../src/adapters/postgres/locks.js';
import {
  POSTGRES_MIGRATION_FAILED,
  POSTGRES_MIGRATION_FORBIDDEN,
  POSTGRES_NOT_INITIALISED,
  POSTGRES_SCHEMA_OUTDATED,
  POSTGRES_SCHEMA_TOO_NEW,
  bundledMigrationsDir,
  checkSchema,
  migrate,
  schemaStatus,
} from '../../src/adapters/postgres/migrations.js';
import { createTestDatabase, fakeMigrationsDir, LATEST, pgAvailable, type TestDatabase } from './support.js';

describe.skipIf(!pgAvailable)('postgres migrations', () => {
  let db: TestDatabase;
  const dirs: string[] = [];
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db?.drop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('reports an empty database before the first migration', async () => {
    const c = await db.open();
    expect(await schemaStatus(c)).toMatchObject({ state: 'empty', current: 0, latest: LATEST, canMigrate: true });
    await expect(checkSchema(c)).rejects.toMatchObject({ code: POSTGRES_NOT_INITIALISED });
  });

  it('applies every migration on an empty database and records the level', async () => {
    const c = await db.open();
    const applied = await migrate(c);
    expect(applied).toMatchObject({ from: 0, to: LATEST });
    expect(applied.notices).toHaveLength(1); // PUBLIC may still connect: told, never changed
    const v = await c.query('SELECT schema_version FROM orbitmap.workspace');
    expect(v.rows).toEqual([{ schema_version: LATEST }]);
    expect(await checkSchema(c)).toMatchObject({ state: 'current', current: LATEST });
  });

  it('is a no-op when run again', async () => {
    const c = await db.open();
    const before = await c.query(`SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'orbitmap'::regnamespace`);
    expect(await migrate(c)).toMatchObject({ from: LATEST, to: LATEST });
    const after = await c.query(`SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'orbitmap'::regnamespace`);
    expect(after.rows).toEqual(before.rows);
  });

  it('serialises two concurrent migrations on a fresh database', async () => {
    const fresh = await createTestDatabase();
    try {
      const [a, b] = await Promise.all([fresh.open(), fresh.open()]);
      const results = await Promise.all([migrate(a!), migrate(b!)]);
      expect(results.map((r) => r.from).sort()).toEqual([0, LATEST]);
      expect(results.map((r) => r.to)).toEqual([LATEST, LATEST]);
      expect((await a!.query('SELECT schema_version FROM orbitmap.workspace')).rows).toEqual([{ schema_version: LATEST }]);
    } finally {
      await fresh.drop();
    }
  });

  it('gives up with LOCK_TIMEOUT when another migration holds the lock', async () => {
    const holder = await db.open();
    const waiter = await db.open();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [ADVISORY_NAMESPACE, MIGRATION_LOCK_KEY]);
    try {
      await expect(migrate(waiter, { lockTimeoutMs: 200 })).rejects.toMatchObject({ code: LOCK_TIMEOUT });
    } finally {
      await holder.query('ROLLBACK');
    }
    // the failed attempt rolled back cleanly: the connection is reusable
    expect(await migrate(waiter)).toMatchObject({ from: LATEST, to: LATEST });
  });

  describe('against a later schema level', () => {
    it('refuses an older database with a hint to run `orbitmap db migrate`, then migrates it', async () => {
      const dir = fakeMigrationsDir('CREATE TABLE orbitmap.second_thing (id integer);  -- names are qualified: the search_path has no orbitmap');
      dirs.push(dir);
      const c = await db.open();
      const err = await checkSchema(c, { migrationsDir: dir }).catch((e) => e);
      expect(err).toMatchObject({ code: POSTGRES_SCHEMA_OUTDATED, status: 409 });
      expect(err.message).toContain('orbitmap db migrate');
      expect(err.message).not.toContain('workspace owner');
      // checkSchema never migrates
      expect((await c.query('SELECT schema_version FROM orbitmap.workspace')).rows).toEqual([{ schema_version: LATEST }]);

      expect(await migrate(c, { migrationsDir: dir })).toMatchObject({ from: LATEST, to: LATEST + 1 });
      expect(await checkSchema(c, { migrationsDir: dir })).toMatchObject({ state: 'current', current: LATEST + 1 });
      expect((await c.query(`SELECT to_regclass('orbitmap.second_thing') IS NOT NULL AS has`)).rows).toEqual([{ has: true }]);
    });

    it('tells a role without DDL rights to use a login that owns the schema, and refuses to migrate', async () => {
      const dir = fakeMigrationsDir('CREATE TABLE orbitmap.member_ddl (id integer);');
      dirs.push(dir);
      const owner = await db.open();
      await owner.query('UPDATE orbitmap.workspace SET schema_version = ' + LATEST); // back to the level before the fake migration
      const member = await db.createRole();
      const m = await db.open(member);
      const err = await checkSchema(m, { migrationsDir: dir }).catch((e) => e);
      expect(err).toMatchObject({ code: POSTGRES_SCHEMA_OUTDATED });
      expect(err.message).toContain('login that owns the `orbitmap` schema');
      expect(err.message).not.toContain('workspace owner');
      expect(await schemaStatus(m, { migrationsDir: dir })).toMatchObject({ canMigrate: false });
      // and actually trying to migrate is refused up front, with the same hint
      const refused = await migrate(m, { migrationsDir: dir }).catch((e) => e);
      expect(refused).toMatchObject({ code: POSTGRES_MIGRATION_FORBIDDEN, status: 403 });
      expect(refused.message).not.toContain('workspace owner');
      expect((await owner.query('SELECT schema_version FROM orbitmap.workspace')).rows).toEqual([{ schema_version: LATEST }]);
    });

    it('rolls the whole run back when a migration fails', async () => {
      const dir = fakeMigrationsDir('CREATE TABLE orbitmap.half_done (id integer); SELECT broken_function();');
      dirs.push(dir);
      const c = await db.open();
      const before = (await c.query('SELECT schema_version FROM orbitmap.workspace')).rows[0]!['schema_version'] as number;
      await expect(migrate(c, { migrationsDir: dir })).rejects.toMatchObject({ code: POSTGRES_MIGRATION_FAILED });
      expect((await c.query(`SELECT to_regclass('orbitmap.half_done') IS NOT NULL AS has`)).rows).toEqual([{ has: false }]);
      expect((await c.query('SELECT schema_version FROM orbitmap.workspace')).rows[0]!['schema_version']).toBe(before);
    });
  });

  it('an additive migration locks nobody out, a strict one does (both directions)', async () => {
    const fresh = await createTestDatabase();
    try {
      const c = await fresh.open();
      await migrate(c);
      const additive = { migrationsDir: fakeMigrationsDir('-- @older-cli-ok\n-- @older-database-ok\nCREATE TABLE orbitmap.extra (id integer);') };
      const strict = { migrationsDir: fakeMigrationsDir('CREATE TABLE orbitmap.extra (id integer);') };
      dirs.push(additive.migrationsDir, strict.migrationsDir);

      // the member updated the CLI before the owner migrated
      const early = await checkSchema(c, additive);
      expect(early).toMatchObject({ state: 'older', usable: true });
      expect(early.notices[0]).toContain('orbitmap db migrate');
      await expect(checkSchema(c, strict)).rejects.toMatchObject({ code: POSTGRES_SCHEMA_OUTDATED });

      // the owner migrated, a member still has the old CLI
      await migrate(c, additive);
      const late = await checkSchema(c);
      expect(late).toMatchObject({ state: 'newer', usable: true });
      expect(late.notices[0]).toContain('npm i -g orbitmap@latest');
    } finally {
      await fresh.drop();
    }
    const other = await createTestDatabase();
    try {
      const c = await other.open();
      const strict = fakeMigrationsDir('CREATE TABLE orbitmap.extra (id integer);');
      dirs.push(strict);
      await migrate(c, { migrationsDir: strict });
      await expect(checkSchema(c)).rejects.toMatchObject({ code: POSTGRES_SCHEMA_TOO_NEW });
    } finally {
      await other.drop();
    }
  });

  it('a level 1 database upgrades in place: counter numbers are then unique per kind, random codes across kinds', async () => {
    const old = await createTestDatabase();
    try {
      const c = await old.open();
      const first = mkdtempSync(join(tmpdir(), 'orbitmap-migrations-'));
      dirs.push(first);
      copyFileSync(join(bundledMigrationsDir(), '0001_init.sql'), join(first, '0001_init.sql'));
      await migrate(c, { migrationsDir: first });
      const claim = (code: string, kind: string) =>
        c.query('INSERT INTO orbitmap.entity_codes (code, kind) VALUES ($1, $2)', [code, kind]);
      await claim('000001', 'task');
      await claim('abc234', 'task');
      await expect(claim('000001', 'issue')).rejects.toMatchObject({ code: '23505' });

      expect(await migrate(c)).toMatchObject({ from: 1, to: LATEST });
      await claim('000001', 'issue');
      await expect(claim('000001', 'issue')).rejects.toMatchObject({ code: '23505' });
      await expect(claim('abc234', 'issue')).rejects.toMatchObject({ code: '23505' });
    } finally {
      await old.drop();
    }
  });

  it('refuses a database newer than the CLI ("update the CLI") and never migrates it', async () => {
    const c = await db.open();
    await c.query('UPDATE orbitmap.workspace SET schema_version = 99, min_cli_schema = 99');
    try {
      const err = await checkSchema(c).catch((e) => e);
      expect(err).toMatchObject({ code: POSTGRES_SCHEMA_TOO_NEW, status: 409 });
      expect(err.message).toContain('Update the CLI');
      await expect(migrate(c)).rejects.toMatchObject({ code: POSTGRES_SCHEMA_TOO_NEW });
      expect((await c.query('SELECT schema_version FROM orbitmap.workspace')).rows).toEqual([{ schema_version: 99 }]);
    } finally {
      await c.query('UPDATE orbitmap.workspace SET min_cli_schema = 1, schema_version = ' + LATEST);
    }
  });

  it('takes every timestamp default from the database clock (clock_timestamp), never now()', async () => {
    const c = await db.open();
    const res = await c.query(
      `SELECT table_name, column_name, column_default FROM information_schema.columns
        WHERE table_schema = 'orbitmap' AND data_type = 'timestamp with time zone' AND column_default IS NOT NULL`,
    );
    expect(res.rows.length).toBeGreaterThan(10);
    for (const row of res.rows) expect(row['column_default']).toContain('clock_timestamp()');
  });
});

