/**
 * Scale and latency budget: a team database with 5 000 tasks and
 * 20 000 work logs, every common command through the BUILT CLI, directly (0 ms) and over a
 * simulated 50 ms link (a TCP proxy in this process adding 25 ms each way), with the round trips
 * and the bytes counted at the proxy.
 *
 * The budget of each command is stated as what it costs in the code:
 *
 *   round trips = 6 fixed + 2 per transaction (BEGIN, COMMIT) + 1 per query in it
 *   fixed 6     = TCP/auth 3, schema probe 1, workspace row 1, people+header 1
 *   time        = round trips x 50 ms + `local` (node start-up, JSON, rendering: ~150 ms idle)
 *   bytes       = what the server sends: a task scan is ~330 B per task of the area (O(tasks))
 *
 * Round trips and bytes are deterministic and asserted tightly (cap = measured + a little room);
 * time is asserted with the formula plus a `local` allowance that tolerates a busy runner.
 *
 * Opt-in (heavy, ~45 s): ORBITMAP_PG_SCALE=1 (`npm run test:pg:scale`). Without it the file prints
 * a visible skip notice. Seeding goes through a member login with every trigger enabled (actor
 * stamping and the `changes` trail are part of the real write cost), in a few bulk statements.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCli, createProject, jsonOf, runCli, type CliProject, type CliRun, type CliWho } from './cli-support.js';
import { startLatencyProxy, type LatencyProxy } from './latency-proxy.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

const scaleOn = process.env['ORBITMAP_PG_SCALE'] === '1';
if (pgAvailable && !scaleOn) {
  console.warn(
    '\n!! POSTGRES SCALE BUDGET SKIPPED — set ORBITMAP_PG_SCALE=1 to seed 5 000 tasks / 20 000 logs and measure.\n',
  );
}

const TASKS = 5000;
const LOGS = 20000;
const ONE_WAY_MS = 25;

interface Budget {
  /** Most round trips the command may take (see the formula above). */
  trips: number;
  /** Most kilobytes the server may send. */
  kb: number;
  /** Time allowed on top of `trips x 50 ms`: node start-up, parsing, rendering, runner noise. */
  localMs: number;
}

interface Measure {
  command: string;
  ms0: number;
  trips50: number;
  ms50: number;
  kbDown: number;
}

