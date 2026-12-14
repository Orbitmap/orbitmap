import { connectPg, type PgConnection } from '../adapters/postgres/connection.js';
import { loadConfig, resolveAgentSetting } from '../config.js';
import { agentLabel, resolveDatabase, type ResolvedDatabase } from '../postgres-config.js';

/**
 * Run `fn` on ONE connection to this project's team database (`orbitmap db` and `orbitmap team`
 * work on the database directly, as the connecting login). The connection is always closed; no
 * error text carries the URL (connectPg scrubs it).
 */
export async function withDatabase<T>(
  fn: (conn: PgConnection, database: ResolvedDatabase, label: string | undefined) => Promise<T>,
): Promise<T> {
  const database = await resolveDatabase();
  // Recorded with every change these commands make, like the store does.
  const label = agentLabel(resolveAgentSetting(process.cwd(), await loadConfig()));
  const conn = await connectPg(database.url);
  try {
    return await fn(conn, database, label);
  } finally {
    await conn.end().catch(() => undefined);
  }
}
