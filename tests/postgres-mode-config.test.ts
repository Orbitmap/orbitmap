/**
 * Postgres mode: config, credentials, resolution and the factory branch (ADR 0005
 * decision 1). No database needed — `tests/pg/pg-mode-cli.test.ts` runs the built CLI against a
 * real one.
 *
 * Hermetic: `ORBITMAP_CONFIG_HOME` points at a temp dir (never the real `~/.orbitmap`), every
 * project is a temp dir, and the PgStore constructor is replaced by a recorder where the test is
 * about wiring. The password used throughout is a marker string; every error path is checked
 * not to contain it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, readdirSync, utimesSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pgStoreCalls = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));
// `resolveReadPath` falls back to the legacy `~/.orbitmap` when the relocated home lacks a file:
// point `homedir()` at a temp dir too, so the developer's real credentials are never read.
const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('../src/adapters/postgres/pg-store.js', () => ({
  PgStore: class {
    constructor(options: Record<string, unknown>) {
      pgStoreCalls.options.push(options);
    }
  },
}));

import { createAdapter } from '../src/adapters/factory.js';
import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { saveProjectConfig } from '../src/config.js';
import {
  CREDENTIALS_FILE_CORRUPT,
  deleteDatabaseCredentials,
  loadAgentProfile,
  listDatabaseCredentialKeys,
  loadDatabaseCredentials,
  saveAgentProfile,
  saveDatabaseCredentials,
} from '../src/credentials.js';
import { credentialsPath } from '../src/paths.js';
import { agentLabel, postgresSessionOf, resolveDatabase, tlsParameters } from '../src/postgres-config.js';
import { normaliseMode, parseConfig, parseDatabaseKey } from '../src/project-config.js';
import { resolveMode } from '../src/workspace-resolve.js';

const PASSWORD = 'S3cr3t-pw-marker';
const KEY = 'db.example.test:5432/team';
const URL_ = `postgres://anna:${PASSWORD}@db.example.test:5432/team`;

let home: string;
let project: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['ORBITMAP_CONFIG_HOME', 'ORBITMAP_DATABASE_URL', 'ORBITMAP_MODE', 'ORBITMAP_AGENT', 'ORBITMAP_AREA'];

function writeProjectConfig(config: Record<string, unknown>, dir = project): void {
  mkdirSync(join(dir, '.orbitmap'), { recursive: true });
  writeFileSync(join(dir, '.orbitmap', 'config.json'), JSON.stringify(config));
}

/** Run `fn`, return the error's full text (message + details) — or fail when it did not throw. */
async function errorText(fn: () => unknown): Promise<string> {
  try {
    await fn();
  } catch (err) {
    const e = err as { message?: string; code?: string; details?: unknown };
    return `${e.code ?? ''} ${e.message ?? String(err)} ${JSON.stringify(e.details ?? {})}`;
  }
  throw new Error('expected an error');
}

beforeEach(() => {
  for (const name of ENV) saved[name] = process.env[name];
  for (const name of ENV) delete process.env[name];
  home = mkdtempSync(join(tmpdir(), 'orbitmap-pgmode-home-'));
  project = mkdtempSync(join(tmpdir(), 'orbitmap-pgmode-project-'));
  process.env['ORBITMAP_CONFIG_HOME'] = home;
  fakeHomedir.dir = mkdtempSync(join(tmpdir(), 'orbitmap-pgmode-fakehome-'));
  pgStoreCalls.options.length = 0;
});

afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(fakeHomedir.dir, { recursive: true, force: true });
  fakeHomedir.dir = '';
  rmSync(project, { recursive: true, force: true });
});

describe('mode and config schema', () => {
  it('accepts the postgres spellings, case and spaces ignored', () => {
    for (const spelling of ['postgres', 'Postgres', ' POSTGRESQL ']) {
      expect(normaliseMode(spelling)).toBe('postgres');
    }
    expect(normaliseMode('mysql')).toBeUndefined();
  });

  it('parses `database` as a raw trimmed string and ignores a mistyped one', () => {
    expect(parseConfig({ mode: 'postgres', database: ` ${KEY} ` })).toMatchObject({ mode: 'postgres', database: KEY });
    expect(parseConfig({ database: 42 }).database).toBeUndefined();
    expect(parseConfig({ database: '  ' }).database).toBeUndefined();
  });

  it('resolves mode postgres from the project config, the env, and the global config', () => {
    writeProjectConfig({ mode: 'postgres', database: KEY });
    expect(resolveMode({ cwd: project, config: {} })).toBe('postgres');

    rmSync(join(project, '.orbitmap'), { recursive: true });
    expect(resolveMode({ cwd: project, config: {} })).toBe('cloud');
    expect(resolveMode({ cwd: project, config: { mode: 'postgres' } })).toBe('postgres');
    process.env['ORBITMAP_MODE'] = 'PostgreSQL';
    expect(resolveMode({ cwd: project, config: {} })).toBe('postgres');
  });

  it('still refuses an unknown mode', () => {
    writeProjectConfig({ mode: 'mongodb' });
    expect(() => resolveMode({ cwd: project, config: {} })).toThrow(/does not know/);
  });
});

