import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import * as nodeModule from 'node:module';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  POSTGRES_CONNECTION_FAILED,
  connectPg,
  connectionOptions,
  describeDatabase,
  maskDatabaseUrl,
  scrubSecrets,
} from '../src/adapters/postgres/connection.js';

const URL_WITH_SECRET = 'postgres://anna:s3cr%40t-Pass@db.example.test:5432/team?sslmode=require';

describe('database URL masking', () => {
  it('masks the password and keeps host and database', () => {
    expect(maskDatabaseUrl(URL_WITH_SECRET)).toBe('postgres://anna:***@db.example.test:5432/team');
    expect(describeDatabase(URL_WITH_SECRET)).toBe('db.example.test:5432/team');
    expect(maskDatabaseUrl('not a url with s3cret')).toBe('<invalid database url>');
  });

  it('scrubs the URL and the bare password out of arbitrary error text', () => {
    const text = `connect failed for ${URL_WITH_SECRET}; password authentication failed (s3cr@t-Pass / s3cr%40t-Pass)`;
    const out = scrubSecrets(text, URL_WITH_SECRET);
    expect(out).not.toContain('s3cr');
    expect(out).toContain('postgres://anna:***@db.example.test:5432/team');
    expect(scrubSecrets('see postgresql://bob:hunter2@other:5432/x', URL_WITH_SECRET)).toBe('see postgresql://bob:***@other:5432/x');
  });

  it('survives a password that is not valid percent-encoding (100%pure) and still masks it', () => {
    const url = 'postgres://anna:100%pure@db.example.test/team';
    const out = scrubSecrets(`auth failed for ${url} (password 100%pure)`, url);
    expect(out).not.toContain('100%pure');
    expect(out).toContain('postgres://anna:***@db.example.test/team');
  });

  it('masks password / sslpassword query values, raw and decoded', () => {
    const url = 'postgres://anna@db.example.test/team?password=p%40ss%20w&sslpassword=k%2Fey%25&sslmode=require';
    const text = 'saw p%40ss%20w and p@ss w and k%2Fey%25 and k/ey% in the error';
    const out = scrubSecrets(text, url);
    for (const secret of ['p%40ss%20w', 'p@ss w', 'k%2Fey%25', 'k/ey%']) expect(out).not.toContain(secret);
    // a malformed escape in a query value must not abort the scrub either
    const bad = 'postgres://anna@db.example.test/team?password=100%pure';
    expect(scrubSecrets('failed with 100%pure', bad)).not.toContain('100%pure');
  });

  it('regex-masks any (ssl)password=… pair, even for a URL that does not parse', () => {
    const out = scrubSecrets('conn string: host=h password=hunter2 sslpassword=abc&x=1 PASSWORD=Zed', 'not a url');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('abc');
    expect(out).not.toContain('Zed');
    expect(out).toContain('x=1');
  });

  it('never echoes the URL or password when a connection fails', async () => {
    // nothing listens on port 9 of localhost; the error must still be scrubbed and coded
    const url = 'postgres://anna:s3cr3t-pw@127.0.0.1:9/team?sslmode=disable&connect_timeout=2';
    const err = await connectPg(url).catch((e) => e);
    expect(err).toMatchObject({ code: POSTGRES_CONNECTION_FAILED, status: 503 });
    expect(err.message).not.toContain('s3cr3t-pw');
    expect(err.message).toContain('127.0.0.1:9/team');
  });

  it('a server without TLS: names sslmode=disable for a trusted network and TLS on the server otherwise', async () => {
    const server = createServer((socket) => socket.once('data', () => socket.end('N'))); // "no TLS here"
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const err = await connectPg(`postgres://anna:s3cr3t-pw@127.0.0.1:${port}/team`).catch((e) => e);
    server.close();
    expect(err).toMatchObject({ code: POSTGRES_CONNECTION_FAILED });
    expect(err.message).toContain('sslmode=disable');
    expect(err.message).toContain('turn TLS on at the server');
  });

  it('gives up on a server that accepts the connection and never answers', async () => {
    const server = createServer(() => undefined);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const err = await connectPg(`postgres://anna:s3cr3t-pw@127.0.0.1:${port}/team?sslmode=disable`, 200).catch((e) => e);
    server.close();
    expect(err).toMatchObject({ code: POSTGRES_CONNECTION_FAILED, status: 503 });
    expect(err.message).toContain('no answer in time');
    expect(err.message).not.toContain('s3cr3t-pw');
  });
});

