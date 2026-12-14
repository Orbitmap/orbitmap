/**
 * `orbitmap init --postgres`, `db` and `team` end to end: the BUILT CLI as
 * subprocesses in temp project dirs with fake HOMEs (never the real `~/.orbitmap`), against
 * throwaway databases. Invariant of the whole file: no password and no connection URL of a real
 * login ever appears in anything a command prints or writes to a committable file.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { connect, createTestDatabase, pgAvailable, urlFor, type TestDatabase } from './support.js';
import { plainUrl } from './team-support.js';

const interactive = vi.hoisted(() => ({ value: false }));
vi.mock('../../src/write-target.js', async (original) => ({
  ...(await original<typeof import('../../src/write-target.js')>()),
  canAskUser: () => interactive.value,
}));

/** `once` makes the next import fail, as a lost connection would; `after` runs when an import is through. */
const importFails = vi.hoisted(() => ({ once: false, after: undefined as (() => void) | undefined }));
vi.mock('../../src/adapters/postgres/files-import.js', async (original) => {
  const real = await original<typeof import('../../src/adapters/postgres/files-import.js')>();
  return {
    ...real,
    importFilesWorkspace: async (...args: Parameters<typeof real.importFilesWorkspace>) => {
      if (importFails.once) {
        importFails.once = false;
        throw new Error('connection lost');
      }
      const result = await real.importFilesWorkspace(...args);
      importFails.after?.();
      importFails.after = undefined;
      return result;
    },
  };
});

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = join(root, 'dist', 'index.js');

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  all: string;
}

const rand = () => randomBytes(4).toString('hex');