describe('the database key', () => {
  it('normalises host[:port]/dbname', () => {
    expect(parseDatabaseKey(' DB.Example.TEST/Team ')).toBe('db.example.test/Team');
    expect(parseDatabaseKey('localhost:5433/orbit_1')).toBe('localhost:5433/orbit_1');
    expect(parseDatabaseKey('[::1]:5432/db')).toBe('[::1]:5432/db');
  });

  it.each([
    [`postgres://anna:${PASSWORD}@host/db`],
    [`anna:${PASSWORD}@host/db`],
    [`host/db?password=${PASSWORD}`],
    ['host db'],
  ])('refuses %s without echoing it', async (value) => {
    const text = await errorText(() => parseDatabaseKey(value));
    expect(text).toContain('INVALID_DATABASE_KEY');
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(value);
  });

  it('refuses a shape without a database name', () => {
    expect(() => parseDatabaseKey('just-a-host')).toThrow(/host\[:port\]\/dbname/);
  });

  it('saveProjectConfig refuses a password and writes nothing', async () => {
    const text = await errorText(() => saveProjectConfig({ mode: 'postgres', database: URL_ }, project));
    expect(text).not.toContain(PASSWORD);
    expect(() => readFileSync(join(project, '.orbitmap', 'config.json'))).toThrow();

    await saveProjectConfig({ mode: 'postgres', database: 'DB.example.test/team' }, project);
    expect(JSON.parse(readFileSync(join(project, '.orbitmap', 'config.json'), 'utf8'))).toMatchObject({
      mode: 'postgres',
      database: 'db.example.test/team',
    });
  });
});

describe('credentials.json databases', () => {
  it('saves, reads, lists and removes an entry', async () => {
    expect(await loadDatabaseCredentials(KEY)).toBeUndefined();
    await saveDatabaseCredentials(KEY, { url: URL_ });
    expect(await loadDatabaseCredentials(KEY)).toEqual({ url: URL_ });
    expect(await loadDatabaseCredentials('DB.EXAMPLE.TEST:5432/team')).toEqual({ url: URL_ });
    expect(await listDatabaseCredentialKeys()).toEqual([KEY]);

    expect(await deleteDatabaseCredentials(KEY)).toBe(true);
    expect(await deleteDatabaseCredentials(KEY)).toBe(false);
    expect(await loadDatabaseCredentials(KEY)).toBeUndefined();
    expect(JSON.parse(readFileSync(credentialsPath(), 'utf8'))).toEqual({});
  });

  it('lives beside the agent profiles without disturbing them, either way round', async () => {
    await saveAgentProfile('bot', { api_key: 'orbitmap_key' });
    await saveDatabaseCredentials(KEY, { url: URL_ });
    await saveDatabaseCredentials('other.test/db', { url: 'postgres://u:p@other.test/db' });
    let file = JSON.parse(readFileSync(credentialsPath(), 'utf8'));
    expect(file.agents).toEqual({ bot: { api_key: 'orbitmap_key' } });
    expect(Object.keys(file.databases)).toEqual([KEY, 'other.test/db']);

    await saveAgentProfile('bot2', { api_key: 'orbitmap_key2' });
    await deleteDatabaseCredentials(KEY);
    file = JSON.parse(readFileSync(credentialsPath(), 'utf8'));
    expect(Object.keys(file.agents)).toEqual(['bot', 'bot2']);
    expect(Object.keys(file.databases)).toEqual(['other.test/db']);
  });

  it.skipIf(process.platform === 'win32')('writes the file 0600 and tightens a loose one', async () => {
    await saveDatabaseCredentials(KEY, { url: URL_ });
    expect(statSync(credentialsPath()).mode & 0o777).toBe(0o600);

    chmodSync(credentialsPath(), 0o644);
    await saveDatabaseCredentials('other.test/db', { url: 'postgres://u:p@other.test/db' });
    expect(statSync(credentialsPath()).mode & 0o777).toBe(0o600);
  });

  it('refuses a key that is not host[:port]/dbname, without echoing a password', async () => {
    const text = await errorText(() => saveDatabaseCredentials(URL_, { url: URL_ }));
    expect(text).not.toContain(PASSWORD);
  });

  it('ignores a malformed databases section and entries without a url', async () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(credentialsPath(), JSON.stringify({ databases: [1, 2] }));
    expect(await loadDatabaseCredentials(KEY)).toBeUndefined();
    writeFileSync(credentialsPath(), JSON.stringify({ databases: { [KEY]: { url: 5 } } }));
    expect(await loadDatabaseCredentials(KEY)).toBeUndefined();
    expect(await listDatabaseCredentialKeys()).toEqual([]);
    writeFileSync(credentialsPath(), JSON.stringify({ databases: {} }));
    expect(await loadDatabaseCredentials('__proto__/db')).toBeUndefined();
  });
});

