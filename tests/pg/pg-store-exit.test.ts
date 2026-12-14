/**
 * The CLI never closes its Postgres connection: a command must still end promptly. The store
 * unrefs the socket while no transaction runs, so a spawned process that opened it, ran an adapter
 * method and printed its answer exits on its own. A control process holding a plain `pg.Client` the
 * same way hangs (and is killed), which proves the test can tell the difference.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
// inside node_modules so the compiled files resolve `pg` and `yaml` from the repo
const CACHE = join(ROOT, 'node_modules', '.cache', 'orbitmap-pg-exit-test');
// the compiled store finds the migrations at ../migrations, as in a published package
const BUILD = join(CACHE, 'dist');

function run(args: string[], env: Record<string, string>, killAfterMs: number): Promise<{ code: number | null; ms: number; stdout: string; killed: boolean }> {
  return new Promise((resolveRun, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let killed = false;
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stdout += String(chunk); });
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, killAfterMs);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code, ms: Date.now() - started, stdout, killed });
    });
  });
}

describe.skipIf(!pgAvailable)('PgStore: the process exits on its own', () => {
  let ws: TeamWorkspace;

  beforeAll(async () => {
    ws = await createTeamWorkspace();
    await ws.adapter(0).adapter.createArea({ name: 'Web' });
    const tsc = await run([join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json', '--outDir', BUILD, '--declaration', 'false', '--sourceMap', 'false'], {}, 150_000);
    if (tsc.code !== 0) throw new Error(`tsc failed:\n${tsc.stdout}`);
    mkdirSync(BUILD, { recursive: true });
    rmSync(join(CACHE, 'migrations'), { force: true, recursive: true });
    symlinkSync(join(ROOT, 'migrations'), join(CACHE, 'migrations'), 'dir');
    writeFileSync(
      join(BUILD, 'probe.mjs'),
      `
import { LocalAdapter } from './adapters/local/adapter.js';
import { PgStore } from './adapters/postgres/pg-store.js';
const store = new PgStore({ url: process.env.PROBE_URL });
const adapter = new LocalAdapter({ workspacePath: '', store });
const areas = await adapter.getAreas();
const task = await adapter.createTask({ title: 'Made by a process that never closes' });
console.log('ANSWER ' + areas.data.length + ' ' + task.data.display_number);
`,
    );
    writeFileSync(
      join(BUILD, 'control.mjs'),
      `
import pg from 'pg';
const client = new pg.Client({ connectionString: process.env.PROBE_URL });
await client.connect();
await client.query('SELECT 1');
console.log('ANSWER control');
`,
    );
  }, 180_000);

  afterAll(async () => {
    await ws?.drop();
  });

  it('exits promptly after an adapter method, with the connection still open', async () => {
    const result = await run([join(BUILD, 'probe.mjs')], { PROBE_URL: ws.people[0]!.url }, 20_000);
    expect(result.stdout).toMatch(/ANSWER 1 TS-/);
    expect(result.killed).toBe(false);
    expect(result.code).toBe(0);
    // the answer is printed after the last query; the exit follows immediately (no idle timeout wait)
    expect(result.ms).toBeLessThan(10_000);
  }, 30_000);

  it('control: a plain pg client left open keeps the process alive', async () => {
    const result = await run([join(BUILD, 'control.mjs')], { PROBE_URL: ws.people[0]!.url }, 2_500);
    expect(result.stdout).toContain('ANSWER control');
    expect(result.killed).toBe(true);
  }, 15_000);
});
