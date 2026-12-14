import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  choseServerByFlag,
  databaseKeyOf,
  explicitDatabaseUrl,
  postgresInit,
  validateCreateInputs,
} from '../src/commands/init-postgres.js';
import { generatePassword, passwordClause, validateEmail, validateLogin } from '../src/adapters/postgres/team.js';

describe('init --postgres: flags and validation', () => {
  it('chooses the Postgres path by --postgres (bare or with a URL), --database-url or --member-role', () => {
    expect(choseServerByFlag({})).toBe(false);
    expect(choseServerByFlag({ postgres: true })).toBe(true);
    expect(choseServerByFlag({ postgres: 'postgres://u:p@h/d' })).toBe(true);
    expect(choseServerByFlag({ databaseUrl: 'postgres://u:p@h/d' })).toBe(true);
    expect(choseServerByFlag({ memberRole: 'orbitmap_m_0123456789abcdef' })).toBe(true);
    expect(choseServerByFlag({ importFiles: true })).toBe(true);
  });

  it('reads the URL from the flags first, then ORBITMAP_DATABASE_URL', () => {
    const env = { ORBITMAP_DATABASE_URL: 'postgres://e:p@envhost/envdb' } as NodeJS.ProcessEnv;
    expect(explicitDatabaseUrl({ postgres: 'postgres://f:p@flaghost/flagdb' }, env)).toBe('postgres://f:p@flaghost/flagdb');
    expect(explicitDatabaseUrl({ databaseUrl: 'postgres://d:p@dbhost/db' }, env)).toBe('postgres://d:p@dbhost/db');
    expect(explicitDatabaseUrl({ postgres: true }, env)).toBe('postgres://e:p@envhost/envdb');
    expect(explicitDatabaseUrl({ postgres: true }, {} as NodeJS.ProcessEnv)).toBeUndefined();
  });

  it('derives the non-secret database key from a URL', () => {
    expect(databaseKeyOf('postgres://user:secret@DB.Example.test:5433/team?sslmode=require')).toBe('db.example.test:5433/team');
    expect(() => databaseKeyOf('not a url')).toThrow(/not a valid Postgres connection URL/);
    try {
      databaseKeyOf('postgres://user:hunter2@/x');
    } catch (err) {
      expect(String((err as Error).message)).not.toContain('hunter2');
    }
  });

  it('a new workspace needs the first person when nobody can be asked', () => {
    expect(() => validateCreateInputs({}, 'proj')).toThrow(/--name and --email/);
    expect(() => validateCreateInputs({ name: 'Ann' }, 'proj')).toThrow(/--email/);
    expect(() => validateCreateInputs({ name: 'Ann', email: 'nope' }, 'proj')).toThrow(/not an e-mail/);
    expect(() => validateCreateInputs({ name: 'Ann', email: 'a@b.c', workspaceSlug: 'Bad Slug' }, 'proj')).toThrow(/slug/);
  });

  it('defaults the workspace and area from the directory name', () => {
    expect(validateCreateInputs({ name: ' Ann ', email: 'a@b.c' }, 'My Project')).toEqual({
      workspaceName: 'My Project',
      workspaceSlug: 'my-project',
      personName: 'Ann',
      personEmail: 'a@b.c',
      areaName: 'My Project',
      areaSlug: 'my-project',
    });
    expect(validateCreateInputs({ name: 'A', email: 'a@b.c', workspaceName: 'Acme', area: 'web' }, 'x')).toMatchObject({
      workspaceName: 'Acme',
      workspaceSlug: 'acme',
      areaSlug: 'web',
    });
  });
});

describe('team helpers', () => {
  it('validates logins and e-mails', () => {
    expect(validateLogin('bob_1')).toBe('bob_1');
    for (const bad of ['', '1bob', 'a b', 'pg_monitor', 'orbitmap_m_0123456789abcdef', 'x'.repeat(64), 'a"b']) {
      expect(() => validateLogin(bad)).toThrow();
    }
    expect(validateEmail(' a@b.test ')).toBe('a@b.test');
  });

  it('builds a SCRAM verifier that contains no clear password; generated passwords are URL-safe', () => {
    const clause = passwordClause('s3cret-pw');
    expect(clause).toMatch(/^'SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+'$/);
    expect(clause).not.toContain('s3cret-pw');
    expect(passwordClause('s3cret-pw')).not.toBe(clause); // random salt
    // never a clear password: what SASLprep would have to normalise is refused, not sent
    for (const bad of ["pässword'x", 'tab\there', 'pw\u00a0space', '']) {
      expect(() => passwordClause(bad)).toThrow(/printable ASCII/);
    }
    expect(() => passwordClause("pässword'x")).not.toThrow(/pässword/);
    const generated = generatePassword();
    expect(generated).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(generatePassword()).not.toBe(generated);
  });
});

