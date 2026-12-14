/**
 * Postgres mode, error path through the real PgStore: a database that refuses the
 * connection reaches the user as `POSTGRES_CONNECTION_FAILED` with host and database — never the
 * URL, never the password — in text mode, in `--json`, and for `context` and `doctor` alike.
 * Offline: the target is a closed port on localhost.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveDatabaseCredentials } from '../src/credentials.js';
import { contextCommand } from '../src/commands/context.js';
import { doctorCommand } from '../src/commands/doctor.js';

// Never touch the developer's real ~/.orbitmap: homedir() is a temp dir and ORBITMAP_CONFIG_HOME
// is another one (explicit, so no read falls back to the legacy location).
const fakeHomedir = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const PASSWORD = 'S3cr3t-pw-marker';
let project: string;
let configHome: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['ORBITMAP_CONFIG_HOME', 'XDG_CONFIG_HOME', 'ORBITMAP_DATABASE_URL', 'ORBITMAP_MODE', 'ORBITMAP_AGENT', 'ORBITMAP_AREA'];

beforeEach(() => {
  for (const name of ENV) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  project = mkdtempSync(join(tmpdir(), 'orbitmap-pgerr-'));
  configHome = mkdtempSync(join(tmpdir(), 'orbitmap-pgerr-cfg-'));
  fakeHomedir.dir = mkdtempSync(join(tmpdir(), 'orbitmap-pgerr-home-'));
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;
  mkdirSync(join(project, '.orbitmap'));
  writeFileSync(join(project, '.orbitmap', 'config.json'), JSON.stringify({ mode: 'postgres', area: 'a' }));
  process.env['ORBITMAP_DATABASE_URL'] = `postgres://anna:${PASSWORD}@127.0.0.1:1/teamdb?sslmode=disable`;
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  process.exitCode = undefined;
});

afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
  rmSync(configHome, { recursive: true, force: true });
  rmSync(fakeHomedir.dir, { recursive: true, force: true });
  fakeHomedir.dir = '';
  process.exitCode = undefined;
});

function capture(): () => string {
  const out: string[] = [];
  const push = (...args: unknown[]): void => void out.push(args.map(String).join(' '));
  vi.spyOn(console, 'log').mockImplementation(push);
  vi.spyOn(console, 'error').mockImplementation(push);
  vi.spyOn(console, 'warn').mockImplementation(push);
  return () => out.join('\n');
}

describe.each([
  ['context', (json: boolean) => contextCommand({ json })],
  ['doctor', (json: boolean) => doctorCommand({ json })],
])('%s against an unreachable database', (_name, run) => {
  it.each([false, true])('reports the failure and hides the password (json: %s)', async (json) => {
    const output = capture();
    await run(json);
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('POSTGRES_CONNECTION_FAILED');
    expect(output()).toContain('127.0.0.1:1/teamdb');
    expect(output()).not.toContain(PASSWORD);
    expect(output()).not.toContain('postgres://');
  });
});

// A `/` in the password is not URL-encoded: `new URL` reads host "anna", port 12 and a path that
// carries the rest of the password. The scrubber would then find no password to hide.
const SLASH_PASSWORD = '12/QPWsecret';
const SLASH_URL = `postgres://anna:${SLASH_PASSWORD}@127.0.0.1:1/teamdb`;

describe.each([
  ['context', (json: boolean) => contextCommand({ json })],
  ['doctor', (json: boolean) => doctorCommand({ json })],
])('%s with an unencoded "/" in the database password', (_name, run) => {
  async function expectRefusedQuietly(output: () => string): Promise<void> {
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('INVALID_DATABASE_URL');
    for (const fragment of ['QPWsecret', '12/', 'anna', SLASH_URL]) {
      expect(output()).not.toContain(fragment);
    }
  }

  it.each([false, true])('refuses the URL from ORBITMAP_DATABASE_URL without echoing it (json: %s)', async (json) => {
    process.env['ORBITMAP_DATABASE_URL'] = SLASH_URL;
    const output = capture();
    await run(json);
    await expectRefusedQuietly(output);
  });

  it.each([false, true])('refuses the URL stored in credentials.json without echoing it (json: %s)', async (json) => {
    delete process.env['ORBITMAP_DATABASE_URL'];
    writeFileSync(
      join(project, '.orbitmap', 'config.json'),
      JSON.stringify({ mode: 'postgres', area: 'a', database: '127.0.0.1:1/teamdb' }),
    );
    await saveDatabaseCredentials('127.0.0.1:1/teamdb', { url: SLASH_URL });
    const output = capture();
    await run(json);
    await expectRefusedQuietly(output);
  });
});

describe('describeDatabase / maskDatabaseUrl never print path text beyond a plain database name', () => {
  it('replaces a URL whose path is not one plain segment', async () => {
    const { describeDatabase, maskDatabaseUrl } = await import('../src/adapters/postgres/connection.js');
    expect(describeDatabase(SLASH_URL)).toBe('<invalid database url>');
    expect(maskDatabaseUrl(SLASH_URL)).toBe('<invalid database url>');
    expect(describeDatabase('postgres://u:p@h:5432/team')).toBe('h:5432/team');
  });
});

describe('an explicit ORBITMAP_CONFIG_HOME is exclusive', () => {
  it('does not read credentials from the legacy ~/.orbitmap, and names the file it read', async () => {
    const legacy = join(fakeHomedir.dir, '.orbitmap');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(
      join(legacy, 'credentials.json'),
      JSON.stringify({ databases: { '127.0.0.1:1/teamdb': { url: `postgres://anna:${PASSWORD}@127.0.0.1:1/teamdb` } } }),
    );
    delete process.env['ORBITMAP_DATABASE_URL'];
    writeFileSync(
      join(project, '.orbitmap', 'config.json'),
      JSON.stringify({ mode: 'postgres', area: 'a', database: '127.0.0.1:1/teamdb' }),
    );
    const output = capture();
    await contextCommand({ json: true });
    expect(process.exitCode).toBe(1);
    expect(output()).toContain('DATABASE_CREDENTIALS_MISSING');
    expect(output()).toContain(join(configHome, 'credentials.json'));
    expect(output()).not.toContain(PASSWORD);
  });

  it('DATABASE_NOT_CONFIGURED names the credentials file under the explicit home', async () => {
    delete process.env['ORBITMAP_DATABASE_URL'];
    const output = capture();
    await contextCommand({ json: false });
    expect(output()).toContain('DATABASE_NOT_CONFIGURED');
    expect(output()).toContain(join(configHome, 'credentials.json'));
  });
});

describe('doctor --json reports the configured agent in cloud mode too', () => {
  it('names the agent from the project config, and null when none is set', async () => {
    process.env['ORBITMAP_MODE'] = 'cloud';
    delete process.env['ORBITMAP_DATABASE_URL'];
    writeFileSync(join(project, '.orbitmap', 'config.json'), JSON.stringify({ mode: 'cloud', agent: 'claude-code' }));
    const output = capture();
    await doctorCommand({ json: true });
    expect(JSON.parse(output())).toMatchObject({ mode: 'cloud', agent: 'claude-code' });

    vi.restoreAllMocks();
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    writeFileSync(join(project, '.orbitmap', 'config.json'), JSON.stringify({ mode: 'cloud' }));
    const again = capture();
    await doctorCommand({ json: true });
    expect(JSON.parse(again())).toMatchObject({ mode: 'cloud', agent: null });
  });
});