describe('resolveDatabase (precedence and masking)', () => {
  it('uses the credentials entry named by the project config', async () => {
    writeProjectConfig({ mode: 'postgres', database: KEY });
    await saveDatabaseCredentials(KEY, { url: URL_ });
    expect(await resolveDatabase({ cwd: project })).toEqual({
      url: URL_,
      source: 'credentials',
      key: KEY,
      host: 'db.example.test:5432',
      name: 'team',
    });
  });

  it('lets ORBITMAP_DATABASE_URL win over the stored entry, and work without a project key', async () => {
    writeProjectConfig({ mode: 'postgres', database: KEY });
    await saveDatabaseCredentials(KEY, { url: URL_ });
    process.env['ORBITMAP_DATABASE_URL'] = 'postgres://bob:other@db.example.test:5432/team';
    expect(await resolveDatabase({ cwd: project })).toMatchObject({ source: 'env', url: expect.stringContaining('bob'), key: KEY });

    process.env['ORBITMAP_DATABASE_URL'] = 'postgres://bob:other@env.example.test/envdb';
    rmSync(join(project, '.orbitmap'), { recursive: true });
    expect(await resolveDatabase({ cwd: project })).toMatchObject({ source: 'env', host: 'env.example.test' });
  });

  it('refuses an env URL that names another database than the project, unless the mismatch is declared', async () => {
    writeProjectConfig({ mode: 'postgres', database: KEY });
    process.env['ORBITMAP_DATABASE_URL'] = 'postgres://bob:other-secret@elsewhere.test:5432/team';
    const refused = await errorText(() => resolveDatabase({ cwd: project }));
    expect(refused).toContain('DATABASE_KEY_MISMATCH');
    expect(refused).toContain('elsewhere.test:5432/team');
    expect(refused).toContain('ORBITMAP_ALLOW_DATABASE_MISMATCH');
    expect(refused).not.toContain('other-secret');

    vi.stubEnv('ORBITMAP_ALLOW_DATABASE_MISMATCH', '1');
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await resolveDatabase({ cwd: project })).toMatchObject({ source: 'env', host: 'elsewhere.test:5432' });
    vi.unstubAllEnvs();
    const text = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(text).toContain(KEY);
    expect(text).not.toContain('other-secret');
  });

  it('keeps only TLS parameters for a teammate, and only harmless characters of the agent label', () => {
    expect(tlsParameters('postgres://u:pw@h/d?sslmode=verify-full&sslrootcert=/ca.pem&password=x&sslkey=/k')).toBe(
      '?sslmode=verify-full&sslrootcert=%2Fca.pem',
    );
    expect(tlsParameters('postgres://u:pw@h/d')).toBe('');
    expect(agentLabel("x\\'); DROP TABLE t; --")).toBe('x DROP TABLE t --');
    expect(agentLabel('claude-code')).toBe('claude-code');
    expect(agentLabel(' \n ')).toBeUndefined();
  });

  it('does not warn when the env URL matches the key (default port implied, host case ignored)', async () => {
    writeProjectConfig({ mode: 'postgres', database: 'db.example.test/team' });
    process.env['ORBITMAP_DATABASE_URL'] = 'postgres://bob:pw@DB.example.test:5432/team';
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await resolveDatabase({ cwd: project });
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses a stored entry whose URL points at another database, without secrets', async () => {
    writeProjectConfig({ mode: 'postgres', database: KEY });
    await saveDatabaseCredentials(KEY, { url: 'postgres://anna:stored-secret@elsewhere.test:5432/other' });
    const text = await errorText(() => resolveDatabase({ cwd: project }));
    expect(text).toContain('DATABASE_KEY_MISMATCH');
    expect(text).toContain(KEY);
    expect(text).not.toContain('stored-secret');
    expect(text).not.toContain('postgres://');
  });

  it('finds the database key per field, up the tree', async () => {
    writeProjectConfig({ mode: 'postgres', database: KEY });
    const sub = join(project, 'packages', 'api');
    writeProjectConfig({ agent: 'claude-code' }, sub);
    await saveDatabaseCredentials(KEY, { url: URL_ });
    expect((await resolveDatabase({ cwd: sub })).key).toBe(KEY);
  });

  it('explains a missing database and a missing credentials entry, with no secret in either', async () => {
    writeProjectConfig({ mode: 'postgres' });
    expect(await errorText(() => resolveDatabase({ cwd: project }))).toContain('DATABASE_NOT_CONFIGURED');

    writeProjectConfig({ mode: 'postgres', database: KEY });
    const text = await errorText(() => resolveDatabase({ cwd: project }));
    expect(text).toContain('DATABASE_CREDENTIALS_MISSING');
    expect(text).toContain(KEY);
    expect(text).toContain('ORBITMAP_DATABASE_URL');
  });

  it('refuses a password in the project config even when the env supplies the URL', async () => {
    writeProjectConfig({ mode: 'postgres', database: URL_ });
    process.env['ORBITMAP_DATABASE_URL'] = URL_;
    const text = await errorText(() => resolveDatabase({ cwd: project }));
    expect(text).toContain('INVALID_DATABASE_KEY');
    expect(text).not.toContain(PASSWORD);
  });

  it('never echoes a malformed URL from the env or from credentials.json', async () => {
    process.env['ORBITMAP_DATABASE_URL'] = `mysql://anna:${PASSWORD}@host/db`;
    let text = await errorText(() => resolveDatabase({ cwd: project }));
    expect(text).toContain('INVALID_DATABASE_URL');
    expect(text).toContain('ORBITMAP_DATABASE_URL');
    expect(text).not.toContain(PASSWORD);

    delete process.env['ORBITMAP_DATABASE_URL'];
    writeProjectConfig({ mode: 'postgres', database: KEY });
    await saveDatabaseCredentials(KEY, { url: `not a url ${PASSWORD}` });
    text = await errorText(() => resolveDatabase({ cwd: project }));
    expect(text).toContain('INVALID_DATABASE_URL');
    expect(text).not.toContain(PASSWORD);
  });
});

