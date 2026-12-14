/**
 * A migrated team workspace for the PgStore suites: one database, one registered person per
 * login role (the owner/admin is not a member), and a factory for stores/adapters per person.
 */
import { LocalAdapter } from '../../src/adapters/local/adapter.js';
import { migrate } from '../../src/adapters/postgres/migrations.js';
import { PgStore, type PgStoreOptions } from '../../src/adapters/postgres/pg-store.js';
import { createTestDatabase, type LoginRole, type TestDatabase } from './support.js';
import type pg from 'pg';

export interface Person {
  name: string;
  role: LoginRole;
  userId: string;
  number: number;
  /** URL of this person's login (TLS off: the throwaway Docker server has none). */
  url: string;
}

export interface TeamWorkspace {
  db: TestDatabase;
  owner: pg.Client;
  people: Person[];
  /** A fresh PgStore (own connection) logged in as `people[index]`. */
  store(index?: number, options?: Partial<PgStoreOptions>): PgStore;
  /** A LocalAdapter over a fresh PgStore as `people[index]`, area preselected when given. */
  adapter(index?: number, options?: { area?: string; store?: Partial<PgStoreOptions> }): { adapter: LocalAdapter; store: PgStore };
  drop(): Promise<void>;
}

export function plainUrl(url: string): string {
  const u = new URL(url);
  u.searchParams.set('sslmode', 'disable');
  return u.toString();
}

export async function createTeamWorkspace(names: string[] = ['Anna', 'Boris']): Promise<TeamWorkspace> {
  const db = await createTestDatabase();
  const owner = await db.open();
  await migrate(owner);
  const people: Person[] = [];
  for (const name of names) {
    const role = await db.createRole();
    const row = (
      await owner.query(
        'INSERT INTO orbitmap.users (name, email, db_role) VALUES ($1, $2, $3) RETURNING id, number',
        [name, `${name.toLowerCase()}@example.test`, role.name],
      )
    ).rows[0] as { id: string; number: number };
    people.push({ name, role, userId: row.id, number: row.number, url: plainUrl(role.url) });
  }
  const store = (index = 0, options: Partial<PgStoreOptions> = {}): PgStore =>
    new PgStore({ url: people[index]!.url, ...options });
  return {
    db,
    owner,
    people,
    store,
    adapter(index = 0, options = {}) {
      const pgStore = store(index, options.store);
      const adapter = new LocalAdapter({
        workspacePath: '',
        store: pgStore,
        ...(options.area ? { area: options.area } : {}),
      });
      return { adapter, store: pgStore };
    },
    drop: () => db.drop(),
  };
}