describe.skipIf(!pgAvailable || !scaleOn)('postgres scale and latency budget (5 000 tasks, 20 000 logs, 50 ms link)', { timeout: 120_000 }, () => {
  let ws: TeamWorkspace;
  let project: CliProject;
  let proxy: LatencyProxy;
  let direct: CliWho;
  let slow: CliWho;
  let handshakeTrips = 0;
  const table: Measure[] = [];
  const targets = { busy: '', status: '', logTarget: '', startById: '', doc: 'handbook' };

  async function seed(): Promise<void> {
    const as = await ws.db.open(ws.people[0]!.role);
    const as2 = await ws.db.open(ws.people[1]!.role);
    await as.query(`SET orbitmap.client = 'seed'`);
    await as2.query(`SET orbitmap.client = 'seed'`);
    const area = (await as.query(`SELECT id FROM orbitmap.areas WHERE slug = 'web'`)).rows[0]!['id'] as string;
    await as.query(`
      CREATE FUNCTION pg_temp.code_of(n bigint) RETURNS text LANGUAGE sql IMMUTABLE AS $$
        SELECT string_agg(substr('abcdefghjkmnpqrstuvwxyz23456789', ((n / (31::numeric ^ k)::bigint) % 31)::int + 1, 1), '' ORDER BY k DESC)
        FROM generate_series(0, 5) k $$`);
    await as.query(`INSERT INTO orbitmap.entity_codes (code, kind) SELECT pg_temp.code_of(n), 'mission' FROM generate_series(1, 30) n`);
    await as.query(`INSERT INTO orbitmap.entity_codes (code, kind) SELECT pg_temp.code_of(n + 1000), 'intent' FROM generate_series(1, 300) n`);
    await as.query(`INSERT INTO orbitmap.entity_codes (code, kind) SELECT pg_temp.code_of(n + 10000), 'task' FROM generate_series(1, ${TASKS}) n`);
    await as.query(`
      INSERT INTO orbitmap.missions (code, name, status, outcome, description)
      SELECT pg_temp.code_of(n), 'Seed mission ' || n, CASE WHEN n = 1 THEN 'active' WHEN n % 3 = 0 THEN 'completed' ELSE 'new' END,
             '1. Outcome of mission ' || n, repeat('Mission description paragraph. ', 10)
      FROM generate_series(1, 30) n`);
    await as.query(`
      WITH m AS (SELECT array_agg(id ORDER BY code) a FROM orbitmap.missions)
      INSERT INTO orbitmap.intents (code, name, status, outcome, design, plan, mission_id)
      SELECT pg_temp.code_of(n + 1000), 'Seed intent ' || n,
             (ARRAY['new','design','plan','build','build','in_review','done','done','cancelled'])[n % 9 + 1],
             '1. Outcome ' || n || ' is reached', repeat('Design notes for the intent. ', 30), repeat('Plan notes for the intent. ', 30),
             CASE WHEN n % 2 = 0 THEN m.a[n % 30 + 1] END
      FROM generate_series(1, 300) n, m`);
    await as.query(`INSERT INTO orbitmap.intent_areas (intent_id, area_id) SELECT id, $1 FROM orbitmap.intents`, [area]);
    await as.query(
      `
      WITH ia AS (SELECT array_agg(id ORDER BY code) a FROM orbitmap.intents)
      INSERT INTO orbitmap.tasks (code, area_id, title, description, status, priority, intent_id, assigned_user_id, sort_order, agent_instructions)
      SELECT pg_temp.code_of(n + 10000), $1, 'Seed task ' || n || ' ' || md5(n::text),
             repeat('Description paragraph of seeded task ' || n || '. ', 20),
             s, (ARRAY['critical','high','medium','low'])[n % 4 + 1],
             CASE WHEN n % 5 < 3 THEN ia.a[n % 300 + 1] END,
             CASE WHEN s = 'todo' AND n % 5 <> 0 THEN NULL ELSE (ARRAY[$2, $3])[n % 2 + 1]::uuid END,
             n, 'Instructions for the agent working on task ' || n
      FROM (SELECT n, (ARRAY['done','done','done','done','done','done','done','done','done','done','done','done',
                             'cancelled','todo','todo','todo','in_progress','in_review','backlog','blocked'])[n % 20 + 1] AS s
            FROM generate_series(1, ${TASKS}) n) q, ia`,
      [area, ws.people[0]!.userId, ws.people[1]!.userId],
    );
    for (const [conn, parity] of [[as, 0], [as2, 1]] as const) {
      await conn.query(
        `INSERT INTO orbitmap.work_logs (task_id, type, content)
         SELECT t.id, 'note', 'Seed work log ' || g || ' on ' || t.code || ': ' || md5(g::text) || ' ' || repeat('detail ', 8)
         FROM generate_series(1, ${LOGS}) g
         JOIN (SELECT id, code, row_number() OVER (ORDER BY code) rn FROM orbitmap.tasks) t ON t.rn = (g % ${TASKS}) + 1
         WHERE g % 2 = $1`,
        [parity],
      );
    }
    // the documents: a big handbook, and a shelf of small ones
    await as.query(
      `INSERT INTO orbitmap.documents (slug, title, type, content, context)
       VALUES ('handbook', 'Team handbook', 'guide',
         '# Handbook' || E'\\n\\n' || (SELECT string_agg('## Section ' || g || E'\\n\\n' || repeat('Paragraph text of the handbook. ', 40), E'\\n\\n' ORDER BY g) FROM generate_series(1, 60) g),
         'Read first')`,
    );
    await as.query(
      `INSERT INTO orbitmap.documents (slug, title, type, content)
       SELECT 'note-' || g, 'Shelf note ' || g, 'other', '# Note ' || g || E'\\n\\n' || repeat('Small document. ', 30) FROM generate_series(1, 100) g`,
    );
    await as.query(
      `INSERT INTO orbitmap.document_versions (document_id, version, kind, title, content)
       SELECT id, 1, 'content', title, content FROM orbitmap.documents`,
    );
    await as.query(
      `INSERT INTO orbitmap.document_areas (document_id, area_id) SELECT id, $1 FROM orbitmap.documents WHERE slug <> 'handbook'`,
      [area],
    );
    // big task: the measured one carries 300 extra log lines, like a task worked on for weeks
    const mine = (
      await ws.owner.query(
        `SELECT code FROM orbitmap.tasks WHERE status = 'in_progress' AND assigned_user_id = $1 ORDER BY code LIMIT 3`,
        [ws.people[0]!.userId],
      )
    ).rows.map((r) => r['code'] as string);
    targets.busy = `TS-${mine[0]}`;
    targets.status = `TS-${mine[1]}`;
    targets.logTarget = `TS-${mine[0]}`;
    await as.query(
      `INSERT INTO orbitmap.work_logs (task_id, type, content)
       SELECT t.id, 'note', 'Long-running task progress entry ' || g || ' ' || md5((g * 7)::text) FROM generate_series(1, 300) g,
         (SELECT id FROM orbitmap.tasks WHERE code = $1) t`,
      [mine[0]],
    );
    targets.startById = `TS-${
      (await ws.owner.query(`SELECT code FROM orbitmap.tasks WHERE status = 'todo' AND assigned_user_id IS NULL ORDER BY code DESC LIMIT 1`)).rows[0]!['code']
    }`;
    // a real database has been analysed by autovacuum long before anyone measures it
    await ws.owner.query('VACUUM ANALYZE');
  }

  beforeAll(async () => {
    buildCli();
    ws = await createTeamWorkspace(['Anna', 'Boris']);
    await ws.adapter(0).adapter.createArea({ name: 'Web' });
    const t0 = Date.now();
    await seed();
    console.log(`scale: seeded ${TASKS} tasks and ${LOGS} logs in ${Date.now() - t0} ms`);
    project = createProject('web');
    const u = new URL(ws.people[0]!.url);
    proxy = await startLatencyProxy({ host: u.hostname, port: Number(u.port || 5432) }, ONE_WAY_MS);
    const viaProxy = new URL(ws.people[0]!.url);
    viaProxy.hostname = '127.0.0.1';
    viaProxy.port = String(proxy.port);
    direct = { url: ws.people[0]!.url, home: project.home('direct'), agent: 'claude-code' };
    slow = { url: viaProxy.toString(), home: project.home('slow'), agent: 'claude-code' };
  }, 600_000);

  afterAll(async () => {
    console.log(
      '\nscale budget: command | ms @0ms | round trips | ms @50ms | KB from server\n' +
        table.map((m) => `  ${m.command.padEnd(28)} ${String(m.ms0).padStart(6)} ${String(m.trips50).padStart(5)} ${String(m.ms50).padStart(6)} ${String(m.kbDown).padStart(7)}`).join('\n'),
    );
    await proxy?.close();
    project?.cleanup();
    await ws?.drop();
  });

  /** One command at 0 ms and at 50 ms (median of `runs` for reads; `args` may be a factory for writes). */
  async function measure(
    label: string,
    args: () => string[],
    budget: Budget,
    runs = 3,
  ): Promise<void> {
    const sample = async (who: CliWho): Promise<{ r: CliRun; trips: number; kb: number }> => {
      proxy.reset();
      const r = await runCli(project, who, args());
      const stats = proxy.stats();
      expect(r.status, `${label}\n${r.all}`).toBe(0);
      return { r, trips: stats.trips, kb: Math.round(stats.bytesDown / 1024) };
    };
    // a marker in the server log (log_statement=all) to read one command's SQL between two markers
    await ws.owner.query(`SELECT 'scale-trace: ${label.replace(/'/g, '')}'`);
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const fast: Array<{ ms: number; trips: number }> = [];
    const slowRuns: Array<{ ms: number; trips: number; kb: number }> = [];
    for (let i = 0; i < runs; i++) {
      const s = await sample(slow);
      slowRuns.push({ ms: s.r.ms, trips: s.trips, kb: s.kb });
    }
    for (let i = 0; i < runs; i++) {
      const r = await runCli(project, direct, args());
      expect(r.status, `${label}\n${r.all}`).toBe(0);
      fast.push({ ms: r.ms, trips: 0 });
    }
    const m: Measure = {
      command: label,
      ms0: median(fast.map((x) => x.ms)),
      trips50: median(slowRuns.map((x) => x.trips)),
      ms50: median(slowRuns.map((x) => x.ms)),
      kbDown: median(slowRuns.map((x) => x.kb)),
    };
    table.push(m);
    expect.soft(m.trips50, `${label}: round trips`).toBeLessThanOrEqual(budget.trips);
    expect.soft(m.kbDown, `${label}: KB from the server`).toBeLessThanOrEqual(budget.kb);
    // Wall-clock time on a shared CI runner is noisy: round trips and KB are the proof there;
    // the time budget is asserted on a developer machine and reported in CI.
    if (!process.env['CI']) {
      expect.soft(m.ms50, `${label}: ms at 50 ms RTT`).toBeLessThanOrEqual(budget.trips * 50 + budget.localMs);
    }
  }

  it('connection handshake cost (for reading the numbers)', async () => {
    const { default: pg } = await import('pg');
    proxy.reset();
    const client = new pg.Client({ connectionString: slow.url });
    await client.connect();
    const afterConnect = proxy.stats().trips;
    await client.query('SELECT 1');
    handshakeTrips = afterConnect;
    const afterQuery = proxy.stats().trips;
    await client.end();
    console.log(`scale: connect = ${afterConnect} round trips, one query = ${afterQuery - afterConnect}`);
    expect(afterQuery - afterConnect).toBe(1);
  });

  // trips = 6 + 2 per transaction + queries. Comments: queries in the command's own transaction(s).
  const LOCAL = 700;
  // context: areas, missions, intents, tasks (light scan), issues, documents = 1 read tx, 6 queries
  it('context', () => measure('context', () => ['context', '--json'], { trips: 17, kb: 3000, localMs: LOCAL }));
  // tasks: one page = areas, light scan, the 30 descriptions of the page
  it('tasks (default list)', () => measure('tasks', () => ['tasks', '--json'], { trips: 14, kb: 2200, localMs: LOCAL }));
  // tasks --all: 1 000 open tasks in pages of 100 = 10 pages x (2 + 3 queries) + the fixed part
  it('tasks --all', () => measure('tasks --all', () => ['tasks', '--all', '--json'], { trips: 62, kb: 22000, localMs: 2500 }));
  // get: task, its log, the area's tasks (light), documents
  it('get <task>', () => measure('get TS-x (busy task)', () => ['get', targets.busy, '--json'], { trips: 17, kb: 2500, localMs: LOCAL }));
  it('doc (toc)', () => measure('doc handbook', () => ['doc', targets.doc, '--json'], { trips: 13, kb: 120, localMs: LOCAL }));
  it('doc --full', () => measure('doc handbook --full', () => ['doc', targets.doc, '--full', '--json'], { trips: 13, kb: 120, localMs: LOCAL }));
  it('intents', () => measure('intents', () => ['intents', '--json'], { trips: 12, kb: 800, localMs: LOCAL }));
  it('missions', () => measure('missions', () => ['missions', '--json'], { trips: 12, kb: 50, localMs: LOCAL }));
  let n = 0;
  // writes: the workspace lock, the record, its links, the log, then the re-read the API shape needs
  it('log', () => measure('log TS-x', () => ['log', targets.logTarget, `Measured log entry ${++n} ${Math.random().toString(36).slice(2)} about timing`, '--json'], { trips: 23, kb: 200, localMs: LOCAL }, 1));
  it('status', () => measure('status TS-x in_review', () => ['status', targets.status, n++ % 2 === 0 ? 'in_review' : 'in_progress', '--json'], { trips: 26, kb: 2500, localMs: LOCAL }, 1));
  it('start TS-x', () => measure('start TS-x', () => ['start', targets.startById, '--json'], { trips: 26, kb: 2500, localMs: LOCAL }, 1));
  // start (no id) plans first: all todo tasks in one light scan beside the context, then starts the pick
  it('start (auto-pick)', () => measure('start (auto-pick)', () => ['start', '--json'], { trips: 41, kb: 4800, localMs: 1200 }, 1));
});