describe('createAdapter, mode postgres', () => {
  beforeEach(() => {
    vi.spyOn(process, 'cwd').mockReturnValue(project);
  });

  it('builds a LocalAdapter over a PgStore with the URL, the agent label and the ladder area', async () => {
    writeProjectConfig({ mode: 'postgres', database: KEY, area: 'backend', agent: 'claude-code' });
    await saveDatabaseCredentials(KEY, { url: URL_ });

    const adapter = await createAdapter();
    expect(adapter).toBeInstanceOf(LocalAdapter);
    expect(pgStoreCalls.options).toEqual([{ url: URL_, client: 'claude-code' }]);
    expect(postgresSessionOf(adapter)?.database).toMatchObject({ host: 'db.example.test:5432', name: 'team' });
    // the area is the one ladder's: the context carries it, no second resolution
    expect((adapter as unknown as { options: { area?: string; areaSource?: string; workspacePath: string } }).options).toMatchObject({
      area: 'backend',
      areaSource: 'project-config',
      workspacePath: '',
    });
  });

  it('takes the agent label from ORBITMAP_AGENT first, and records none when nothing is set', async () => {
    writeProjectConfig({ mode: 'postgres', database: KEY, agent: 'from-config' });
    await saveDatabaseCredentials(KEY, { url: URL_ });
    process.env['ORBITMAP_AGENT'] = 'cursor';
    await createAdapter();
    expect(pgStoreCalls.options.at(-1)).toEqual({ url: URL_, client: 'cursor' });

    delete process.env['ORBITMAP_AGENT'];
    writeProjectConfig({ mode: 'postgres', database: KEY });
    await createAdapter();
    expect(pgStoreCalls.options.at(-1)).toEqual({ url: URL_ });
  });

  it('an explicit --area / ORBITMAP_AREA outranks the config area, as in every mode', async () => {
    writeProjectConfig({ mode: 'postgres', database: KEY, area: 'backend' });
    process.env['ORBITMAP_DATABASE_URL'] = URL_;
    const adapter = await createAdapter('frontend');
    expect((adapter as unknown as { options: { area?: string } }).options.area).toBe('frontend');
  });

  it('does not construct a PgStore for the other modes', async () => {
    writeProjectConfig({ mode: 'local' });
    mkdirSync(join(project, '.orbitmap'), { recursive: true });
    writeFileSync(join(project, '.orbitmap', 'workspace.yml'), 'schema_version: 1\n');
    await createAdapter();
    expect(pgStoreCalls.options).toEqual([]);
  });

  it('fails before any connection when the database is not configured, without a secret', async () => {
    writeProjectConfig({ mode: 'postgres' });
    expect(await errorText(() => createAdapter())).toContain('DATABASE_NOT_CONFIGURED');
    expect(pgStoreCalls.options).toEqual([]);
  });
});