describe('init --postgres in a Postgres folder', () => {
  let tmp: string;
  const cwd = process.cwd();
  const saved = { home: process.env['ORBITMAP_CONFIG_HOME'], url: process.env['ORBITMAP_DATABASE_URL'] };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'orbitmap-initpg-'));
    mkdirSync(join(tmp, '.orbitmap'));
    writeFileSync(
      join(tmp, '.orbitmap', 'config.json'),
      JSON.stringify({ mode: 'postgres', database: 'team.example.com:5432/orbit', areas: { '.': 'web' } }),
    );
    process.env['ORBITMAP_CONFIG_HOME'] = join(tmp, 'home');
    delete process.env['ORBITMAP_DATABASE_URL'];
    process.chdir(tmp);
  });
  afterEach(() => {
    process.chdir(cwd);
    for (const [key, value] of [['ORBITMAP_CONFIG_HOME', saved.home], ['ORBITMAP_DATABASE_URL', saved.url]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  it('never switches to another database: refused before any connection or write', async () => {
    const deps = { interactive: false, ask: async () => '', askSecret: async () => '', installSkills: async () => {} };
    await expect(
      postgresInit({ postgres: 'postgres://u:hunter2@other.example.com:5432/elsewhere' }, deps),
    ).rejects.toMatchObject({ code: 'INIT_REFUSED_POSTGRES' });
    await expect(
      postgresInit({ postgres: 'postgres://u:hunter2@other.example.com:5432/elsewhere' }, deps),
    ).rejects.not.toThrow(/hunter2/);
    expect(existsSync(join(tmp, 'home', 'credentials.json'))).toBe(false);
  });

  it('a fresh clone asks for the connection at a terminal instead of failing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const askSecret = vi.fn(async () => 'postgres://u:hunter2@other.example.com:5432/elsewhere');
    const deps = { interactive: true, ask: async () => '', askSecret, installSkills: async () => {} };
    // another database than the project's: proves the question was asked, without connecting
    await expect(postgresInit({ postgres: true }, deps)).rejects.toMatchObject({ code: 'INIT_REFUSED_POSTGRES' });
    expect(askSecret).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it('needs a database to connect to when nothing names one and nobody can be asked', async () => {
    const deps = { interactive: false, ask: async () => '', askSecret: async () => '', installSkills: async () => {} };
    // the stored entry is missing too, so the resolution of the project's own database fails
    await expect(postgresInit({ postgres: true }, deps)).rejects.toMatchObject({ code: 'DATABASE_CREDENTIALS_MISSING' });
  });
});

describe('init --postgres: command-line URL warning and files folders', () => {
  let tmp: string;
  const cwd = process.cwd();
  const saved = { home: process.env['ORBITMAP_CONFIG_HOME'], url: process.env['ORBITMAP_DATABASE_URL'] };
  const deps = (over: Record<string, unknown> = {}) => ({
    interactive: false,
    ask: async () => '',
    askSecret: async () => '',
    installSkills: async () => {},
    ...over,
  });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'orbitmap-initpg2-'));
    mkdirSync(join(tmp, '.orbitmap'));
    process.env['ORBITMAP_CONFIG_HOME'] = join(tmp, 'home');
    delete process.env['ORBITMAP_DATABASE_URL'];
    process.chdir(tmp);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(cwd);
    for (const [key, value] of [['ORBITMAP_CONFIG_HOME', saved.home], ['ORBITMAP_DATABASE_URL', saved.url]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  it('warns on stderr when the URL came from a flag, without echoing it', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const flags of [{ postgres: 'postgres://u:hunter2@127.0.0.1:1/x' }, { databaseUrl: 'postgres://u:hunter2@127.0.0.1:1/x' }]) {
      err.mockClear();
      await postgresInit(flags, deps()).catch(() => undefined); // connection refused: irrelevant here
      const text = err.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(text).toContain('ORBITMAP_DATABASE_URL');
      expect(text).not.toContain('hunter2');
    }
  });

  it('does not warn when the URL comes from ORBITMAP_DATABASE_URL', async () => {
    process.env['ORBITMAP_DATABASE_URL'] = 'postgres://u:hunter2@127.0.0.1:1/x';
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await postgresInit({ postgres: true }, deps()).catch(() => undefined);
    expect(err.mock.calls.map((c) => c.join(' ')).join('\n')).not.toContain('command line');
  });

  it('ORBITMAP_MODE=postgres does not make a fresh folder a set-up one', async () => {
    vi.stubEnv('ORBITMAP_MODE', 'postgres');
    process.env['ORBITMAP_DATABASE_URL'] = 'postgres://u:hunter2@127.0.0.1:1/x';
    // it gets as far as connecting
    await expect(postgresInit({ postgres: true, area: 'web' }, deps())).rejects.toMatchObject({ code: 'POSTGRES_CONNECTION_FAILED' });
    vi.unstubAllEnvs();
  });

  it('--import-files in a folder without a files workspace is refused before any connection', async () => {
    await expect(postgresInit({ importFiles: true, postgres: 'postgres://u:p@127.0.0.1:1/x' }, deps())).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });
});

describe('promptSecret', () => {
  it('keeps leading and trailing spaces of a piped secret, while prompt() still trims', async () => {
    const { promptSecret, prompt, closePrompts } = await import('../src/commands/init.js');
    const input = new PassThrough();
    const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', { value: input, configurable: true });
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      input.end('  pa ss  \n  name  \n');
      expect(await promptSecret('Secret')).toBe('  pa ss  ');
      expect(await prompt('Name')).toBe('name');
    } finally {
      out.mockRestore();
      closePrompts();
      Object.defineProperty(process, 'stdin', original);
    }
  });
});
