/**
 * Shared setup for the Postgres suite (ADR 0005 §9).
 *
 * The server comes from ORBITMAP_TEST_DATABASE_URL (superuser-ish: CREATEDB + CREATEROLE).
 * Every test file creates its OWN database (random name) and drops it, and uniquely named login
 * roles that it drops too, so files can run in parallel and never touch anything else.
 *
 * Never silently green: with no reachable database the suite prints a visible skip notice, and
 * under CI=true an unreachable database FAILS the file instead.
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { scrubSecrets } from '../../src/adapters/postgres/connection.js';
import { bundledMigrationsDir, latestSchemaVersion } from '../../src/adapters/postgres/migrations.js';

/** The level the bundled migrations bring a database to. */
export const LATEST = latestSchemaVersion();

/** A migrations dir with every bundled migration plus one more with the given SQL (level LATEST + 1). */
export function fakeMigrationsDir(next: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'orbitmap-migrations-'));
  for (const file of readdirSync(bundledMigrationsDir())) copyFileSync(join(bundledMigrationsDir(), file), join(dir, file));
  writeFileSync(join(dir, `${String(LATEST + 1).padStart(4, '0')}_next.sql`), next);
  return dir;
}

const baseUrl = process.env['ORBITMAP_TEST_DATABASE_URL'];

async function detect(): Promise<boolean> {
  let reason = 'ORBITMAP_TEST_DATABASE_URL is not set';
  if (baseUrl) {
    const client = new pg.Client({ connectionString: baseUrl });
    client.on('error', () => {});
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return true;
    } catch (err) {
      await client.end().catch(() => {});
      reason = `cannot connect to the test database (${scrubSecrets((err as Error).message, baseUrl)})`;
    }
  }
  if (process.env['CI'] === 'true') {
    throw new Error(`Postgres tests cannot run in CI: ${reason}. Refusing to skip silently.`);
  }
  console.warn(
    '\n' +
      '!! POSTGRES TESTS SKIPPED — ' + reason + '.\n' +
      '!! Run `npm run test:pg` (starts a throwaway Docker Postgres) or set ORBITMAP_TEST_DATABASE_URL.\n',
  );
  return false;
}

export const pgAvailable: boolean = await detect();

const rand = () => randomBytes(5).toString('hex');

/** `url` with another database and/or login. */
export function urlFor(base: string, opts: { database?: string; user?: string; password?: string }): string {
  const u = new URL(base);
  if (opts.database) u.pathname = `/${opts.database}`;
  if (opts.user) u.username = opts.user;
  if (opts.password) u.password = opts.password;
  return u.toString();
}

export async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  client.on('error', () => {});
  await client.connect();
  return client;
}

export interface TestDatabase {
  name: string;
  /** URL of the throwaway database, as the server's admin login. */
  url: string;
  /** Open a client (closed automatically on drop) — `as` picks a login role created below. */
  open(as?: LoginRole): Promise<pg.Client>;
  /** Create a login role (a member of this database's member role once the schema is migrated). */
  createRole(options?: { member?: boolean }): Promise<LoginRole>;
  drop(): Promise<void>;
}

export interface LoginRole {
  name: string;
  password: string;
  url: string;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  if (!baseUrl) throw new Error('createTestDatabase() called without a database');
  const name = `omt_${rand()}`;
  const admin = await connect(baseUrl);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = urlFor(baseUrl, { database: name });
  const clients: pg.Client[] = [];
  const roles: string[] = [];
  const extraRoles: string[] = [];
  return {
    name,
    url,
    async open(as) {
      const client = await connect(as ? as.url : url);
      clients.push(client);
      return client;
    },
    async createRole({ member = true } = {}) {
      const role = { name: `omr_${rand()}`, password: rand() };
      const adm = await connect(baseUrl);
      try {
        await adm.query(`CREATE ROLE ${role.name} LOGIN PASSWORD '${role.password}'`);
        roles.push(role.name);
        if (member) {
          const own = await connect(url);
          try {
            const memberRole = (await own.query('SELECT member_role FROM orbitmap.workspace')).rows[0]!['member_role'] as string;
            await adm.query(`GRANT "${memberRole}" TO ${role.name}`);
          } finally {
            await own.end();
          }
        }
      } finally {
        await adm.end();
      }
      return { ...role, url: urlFor(baseUrl, { database: name, user: role.name, password: role.password }) };
    },
    async drop() {
      await Promise.all(clients.map((c) => c.end().catch(() => {})));
      // the per-database member role outlives its database: remember it, drop it below
      try {
        const own = await connect(url);
        try {
          const res = await own.query('SELECT member_role FROM orbitmap.workspace');
          for (const row of res.rows) extraRoles.push(row['member_role'] as string);
        } finally {
          await own.end();
        }
      } catch {
        // never migrated: no member role
      }
      const adm = await connect(baseUrl);
      try {
        await adm.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        for (const r of roles) await adm.query(`DROP ROLE IF EXISTS ${r}`);
        for (const r of extraRoles) await adm.query(`DROP ROLE IF EXISTS "${r}"`);
      } finally {
        await adm.end();
      }
    },
  };
}