describe('credentials.json writes are atomic, locked and never clobber an unreadable file', () => {
  it('concurrent saves of agent profiles and database entries all survive', async () => {
    const jobs: Array<Promise<unknown>> = [];
    for (let i = 0; i < 12; i++) {
      jobs.push(saveAgentProfile(`bot${i}`, { api_key: `key${i}` }));
      jobs.push(saveDatabaseCredentials(`db${i}.test/team`, { url: `postgres://u:p@db${i}.test/team` }));
    }
    await Promise.all(jobs);

    const file = JSON.parse(readFileSync(credentialsPath(), 'utf8'));
    expect(Object.keys(file.agents)).toHaveLength(12);
    expect(Object.keys(file.databases)).toHaveLength(12);
    expect(await loadAgentProfile('bot7')).toEqual({ api_key: 'key7' });
    // No temp or lock file is left behind, and the result is owner-only.
    expect(readdirSync(home).sort()).toEqual(['credentials.json']);
    if (process.platform !== 'win32') expect(statSync(credentialsPath()).mode & 0o777).toBe(0o600);
  });

  it('takes over a stale lock left by a crashed process', async () => {
    const lock = `${credentialsPath()}.lock`;
    writeFileSync(lock, '99999');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await saveAgentProfile('bot', { api_key: 'k' });
    expect(await loadAgentProfile('bot')).toEqual({ api_key: 'k' });
    expect(existsSync(lock)).toBe(false);
  });

  it.each(['{"agents": {"bot": ', '[]', '"text"'])('a corrupt file (%s) is a hard error and stays untouched', async (content) => {
    writeFileSync(credentialsPath(), content);
    const attempts = [
      () => saveAgentProfile('bot', { api_key: 'k' }),
      () => saveDatabaseCredentials(KEY, { url: URL_ }),
      () => deleteDatabaseCredentials(KEY),
      () => loadAgentProfile('bot'),
      () => loadDatabaseCredentials(KEY),
    ];
    for (const attempt of attempts) {
      const text = await errorText(attempt);
      expect(text).toContain(CREDENTIALS_FILE_CORRUPT);
      expect(text).toContain(credentialsPath());
    }
    expect(readFileSync(credentialsPath(), 'utf8')).toBe(content);
    expect(readdirSync(home).sort()).toEqual(['credentials.json']);
  });

  it('normalises stored database keys on read and skips invalid ones without crashing', async () => {
    writeFileSync(
      credentialsPath(),
      JSON.stringify({
        databases: {
          'DB.Example.Test:5432/team': { url: URL_ },
          'not a key': { url: 'postgres://u:p@x/y' },
          'user:pw@bad/key': { url: 'postgres://u:p@x/y' },
        },
      }),
    );
    expect(await loadDatabaseCredentials(KEY)).toEqual({ url: URL_ });
    expect(await listDatabaseCredentialKeys()).toEqual([KEY]);

    // A save keeps the entries it does not understand, and does not duplicate the mixed-case one.
    await saveDatabaseCredentials(KEY, { url: URL_ });
    const file = JSON.parse(readFileSync(credentialsPath(), 'utf8'));
    expect(Object.keys(file.databases).sort()).toEqual([KEY, 'not a key', 'user:pw@bad/key'].sort());
  });
});
