import { describe, expect, it } from 'vitest';
import type { PgConnection } from '../src/adapters/postgres/connection.js';
import { POSTGRES_VERSION_UNSUPPORTED, checkSchema, migrate } from '../src/adapters/postgres/migrations.js';

/** A connection that only knows the server version and records every statement it is sent. */
function fakeServer(versionNum: number): { client: PgConnection; sent: string[] } {
  const sent: string[] = [];
  const client: PgConnection = {
    processID: 1,
    async query(sql: string) {
      sent.push(sql);
      const result = { rows: [{ server_version_num: versionNum }] };
      // a multi-statement query answers one result per statement
      return (sql.includes('; ') ? [result, result] : result) as typeof result;
    },
    async end() {},
  };
  return { client, sent };
}

describe('PostgreSQL version floor (13: gen_random_uuid() is built in, no pgcrypto)', () => {
  it('migrate() refuses PostgreSQL 12 before changing anything', async () => {
    const { client, sent } = fakeServer(120012);
    await expect(migrate(client)).rejects.toMatchObject({ code: POSTGRES_VERSION_UNSUPPORTED, status: 409 });
    expect(sent.some((q) => /BEGIN(?! READ ONLY)|CREATE|SET (?!LOCAL search_path)/i.test(q))).toBe(false);
  });

  it('checkSchema() refuses PostgreSQL 12', async () => {
    const { client } = fakeServer(120012);
    await expect(checkSchema(client)).rejects.toMatchObject({ code: POSTGRES_VERSION_UNSUPPORTED });
  });

  it('migrate() does not stop at PostgreSQL 13 itself (positive control)', async () => {
    const { client } = fakeServer(130000);
    const err = await migrate(client).catch((e) => e);
    expect(err?.code).not.toBe(POSTGRES_VERSION_UNSUPPORTED);
  });
});