describe('TLS defaults', () => {
  it('verifies TLS unless the URL says otherwise', () => {
    expect(connectionOptions('postgres://u:p@h/db').ssl).toBe(true);
    expect(connectionOptions('postgres://u:p@h/db?sslmode=disable').ssl).toBeUndefined();
    expect(connectionOptions('postgres://u:p@h/db?sslrootcert=/ca.pem&sslmode=verify-full').ssl).toBeUndefined();
  });
});

describe('pg is loaded lazily (ADR 0005 §8)', () => {
  const srcDir = resolve(__dirname, '..', 'src');
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
    });

  it('no source file imports pg statically (only `import type` or `await import(...)`)', () => {
    const offenders = walk(srcDir).filter((file) =>
      /^\s*(import(?!\s+type)\b[^;]*?from\s*|export\b[^;]*?from\s*)['"]pg['"]|require\(\s*['"]pg['"]\s*\)|^\s*import\s+['"]pg['"]/m.test(
        readFileSync(file, 'utf8'),
      ),
    );
    expect(offenders).toEqual([]);
  });

  const dist = resolve(__dirname, '..', 'dist', 'index.js');
  // The resolve hook needs module.register() (Node >= 20.6). `engines` allows older 20.x:
  // skip there, but say so — and never skip silently where the hook exists.
  const hooksSupported = typeof (nodeModule as { register?: unknown }).register === 'function';
  if (!hooksSupported) {
    console.warn(`\n!! lazy-pg startup test SKIPPED: Node ${process.versions.node} has no module.register() (needs >= 20.6).\n`);
  }
  it.skipIf(!hooksSupported)('the built CLI starts (--version) without resolving pg', (ctx) => {
    if (!existsSync(dist)) {
      // CI builds first (npm run build); a missing dist there is a broken pipeline, not a skip
      if (process.env['CI'] === 'true') throw new Error('dist/index.js is missing: run `npm run build` before this test');
      console.warn('\n!! lazy-pg startup test SKIPPED: dist/ is not built (npm run build).\n');
      ctx.skip();
    }
    const dir = mkdtempSync(join(tmpdir(), 'orbitmap-nopg-'));
    try {
      // a resolve hook that fails the process the moment anything asks for `pg`
      writeFileSync(
        join(dir, 'hook.mjs'),
        `export async function resolve(spec, ctx, next) {
           if (spec === 'pg' || spec.startsWith('pg/')) throw new Error('PG_WAS_RESOLVED');
           return next(spec, ctx);
         }`,
      );
      writeFileSync(
        join(dir, 'register.mjs'),
        `import { register } from 'node:module';
         register(${JSON.stringify(pathToFileURL(join(dir, 'hook.mjs')).href)}, import.meta.url);`,
      );
      const run = (entry: string[]) =>
        spawnSync(process.execPath, ['--import', pathToFileURL(join(dir, 'register.mjs')).href, ...entry], {
          encoding: 'utf8',
          env: { ...process.env, ORBITMAP_CONFIG_HOME: dir },
        });

      // positive control: the hook really does trip on pg
      const control = run(['--input-type=module', '-e', `await import('pg')`]);
      expect(control.status).not.toBe(0);
      expect(control.stderr).toContain('PG_WAS_RESOLVED');

      const cli = run([dist, '--version']);
      expect(cli.stderr).not.toContain('PG_WAS_RESOLVED');
      expect(cli.status).toBe(0);

      // The Postgres factory branch builds its adapter without resolving pg either —
      // the driver loads on the first connection, not when the mode is resolved.
      const project = join(dir, 'project');
      mkdirSync(join(project, '.orbitmap'), { recursive: true });
      writeFileSync(join(project, '.orbitmap', 'config.json'), JSON.stringify({ mode: 'postgres', area: 'a' }));
      const factory = pathToFileURL(resolve(__dirname, '..', 'dist', 'adapters', 'factory.js')).href;
      const pgConfig = pathToFileURL(resolve(__dirname, '..', 'dist', 'postgres-config.js')).href;
      const viaFactory = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(join(dir, 'register.mjs')).href,
          '--input-type=module',
          '-e',
          `const { createAdapter } = await import(${JSON.stringify(factory)});
           const { postgresSessionOf } = await import(${JSON.stringify(pgConfig)});
           const adapter = await createAdapter();
           console.log(postgresSessionOf(adapter) ? 'POSTGRES_ADAPTER_BUILT' : 'NOT_POSTGRES');`,
        ],
        {
          cwd: project,
          encoding: 'utf8',
          env: {
            ...process.env,
            ORBITMAP_CONFIG_HOME: dir,
            ORBITMAP_DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db?sslmode=disable',
          },
        },
      );
      expect(viaFactory.stderr).not.toContain('PG_WAS_RESOLVED');
      expect(viaFactory.stdout).toContain('POSTGRES_ADAPTER_BUILT');
      expect(viaFactory.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

