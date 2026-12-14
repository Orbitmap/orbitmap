/**
 * Postgres mode end to end: the BUILT CLI as a subprocess, a project directory with
 * `.orbitmap/config.json` {mode: postgres, database, area}, per-person credentials in a temp
 * HOME (never the real `~/.orbitmap`), and a migrated database with two registered people.
 * Checks the task lifecycle (verified in the rows by an independent SQL read as the schema owner,
 * not through the CLI's own store), that changes are attributed to the right person and agent
 * label, and that no output of any command ever contains a password or a connection URL.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = join(root, 'dist', 'index.js');

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  all: string;
}

describe.skipIf(!pgAvailable)('postgres mode: the CLI end to end', () => {
  let ws: TeamWorkspace;
  let tmp: string;
  let project: string;
  let databaseKey: string;
  const passwords: string[] = [];
  const homes: string[] = [];

  /** Write `credentials.json` (0600) for one person into their own config home. */
  function homeFor(index: number, url?: string): string {
    const dir = join(tmp, `home-${index}-${homes.length}`);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'credentials.json');
    writeFileSync(file, JSON.stringify({ databases: { [databaseKey]: { url: url ?? ws.people[index]!.url } } }));
    chmodSync(file, 0o600);
    homes.push(dir);
    return dir;
  }

  function run(args: string[], home: string, env: Record<string, string | undefined> = {}): Run {
    const res = spawnSync(process.execPath, [cli, ...args], {
      cwd: project,
      encoding: 'utf8',
      env: {
        PATH: process.env['PATH'],
        HOME: tmp,
        ORBITMAP_CONFIG_HOME: home,
        ORBITMAP_NO_UPDATE_CHECK: '1',
        ...env,
      } as NodeJS.ProcessEnv,
    });
    const out = { status: res.status, stdout: res.stdout, stderr: res.stderr, all: `${res.stdout}\n${res.stderr}` };
    // the invariant of the whole file: nothing a command prints carries a secret
    for (const password of passwords) expect(out.all).not.toContain(password);
    expect(out.all).not.toMatch(/postgres(ql)?:\/\//);
    return out;
  }

  const json = (r: Run): any => JSON.parse(r.stdout);
  const ok = (r: Run): Run => {
    expect(r.status, r.all).toBe(0);
    return r;
  };

  beforeAll(async () => {
    const built = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc')], {
      cwd: root,
      encoding: 'utf8',
    });
    if (built.status !== 0) throw new Error(`build failed:\n${built.stdout}${built.stderr}`);

    ws = await createTeamWorkspace(['Anna', 'Boris']);
    await ws.adapter(0).adapter.createArea({ name: 'Web' });
    for (const person of ws.people) passwords.push(person.role.password);

    tmp = mkdtempSync(join(tmpdir(), 'orbitmap-pgmode-e2e-'));
    project = join(tmp, 'project');
    mkdirSync(join(project, '.orbitmap'), { recursive: true });
    const u = new URL(ws.people[0]!.url);
    databaseKey = `${u.host}${u.pathname}`;
    writeFileSync(
      join(project, '.orbitmap', 'config.json'),
      JSON.stringify({ mode: 'postgres', database: databaseKey, area: 'web' }),
    );
  }, 120_000);

  afterAll(async () => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    await ws?.drop();
  });

  it('context: mode, host, database, schema version and the person — no secrets', () => {
    const anna = homeFor(0);
    const result = run(['context', '--json'], anna, { ORBITMAP_AGENT: 'claude-code' });
    expect(result.status).toBe(0);
    const out = json(result);
    const u = new URL(ws.people[0]!.url);
    expect(out.mode).toBe('postgres');
    expect(out.database).toMatchObject({ host: u.host, name: u.pathname.slice(1), source: 'credentials' });
    expect(out.database.schema_version).toBeGreaterThanOrEqual(1);
    expect(out.person).toMatchObject({ name: 'Anna', email: 'anna@example.test', number: ws.people[0]!.number });
    expect(out.resolved_area).toBe('web');
    expect(out.area_source).toBe('project-config');

    const text = run(['context'], anna);
    expect(text.stdout).toMatch(/Mode:\s+postgres/);
    expect(text.stdout).toContain(`Database:  ${u.host}/${u.pathname.slice(1)} (schema `);
    expect(text.stdout).toContain('Person:    Anna <anna@example.test>');
  });

  it("context reports the database's own workspace, not a leftover cloud `workspace` of the project config", () => {
    const anna = homeFor(0);
    const config = join(project, '.orbitmap', 'config.json');
    const original = readFileSync(config, 'utf8');
    try {
      const expected = json(run(['context', '--json'], anna)).workspace;
      expect(expected.slug).toBeTruthy();
      writeFileSync(config, JSON.stringify({ ...JSON.parse(original), workspace: 'leftover-cloud-workspace' }));
      const out = json(run(['context', '--json'], anna));
      expect(out.workspace).toEqual(expected);
      expect(run(['context'], anna).stdout).not.toContain('leftover-cloud-workspace');
    } finally {
      writeFileSync(config, original);
    }
  });

  it('create → tasks → start → log → status --delivery → tasks --json, attributed to the person and the agent label', async () => {
    const anna = homeFor(0);
    const boris = homeFor(1);
    const asAnna = { ORBITMAP_AGENT: 'claude-code' };
    const asBoris = { ORBITMAP_AGENT: 'codex' };
    const [annaRow, borisRow] = ws.people;

    const created = ok(
      run(
        [
          'create', 'Refactor auth middleware',
          '--desc', 'Split the token check out of the handler.',
          '--priority', 'high',
          '--branch', 'feature/refactor-auth',
          '--instructions', 'Use the existing middleware test harness.',
          '--json',
        ],
        anna,
        asAnna,
      ),
    );
    const number: string = json(created).data.display_number;
    expect(number).toMatch(/^TS-[abcdefghjkmnpqrstuvwxyz23456789]{6}$/);

    const row = async () =>
      (
        await ws.owner.query(
          `SELECT t.*, a.slug AS area_slug FROM orbitmap.tasks t JOIN orbitmap.areas a ON a.id = t.area_id WHERE t.code = $1`,
          [number.slice(3)],
        )
      ).rows[0]!;
    let task = await row();
    expect(task).toMatchObject({
      title: 'Refactor auth middleware',
      status: 'todo',
      priority: 'high',
      branch_name: 'feature/refactor-auth',
      delivery_status: null,
      parent_task_id: null,
      intent_id: null,
      mission_id: null,
      area_slug: 'web',
      created_by: annaRow!.userId,
      // created unassigned, as in a cloud team account (files mode assigns the local agent instead)
      assigned_user_id: null,
      description: 'Split the token check out of the handler.',
    });
    expect(task['agent_instructions']).toContain('middleware test harness');

    // a colleague sees it
    expect(ok(run(['tasks', '--json'], boris, asBoris)).stdout).toContain('Refactor auth middleware');

    // start: auto-pick takes the only (unassigned) todo task and claims it
    const started = ok(run(['start'], anna, asAnna));
    expect(started.stdout).toContain('Refactor auth middleware');
    expect(started.stdout).toContain('middleware test harness');
    task = await row();
    expect(task['status']).toBe('in_progress');
    expect(task['assigned_user_id']).toBe(annaRow!.userId);

    ok(run(['log', number, 'Chose webhooks over polling: lower latency, avoids rate limits.', '--type', 'decision'], anna, asAnna));
    // a colleague adds to the log of Anna's task, under his own login and tool
    ok(run(['log', number, 'Reviewed the choice and found it sound.', '--json'], boris, asBoris));
    const logs = async () =>
      (await ws.owner.query(`SELECT type, content, author_id, client FROM orbitmap.work_logs WHERE task_id = $1 ORDER BY id`, [task['id']])).rows;
    const before = await logs();
    const decision = before.findIndex((l) => l['content'].includes('Chose webhooks over polling'));
    const review = before.findIndex((l) => l['content'].includes('Reviewed the choice'));
    expect(decision).toBeGreaterThanOrEqual(0);
    expect(decision).toBeLessThan(review); // append-only, in order
    expect(before[decision]).toMatchObject({ type: 'decision', author_id: annaRow!.userId, client: 'claude-code' });
    expect(before[review]).toMatchObject({ author_id: borisRow!.userId, client: 'codex' });

    const status = ok(run(['status', number, 'in_review', '--delivery', 'on_branch'], anna, asAnna));
    expect(status.stdout).toContain('in_review');
    task = await row();
    expect(task['status']).toBe('in_review');
    expect(task['delivery_status']).toBe('on_branch');
    // a status write keeps the existing log and appends its authored status_change entry
    const after = await logs();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((l) => l['content']).join('\n')).toContain('Status changed from in_progress to in_review');
    expect(task['updated_at'].getTime()).toBeGreaterThan(task['created_at'].getTime());

    // every change of the task is Anna's, with her tool's label
    const changes = (
      await ws.owner.query(`SELECT action, actor_id, client FROM orbitmap.changes WHERE entity = 'tasks' AND entity_id = $1 ORDER BY id`, [task['id']])
    ).rows;
    expect(changes[0]).toMatchObject({ action: 'insert' });
    expect(changes.length).toBeGreaterThanOrEqual(3);
    for (const change of changes) expect(change).toMatchObject({ actor_id: annaRow!.userId, client: 'claude-code' });

    const listed = json(ok(run(['tasks', '--json', '--status', 'in_review'], anna))) as { data: Array<Record<string, unknown>> };
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({
      display_number: number,
      title: 'Refactor auth middleware',
      status: 'in_review',
      priority: 'high',
      delivery_status: 'on_branch',
      branch_name: 'feature/refactor-auth',
    });
    expect(listed.data[0]!['id']).toBe(task['id']);
    // the default filter (todo, in_progress) no longer matches it
    expect((json(ok(run(['tasks', '--json'], anna))) as { data: unknown[] }).data).toHaveLength(0);
  }, 60_000);

  it('ORBITMAP_DATABASE_URL overrides the stored entry; a wrong stored password is never shown', () => {
    const wrong = new URL(ws.people[0]!.url);
    wrong.password = 'definitely-wrong-pw-marker';
    passwords.push('definitely-wrong-pw-marker');
    const broken = homeFor(0, wrong.toString());

    const refused = run(['context'], broken);
    expect(refused.status).toBe(1);
    expect(refused.all).toMatch(/POSTGRES_(CONNECTION_FAILED|ACCESS_DENIED)/);

    const overridden = run(['context', '--json'], broken, { ORBITMAP_DATABASE_URL: ws.people[1]!.url });
    expect(overridden.status).toBe(0);
    expect(json(overridden)).toMatchObject({ person: { name: 'Boris' }, database: { source: 'env' } });
  });

  it('doctor shows the connection and person; operator notices appear there and not in other commands', () => {
    const anna = homeFor(0);
    const doctor = run(['doctor'], anna, { ORBITMAP_AGENT: 'claude-code' });
    expect(doctor.status).toBe(0);
    expect(doctor.stdout).toMatch(/Mode:\s+postgres/);
    expect(doctor.stdout).toContain('Person:    Anna <anna@example.test>');
    expect(doctor.stdout).toContain('Agent:     claude-code');
    // the throwaway database keeps CONNECT open to PUBLIC: that notice is doctor's, once
    expect(doctor.stdout).toContain('Notices:');
    expect(doctor.stdout).toMatch(/CONNECT/);

    const asJson = json(run(['doctor', '--json'], anna));
    expect(asJson.notices.length).toBeGreaterThan(0);

    for (const args of [['context'], ['tasks']]) {
      expect(run(args, anna).all).not.toMatch(/CONNECT/);
    }
  });
});