describe.skipIf(!pgAvailable)('postgres mode: init, db and team commands', () => {
  let tmp: string;
  let db: TestDatabase;
  let adminUrl: string;
  const secrets: string[] = [];
  const extraRoles: string[] = [];
  const bob = { login: `tb_bob_${rand()}`, password: `Bob-${rand()}-pw` };
  const anna = { url: '', home: '', project: '' };
  const boris = { url: '', home: '', project: '' };

  function dirs(label: string): { home: string; project: string } {
    const home = join(tmp, `home-${label}`);
    const project = join(tmp, `project-${label}`);
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    return { home, project };
  }

  function run(
    args: string[],
    who: { home: string; project: string; url?: string },
    extra: { env?: Record<string, string | undefined>; input?: string } = {},
  ): Run {
    const env: Record<string, string | undefined> = {
      PATH: process.env['PATH'],
      HOME: tmp,
      ORBITMAP_CONFIG_HOME: who.home,
      ORBITMAP_NO_UPDATE_CHECK: '1',
      ...(who.url ? { ORBITMAP_DATABASE_URL: who.url } : {}),
      ...extra.env,
    };
    const res = spawnSync(process.execPath, [cli, ...args], {
      cwd: who.project,
      encoding: 'utf8',
      env: env as NodeJS.ProcessEnv,
      ...(extra.input !== undefined ? { input: extra.input } : {}),
    });
    const out = { status: res.status, stdout: res.stdout, stderr: res.stderr, all: `${res.stdout}\n${res.stderr}` };
    for (const secret of secrets) expect(out.all).not.toContain(secret);
    return out;
  }
  const ok = (r: Run): Run => {
    expect(r.status, r.all).toBe(0);
    return r;
  };
  const json = (r: Run): any => JSON.parse(r.stdout);

  beforeAll(async () => {
    const built = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc')], {
      cwd: root,
      encoding: 'utf8',
    });
    if (built.status !== 0) throw new Error(`build failed:\n${built.stdout}${built.stderr}`);
    tmp = mkdtempSync(join(tmpdir(), 'orbitmap-pginit-e2e-'));
    db = await createTestDatabase();
    adminUrl = plainUrl(db.url);
    const adminPassword = new URL(db.url).password;
    if (adminPassword) secrets.push(adminPassword);
    secrets.push(bob.password);
    Object.assign(anna, dirs('anna'), { url: adminUrl });
    Object.assign(boris, dirs('boris'));
  }, 120_000);

  afterAll(async () => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    await db?.drop();
    if (extraRoles.length > 0) {
      const admin = await connect(plainUrl(urlFor(db.url, { database: 'postgres' })));
      for (const role of extraRoles) await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  });

  it('(a) the owner initialises an empty database non-interactively', async () => {
    const result = ok(
      run(
        ['init', '--postgres', '--name', 'Anna Owner', '--email', 'anna@example.test', '--workspace-name', 'Acme Team',
          '--area', 'web', '--no-skills'],
        anna,
      ),
    );
    expect(result.stdout).toContain('Workspace "Acme Team" created');

    const configFile = join(anna.project, '.orbitmap', 'config.json');
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
    const u = new URL(adminUrl);
    expect(config).toMatchObject({ mode: 'postgres', database: `${u.host}${u.pathname}`, areas: { '.': 'web' } });
    // nothing secret in anything committable
    for (const file of [configFile, join(anna.project, '.gitignore')]) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/postgres(ql)?:\/\//);
      if (u.password) expect(text).not.toContain(u.password);
    }
    expect(readFileSync(join(anna.project, '.gitignore'), 'utf8')).toContain('.orbitmap/link.json');
    // the URL lives in credentials.json (0600), in the fake config home
    const credentials = join(anna.home, 'credentials.json');
    expect(JSON.parse(readFileSync(credentials, 'utf8')).databases[`${u.host}${u.pathname}`].url).toContain('postgres');
    expect(statSync(credentials).mode & 0o777).toBe(0o600);

    // from here on the stored connection is used (no env override)
    const ctx = json(ok(run(['context', '--json'], { ...anna, url: undefined })));
    expect(ctx.mode).toBe('postgres');
    expect(ctx.workspace.name).toBe('Acme Team');
    expect(ctx.person).toMatchObject({ name: 'Anna Owner', email: 'anna@example.test' });
    expect(ctx.resolved_area).toBe('web');

    const owner = await db.open();
    const users = (await owner.query('SELECT name FROM orbitmap.users')).rows;
    expect(users).toEqual([{ name: 'Anna Owner' }]);
    const areas = (await owner.query('SELECT slug FROM orbitmap.areas')).rows;
    expect(areas).toEqual([{ slug: 'web' }]);
    const changes = (await owner.query(`SELECT 1 FROM orbitmap.changes WHERE entity = 'workspace'`)).rows;
    expect(changes.length).toBe(1);
  });

  it('(e) db migrate on a current database is a no-op; db status reports it', () => {
    const stored = { ...anna, url: undefined };
    const migrated = json(ok(run(['db', 'migrate', '--json'], stored)));
    expect(migrated).toMatchObject({ migrated: false });
    expect(migrated.from).toBe(migrated.to);
    expect(run(['db', 'migrate'], stored).stdout).toContain('nothing to do');
    const status = json(ok(run(['db', 'status', '--json'], stored)));
    expect(status).toMatchObject({ state: 'current', can_migrate: true });
    expect(status.schema_version).toBe(status.latest_version);
  });

  it('(b) team add bob, who joins with init and works next to the owner', async () => {
    const stored = { ...anna, url: undefined };
    const added = ok(
      run(['team', 'add', bob.login, '--name', 'Bob', '--email', 'bob@example.test', '--password-prompt', '--json'], stored, {
        input: `${bob.password}\n`,
      }),
    );
    expect(json(added).data).toMatchObject({ login: bob.login, name: 'Bob', role_created: true, member_role_granted: true });
    extraRoles.push(bob.login);

    // without a terminal and without --password-prompt there is no safe way to give a new login its password
    const refused = run(['team', 'add', `${bob.login}x`, '--name', 'X', '--email', 'x@example.test', '--json'], stored);
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stderr).error.code).toBe('POSTGRES_PASSWORD_REQUIRED');

    const list = json(ok(run(['team', 'list', '--json'], stored))).data;
    expect(list.map((p: any) => [p.name, p.active, p.you])).toEqual([
      ['Anna Owner', true, true],
      ['Bob', true, false],
    ]);
    expect(run(['team', 'list'], stored).stdout).toContain('(you)');

    // Bob joins: not the owner, so init only checks and maps this directory to the area
    Object.assign(boris, { url: urlFor(adminUrl, { user: bob.login, password: bob.password }) });
    const joined = ok(run(['init', '--postgres', '--area', 'web', '--no-skills'], boris));
    expect(joined.stdout).toContain('Connected to the workspace');
    const config = JSON.parse(readFileSync(join(boris.project, '.orbitmap', 'config.json'), 'utf8'));
    expect(config).toMatchObject({ mode: 'postgres', areas: { '.': 'web' } });
    expect(JSON.stringify(config)).not.toContain(bob.password);

    // a leftover area of an earlier setup must not outrank the new mapping
    const moved = { ...dirs('moved'), url: boris.url };
    mkdirSync(join(moved.project, '.orbitmap'));
    writeFileSync(join(moved.project, '.orbitmap', 'config.json'), JSON.stringify({ mode: 'cloud', area: 'old' }));
    writeFileSync(join(moved.project, '.orbitmap', 'link.json'), JSON.stringify({ area: 'older' }));
    ok(run(['init', '--postgres', '--area', 'web', '--no-skills'], moved));
    expect(json(ok(run(['context', '--json'], { ...moved, url: undefined }))).resolved_area).toBe('web');

    const bobStored = { ...boris, url: undefined };
    const annaTask = json(ok(run(['create', 'Owner task', '--json'], stored))).data.display_number;
    const bobTask = json(ok(run(['create', 'Bob task', '--json'], bobStored))).data.display_number;
    ok(run(['start', annaTask, '--json'], stored));
    ok(run(['start', bobTask, '--json'], bobStored));
    ok(run(['log', bobTask, 'Bob worked on this and wrote down what happened.', '--json'], bobStored));
    ok(run(['log', annaTask, 'Anna worked on this and wrote down what happened.', '--json'], stored));

    const owner = await db.open();
    const attribution = (
      await owner.query(
        `SELECT t.title, u.name FROM orbitmap.changes c JOIN orbitmap.users u ON u.id = c.actor_id
           JOIN orbitmap.tasks t ON t.id = c.entity_id WHERE c.entity = 'tasks' AND c.action = 'insert'`,
      )
    ).rows;
    expect(attribution).toEqual(
      expect.arrayContaining([
        { title: 'Owner task', name: 'Anna Owner' },
        { title: 'Bob task', name: 'Bob' },
      ]),
    );
  }, 30_000);

  it('a login that is a member but not a registered person is told to ask a teammate', async () => {
    const stray = await db.createRole();
    secrets.push(stray.password);
    const who = { ...dirs('stray'), url: plainUrl(stray.url) };
    const refused = run(['init', '--postgres', '--area', 'web', '--no-skills'], who);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('POSTGRES_NOT_REGISTERED');
    expect(refused.stderr).toContain('orbitmap team add');
    expect(existsSync(join(who.project, '.orbitmap', 'config.json'))).toBe(false);
    expect(existsSync(join(who.home, 'credentials.json'))).toBe(false);
  });

  it('init in a Postgres folder: refused unless --postgres names the same database', () => {
    const stored = { ...anna, url: undefined };
    const bare = run(['init', '--no-skills'], stored);
    expect(bare.status).toBe(1);
    expect(bare.stderr).toContain('INIT_REFUSED_POSTGRES');

    const before = readFileSync(join(anna.project, '.orbitmap', 'config.json'), 'utf8');
    const again = ok(run(['init', '--postgres', '--no-skills'], stored));
    expect(again.stdout).toContain('Connected to the workspace');
    expect(readFileSync(join(anna.project, '.orbitmap', 'config.json'), 'utf8')).toBe(before);

    const elsewhere = run(['init', '--postgres', '--no-skills'], {
      ...anna,
      url: urlFor(adminUrl, { database: 'some_other_db' }),
    });
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.stderr).toContain('INIT_REFUSED_POSTGRES');
    expect(elsewhere.stderr).toContain('never switches');
    expect(readFileSync(join(anna.project, '.orbitmap', 'config.json'), 'utf8')).toBe(before);
  });

  it('a set-up folder on an empty database gets a workspace with the areas it maps', async () => {
    const empty = await createTestDatabase();
    try {
      const u = new URL(plainUrl(empty.url));
      const who = { ...dirs('recreated'), url: u.toString() };
      mkdirSync(join(who.project, '.orbitmap'));
      // the key without the default port, as a person may write it, names the same database
      const host = u.port === '5432' ? u.hostname : u.host;
      writeFileSync(
        join(who.project, '.orbitmap', 'config.json'),
        JSON.stringify({ mode: 'postgres', database: `${host}${u.pathname}`, areas: { '.': 'web', api: 'api' } }),
      );
      // from a subfolder: the map is in the config above it
      const sub = join(who.project, 'api');
      mkdirSync(sub);
      ok(run(['init', '--postgres', '--name', 'Ann', '--email', 'ann@example.test', '--no-skills'], { ...who, project: sub }));
      const owner = await empty.open();
      expect((await owner.query('SELECT slug FROM orbitmap.areas ORDER BY slug')).rows).toEqual([{ slug: 'api' }, { slug: 'web' }]);
    } finally {
      await empty.drop();
    }
  }, 30_000);

  it('(c) team remove: the person is deactivated and their next command fails cleanly', async () => {
    const stored = { ...anna, url: undefined };
    const bobStored = { ...boris, url: undefined };
    ok(run(['tasks', '--json'], bobStored));

    expect(run(['team', 'remove', 'nobody'], stored).stderr).toContain('POSTGRES_MEMBER_NOT_FOUND');
    expect(run(['team', 'remove', '1'], stored).stderr).toContain('POSTGRES_MEMBER_REMOVE_SELF');

    const removed = json(ok(run(['team', 'remove', bob.login, '--json'], stored))).data;
    expect(removed).toMatchObject({ login: bob.login });
    const after = run(['tasks', '--json'], bobStored);
    expect(after.status).toBe(1);
    expect(after.stderr).toMatch(/Error|error/);
    expect(after.stderr).not.toMatch(/\n\s+at /); // no stack trace

    const list = json(ok(run(['team', 'list', '--json'], stored))).data;
    expect(list.find((p: any) => p.login === bob.login).active).toBe(false);
    // history stays attributed
    const owner = await db.open();
    const kept = (await owner.query(`SELECT 1 FROM orbitmap.tasks WHERE title = 'Bob task'`)).rows;
    expect(kept).toHaveLength(1);
    // adding him back is not silently supported
    const back = run(['team', 'add', bob.login, '--name', 'Bob', '--email', 'bob@example.test', '--json'], stored);
    expect(JSON.parse(back.stderr).error.code).toBe('POSTGRES_MEMBER_DEACTIVATED');
  });

  describe('(f) passwords at a terminal and in JSON, in process', () => {
    const logs: string[] = [];
    async function team(args: { json: boolean; passwordPrompt?: boolean }, login: string): Promise<void> {
      const { teamAddCommand } = await import('../../src/commands/team.js');
      const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logs.push(a.join(' ')));
      const saved = { url: process.env['ORBITMAP_DATABASE_URL'], home: process.env['ORBITMAP_CONFIG_HOME'] };
      process.env['ORBITMAP_DATABASE_URL'] = adminUrl;
      process.env['ORBITMAP_CONFIG_HOME'] = join(tmp, 'home-inproc');
      try {
        await teamAddCommand(login, { name: 'Dora', email: `${login}@example.test`, ...args });
      } finally {
        spy.mockRestore();
        if (saved.url === undefined) delete process.env['ORBITMAP_DATABASE_URL'];
        else process.env['ORBITMAP_DATABASE_URL'] = saved.url;
        if (saved.home === undefined) delete process.env['ORBITMAP_CONFIG_HOME'];
        else process.env['ORBITMAP_CONFIG_HOME'] = saved.home;
      }
    }

    it('a generated password is shown once, only at a terminal and never with --json', async () => {
      const dora = `tb_dora_${rand()}`;
      extraRoles.push(dora);
      interactive.value = true;
      process.exitCode = undefined;
      logs.length = 0;
      await team({ json: false }, dora);
      expect(process.exitCode).toBeUndefined();
      const lines = logs.filter((l) => l.includes('Generated password'));
      expect(lines).toHaveLength(1);
      const generated = lines[0]!.split(': ').pop()!;
      expect(generated.length).toBeGreaterThanOrEqual(20);
      expect(logs.filter((l) => l.includes(generated))).toHaveLength(1);
      // the generated password really works
      const as = await connect(urlFor(adminUrl, { user: dora, password: generated }));
      await as.end();

      const erin = `tb_erin_${rand()}`;
      extraRoles.push(erin);
      logs.length = 0;
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await team({ json: true }, erin);
      errors.mockRestore();
      expect(process.exitCode).toBe(1); // JSON gets no generated password, so a new login needs --password-prompt
      expect(logs.join('\n')).not.toMatch(/password/i);
      process.exitCode = undefined;
      interactive.value = false;
    });
  });

  it('(d) an owner without CREATEROLE: init prints the bootstrap SQL, the admin runs it, --member-role succeeds', async () => {
    const db2 = await createTestDatabase();
    const admin = await db2.open();
    const owner = await db2.createRole({ member: false });
    await admin.query(`GRANT CREATE ON DATABASE ${db2.name} TO ${owner.name}`);
    const ownerUrl = plainUrl(owner.url);
    secrets.push(owner.password);
    const who = { ...dirs('norole'), url: ownerUrl };
    const carol = { login: `tb_carol_${rand()}`, password: `Carol-${rand()}-pw` };
    secrets.push(carol.password);
    extraRoles.push(carol.login);
    try {
      // a new workspace cannot be created non-interactively without its first person; nothing is touched
      const nameless = run(['init', '--postgres', '--no-skills'], who);
      expect(nameless.status).toBe(1);
      expect(nameless.stderr).toContain('--name and --email');
      expect(existsSync(join(who.project, '.orbitmap', 'config.json'))).toBe(false);
      expect((await admin.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'orbitmap'`)).rows).toHaveLength(0);

      const flags = ['--name', 'Olivia', '--email', 'olivia@example.test', '--area', 'api', '--no-skills'];
      const first = run(['init', '--postgres', ...flags], who);
      expect(first.status).toBe(1);
      expect(first.stderr).toContain('POSTGRES_ROLE_BOOTSTRAP_REQUIRED');
      expect(first.stderr).toContain('--member-role');
      expect(existsSync(join(who.project, '.orbitmap', 'config.json'))).toBe(false);
      expect(existsSync(join(who.home, 'credentials.json'))).toBe(false);

      const role = /orbitmap_m_[0-9a-f]{16}/.exec(first.stderr)![0];
      const sql = [...new Set(first.stderr.split('\n').filter((l) => /^(CREATE ROLE|GRANT) /.test(l)))];
      expect(sql.length).toBe(2);
      for (const statement of sql) await admin.query(statement);
      extraRoles.push(role);

      ok(run(['init', '--postgres', '--member-role', role, ...flags], who));
      const stored = { ...who, url: undefined };
      expect(json(ok(run(['context', '--json'], stored))).person.name).toBe('Olivia');

      // team add without CREATEROLE: the admin SQL, a placeholder instead of the password, nothing changed
      const denied = run(['team', 'add', carol.login, '--name', 'Carol', '--email', 'carol@example.test', '--password-prompt', '--json'], stored, {
        input: `${carol.password}\n`,
      });
      expect(denied.status).toBe(1);
      const error = JSON.parse(denied.stderr).error;
      expect(error.code).toBe('POSTGRES_ADMIN_REQUIRED');
      expect(error.details.sql).toContain(`CREATE ROLE "${carol.login}" LOGIN PASSWORD '<password>'`);
      expect(error.details.sql).toContain(`GRANT "${role}" TO "${carol.login}"`);
      const none = await db2.open();
      expect((await none.query(`SELECT 1 FROM orbitmap.users WHERE db_role = '${carol.login}'`)).rows).toHaveLength(0);

      // the admin creates the login; the owner then only grants and registers
      await admin.query(`CREATE ROLE "${carol.login}" LOGIN PASSWORD '${carol.password}'`);
      const added = json(ok(run(['team', 'add', carol.login, '--name', 'Carol', '--email', 'carol@example.test', '--json'], stored))).data;
      expect(added).toMatchObject({ login: carol.login, role_created: false, member_role_granted: true });
      const carolHome = dirs('carol');
      ok(run(['init', '--postgres', '--area', 'api', '--no-skills'], { ...carolHome, url: urlFor(ownerUrl, { user: carol.login, password: carol.password }) }));
    } finally {
      // carol's membership was granted by the owner: drop her first, or the owner cannot be dropped
      await admin.query(`DROP ROLE IF EXISTS "${carol.login}"`);
      await db2.drop();
    }
  }, 30_000);

  describe('(g) a folder with a files workspace is offered the move of its work', () => {
    const PERSON = { name: 'Olga', email: 'olga@example.test' };
    let target: TestDatabase;
    let client: pg.Client;
    let who: { home: string; project: string; url: string };
    let printed: string[];
    let asked: string[];

    beforeEach(async () => {
      target = await createTestDatabase();
      client = await target.open();
      who = { ...dirs(`move-${rand()}`), url: plainUrl(target.url) };
      ok(run(['init', '--local', '--workspace-name', 'Acme', '--area', 'web', '--no-skills'], who));
      const config = configOf(who.project);
      writeFileSync(configPath(who.project), JSON.stringify({ ...config, areas: { '.': 'web', 'packages/api': 'web' } }));
      for (const title of ['One', 'Two']) ok(run(['create', title, '--json'], { ...who, url: undefined }));
      printed = [];
      asked = [];
    });
    afterEach(async () => {
      interactive.value = false;
      await target.drop();
    });

    const configPath = (project: string): string => join(project, '.orbitmap', 'config.json');
    const configOf = (project: string): any => JSON.parse(readFileSync(configPath(project), 'utf8'));
    const MOVE_QUESTION = /Move this work to Postgres\?/;

    /** `init` in this process with a person at the terminal; `answers` go to the move question, Enter to the rest. */
    async function atTerminal(answers: Array<string | (() => string)>, options: Record<string, unknown> = { postgres: true, ...PERSON }): Promise<void> {
      const { postgresInit } = await import('../../src/commands/init-postgres.js');
      const spies = (['log', 'error'] as const).map((channel) =>
        vi.spyOn(console, channel).mockImplementation((...a: unknown[]) => void printed.push(a.join(' '))),
      );
      const before = { cwd: process.cwd(), url: process.env['ORBITMAP_DATABASE_URL'], home: process.env['ORBITMAP_CONFIG_HOME'] };
      process.chdir(who.project);
      process.env['ORBITMAP_DATABASE_URL'] = who.url;
      process.env['ORBITMAP_CONFIG_HOME'] = who.home;
      try {
        await postgresInit(options, {
          interactive: true,
          ask: async (question, fallback) => {
            if (!MOVE_QUESTION.test(question)) return fallback ?? '';
            asked.push(question);
            const answer = answers.shift() ?? '';
            return typeof answer === 'string' ? answer : answer();
          },
          askSecret: async () => '',
          installSkills: async () => {},
        });
      } finally {
        for (const spy of spies) spy.mockRestore();
        process.chdir(before.cwd);
        if (before.url === undefined) delete process.env['ORBITMAP_DATABASE_URL'];
        else process.env['ORBITMAP_DATABASE_URL'] = before.url;
        if (before.home === undefined) delete process.env['ORBITMAP_CONFIG_HOME'];
        else process.env['ORBITMAP_CONFIG_HOME'] = before.home;
      }
    }
    const tasks = async (): Promise<number> =>
      Number((await client.query('SELECT count(*)::int AS n FROM orbitmap.tasks')).rows[0].n);
    const untouched = async (): Promise<void> => {
      expect(configOf(who.project).mode).toBe('local');
      expect(existsSync(join(who.home, 'credentials.json'))).toBe(false);
      expect((await client.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'orbitmap'`)).rows).toHaveLength(0);
    };

    it('has no default answer, and an unanswered question or a broken file leaves everything as it was', async () => {
      await expect(atTerminal(['', 'maybe', ''])).rejects.toThrow(/Nothing was written/);
      expect(asked).toHaveLength(3);
      expect(printed.join('\n')).toContain('This folder holds the files workspace "Acme": 2 tasks.');
      await untouched();

      writeFileSync(join(who.project, '.orbitmap', 'inbox', 'tasks', 'TS-aaaaa1.md'), '---\ntitle: Broken\n---\n');
      await expect(atTerminal(['y'])).rejects.toThrow(/TS-aaaaa1: /);
      await untouched();
    }, 30_000);

    it('a no sets up an empty workspace and is followed by the question on the next init, until a yes', async () => {
      await atTerminal(['n']);
      expect(printed.join('\n')).toContain('Nothing was moved. To move this work later, run `orbitmap init --postgres` here again.');
      expect(configOf(who.project)).toMatchObject({ mode: 'postgres', areas: { '.': 'web' } });
      expect(await tasks()).toBe(0);

      printed = [];
      await atTerminal(['y'], { postgres: true });
      expect(printed.join('\n')).toContain(
        `Moved to Postgres: 2 tasks. Your files are unchanged in ${join(who.project, '.orbitmap')}.`,
      );
      expect(await tasks()).toBe(2);

      asked = [];
      await atTerminal([], { postgres: true });
      expect(asked).toEqual([]);
    }, 30_000);

    it('a bare init in such a Postgres folder takes the Postgres path at a terminal only', async () => {
      ok(run(['init', '--postgres', '--name', 'Olga', '--email', 'olga@example.test', '--no-skills'], who));
      const scripted = run(['init', '--no-skills'], who);
      expect(scripted.status).toBe(1);
      expect(scripted.stderr).toContain('orbitmap init --postgres');

      const { initCommand, closePrompts } = await import('../../src/commands/init.js');
      const input = new PassThrough();
      const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
      Object.defineProperty(process, 'stdin', { value: input, configurable: true });
      const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const before = { cwd: process.cwd(), home: process.env['ORBITMAP_CONFIG_HOME'] };
      process.chdir(who.project);
      process.env['ORBITMAP_CONFIG_HOME'] = who.home;
      interactive.value = true;
      input.end('y\n');
      try {
        await initCommand({ skills: false, skipUpdateCheck: true });
      } finally {
        closePrompts();
        process.chdir(before.cwd);
        if (before.home === undefined) delete process.env['ORBITMAP_CONFIG_HOME'];
        else process.env['ORBITMAP_CONFIG_HOME'] = before.home;
        Object.defineProperty(process, 'stdin', original);
        out.mockRestore();
        log.mockRestore();
      }
      expect(await tasks()).toBe(2);
    }, 30_000);

    it('a move that fails after the workspace was created leaves a files project, and a rerun moves the work', async () => {
      importFails.once = true;
      await expect(atTerminal(['y'])).rejects.toThrow('connection lost');
      expect(printed.join('\n')).toContain('was created, but the local files were not moved');
      expect(configOf(who.project).mode).toBe('local');

      await atTerminal(['y']);
      expect(await tasks()).toBe(2);
      expect(configOf(who.project)).toMatchObject({ mode: 'postgres', areas: { '.': 'web', 'packages/api': 'web' } });
    }, 30_000);

    it('work added while the question is open is not left behind', async () => {
      const addAndAgree = (): string => {
        ok(run(['create', 'Three', '--json'], { ...who, url: undefined }));
        return 'y';
      };
      await expect(atTerminal([addAndAgree])).rejects.toMatchObject({ code: 'FILES_IMPORT_CHANGED' });
      expect(configOf(who.project).mode).toBe('local');

      // and what a command writes while the move is running is named
      const late = join('.orbitmap', 'inbox', 'tasks', 'TS-aaaaa9.md');
      importFails.after = () => writeFileSync(join(who.project, late), 'late');
      await atTerminal(['y']);
      expect(await tasks()).toBe(3);
      expect(printed.join('\n')).toMatch(/NOT in Postgres:\n {2}inbox\/tasks\/TS-aaaaa9\.md\n/);
    }, 30_000);

    it('a folder still on files after the work was moved joins with its directory map', async () => {
      const before = readFileSync(configPath(who.project));
      await atTerminal(['y']);
      writeFileSync(configPath(who.project), before); // a clone from before the move, or a setup cut short
      printed = [];

      await atTerminal([], { postgres: true });

      expect(printed.join('\n')).toContain('was moved to this database before');
      expect(configOf(who.project)).toMatchObject({ mode: 'postgres', areas: { '.': 'web', 'packages/api': 'web' } });
      expect(await tasks()).toBe(2);
    }, 30_000);

    it('moves the work from the project folder only, and never that of a workspace above another project', async () => {
      const root = who.project;
      const below = (path: string): string => {
        const dir = join(root, path);
        mkdirSync(join(dir, '.orbitmap'), { recursive: true });
        return dir;
      };
      who.project = below('packages/api');
      // as `init --local` in a subfolder leaves it
      writeFileSync(join(who.project, '.orbitmap', 'link.json'), JSON.stringify({ workspace: join(root, '.orbitmap') }));
      await atTerminal([]);
      expect(printed.join('\n')).toContain(`run \`orbitmap init --postgres\` in ${root}.`);

      printed = [];
      who.project = below('other');
      writeFileSync(configPath(who.project), readFileSync(configPath(join(root, 'packages/api'))));
      await atTerminal([], { postgres: true });
      expect(printed.join('\n')).not.toContain('Acme');
      expect(asked).toEqual([]);
      expect(await tasks()).toBe(0);
    }, 30_000);

    it('without a terminal only --import-files moves; a teammate learns who can, and is not asked once it is done', async () => {
      const flags = ['--postgres', '--name', 'Olga', '--email', 'olga@example.test', '--no-skills'];
      expect(ok(run(['init', ...flags], who)).stdout).toContain('Nothing was moved.');
      expect(await tasks()).toBe(0);

      // a teammate's clone of the project: the same files, another login
      const role = await target.createRole();
      secrets.push(role.password);
      await client.query('INSERT INTO orbitmap.users (name, email, db_role) VALUES ($1, $2, $3)', ['Ben', 'ben@example.test', role.name]);
      const ben = { ...dirs(`ben-${rand()}`), url: plainUrl(role.url) };
      cpSync(who.project, ben.project, { recursive: true });
      const ownerLogin = (await client.query('SELECT current_user::text AS me')).rows[0].me as string;
      const joined = ok(run(['init', '--postgres', '--no-skills'], ben)).stdout;
      expect(joined).toContain(`Only the workspace owner (login ${ownerLogin}) can move it`);
      expect(run(['init', '--import-files', '--no-skills'], ben).stderr).toContain('FILES_IMPORT_FORBIDDEN');
      expect(await tasks()).toBe(0);

      expect(ok(run(['init', '--import-files', '--no-skills'], who)).stdout).toContain('Moved to Postgres: 2 tasks.');
      expect(await tasks()).toBe(2);

      const again = ok(run(['init', '--import-files', '--no-skills'], who)).stdout;
      expect(again).toContain('was moved to this database before');
      expect(ok(run(['init', '--postgres', '--no-skills'], ben)).stdout).not.toMatch(/move/i);
      expect(await tasks()).toBe(2);
    }, 60_000);

    it('--import-files names a new workspace after the files workspace and keeps the directory map', async () => {
      ok(run(['init', '--import-files', '--name', 'Olga', '--email', 'olga@example.test', '--no-skills'], who));
      expect((await client.query('SELECT name FROM orbitmap.workspace')).rows).toEqual([{ name: 'Acme' }]);
      expect(configOf(who.project)).toMatchObject({ mode: 'postgres', areas: { '.': 'web', 'packages/api': 'web' } });
    }, 30_000);
  });
});
