#!/usr/bin/env node
// Runs the Postgres suite (tests/pg). macOS/Linux.
//
//  * ORBITMAP_TEST_DATABASE_URL set  -> use that server as is (CI service, your own Postgres;
//    the role needs CREATEDB and CREATEROLE — each test file makes and drops its own database).
//  * unset and Docker available      -> start a throwaway postgres:16-alpine container (data on
//    tmpfs) published on 127.0.0.1 with a Docker-chosen port (read back via `docker port`, so no
//    free-port race), wait until it accepts connections, run the suite, ALWAYS remove it.
//    Containers are labelled; leftovers of crashed runs (owner process gone) are swept on start.
//  * unset and no Docker             -> run the suite anyway: it prints a visible skip notice
//    (and fails when CI=true).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE = 'postgres:16-alpine';
const LABEL = 'orbitmap-test-pg';
// `--scale`: only the scale and latency budget (heavy, opt-in: it seeds 5 000 tasks / 20 000 logs).
// Any other argument goes to vitest. Positional ones are file filters that REPLACE the default
// `tests/pg` (e.g. `npm run test:pg -- tests/pg/security- tests/pg/own-role`); options such as
// `-t <name>` are passed along as they are.
const scale = process.argv.includes('--scale');
const extraArgs = process.argv.slice(2).filter((arg) => arg !== '--scale');
if (scale) process.env.ORBITMAP_PG_SCALE = '1';
const optionsWithValue = new Set(['-t', '--testNamePattern', '--reporter', '--outputFile']);
const filters = extraArgs.filter((arg, i) => !arg.startsWith('-') && !optionsWithValue.has(extraArgs[i - 1]));
const options = extraArgs.filter((arg) => !filters.includes(arg));
const targets = scale ? ['tests/pg/scale-budget.test.ts'] : filters.length > 0 ? filters : ['tests/pg'];

// One file at a time: the files share cluster-global state (login roles, the per-workspace member
// roles), and security-migration asserts that a refused migration created none of them.
function runSuite(env) {
  return new Promise((resolve) => {
    const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs');
    const child = spawn(process.execPath, [vitest, 'run', ...targets, '--no-file-parallelism', ...options], {
      cwd: root,
      stdio: 'inherit',
      env,
    });
    child.on('exit', (code, signal) => resolve(signal ? 1 : (code ?? 1)));
  });
}

async function waitReady(url, timeoutMs) {
  const { default: pg } = await import('pg');
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    const client = new pg.Client({ connectionString: url });
    client.on('error', () => {});
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (err) {
      lastError = err;
      await client.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`Postgres container did not become ready: ${lastError?.message ?? 'timeout'}`);
}

const dockerOk = () => spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

/** Remove `orbitmap-test-pg-*` containers whose runner (label `${LABEL}.pid`) no longer exists. */
function sweepStale() {
  const ls = spawnSync(
    'docker',
    ['ps', '-a', '--filter', `label=${LABEL}`, '--format', `{{.Names}} {{.Label "${LABEL}.pid"}}`],
    { encoding: 'utf8' },
  );
  if (ls.status !== 0) return;
  for (const line of ls.stdout.split('\n').filter(Boolean)) {
    const [cname, pid] = line.split(' ');
    if (cname?.startsWith('orbitmap-test-pg-') && !alive(Number(pid))) {
      spawnSync('docker', ['rm', '-f', '-v', cname], { stdio: 'ignore' });
    }
  }
}

if (process.env.ORBITMAP_TEST_DATABASE_URL || !dockerOk()) {
  if (!process.env.ORBITMAP_TEST_DATABASE_URL) {
    console.warn('test:pg: ORBITMAP_TEST_DATABASE_URL is unset and Docker is not available.');
  }
  process.exit(await runSuite(process.env));
}

sweepStale();
const name = `orbitmap-test-pg-${process.pid}-${randomBytes(3).toString('hex')}`;
const password = randomBytes(12).toString('hex');
let started = false;
const cleanup = () => {
  if (started) {
    started = false;
    spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  }
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    cleanup();
    process.exit(130);
  });
}

let code = 1;
try {
  const run = spawnSync(
    'docker',
    [
      'run', '-d', '--rm', '--name', name,
      '--label', LABEL, '--label', `${LABEL}.pid=${process.pid}`,
      '-e', `POSTGRES_PASSWORD=${password}`,
      '-p', '127.0.0.1::5432',
      '--tmpfs', '/var/lib/postgresql/data',
      IMAGE,
    ],
    { encoding: 'utf8' },
  );
  if (run.status !== 0) throw new Error(`docker run failed: ${run.stderr}`);
  started = true;
  const mapped = spawnSync('docker', ['port', name, '5432/tcp'], { encoding: 'utf8' });
  const port = mapped.stdout.split('\n').map((l) => /^127\.0\.0\.1:(\d+)$/.exec(l.trim())?.[1]).find(Boolean);
  if (!port) throw new Error(`could not read the published port: ${mapped.stderr || mapped.stdout}`);
  const url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres?sslmode=disable`;
  await waitReady(url, 90_000);
  console.log(`test:pg: ${IMAGE} ready on 127.0.0.1:${port} (container ${name})`);
  code = await runSuite({ ...process.env, ORBITMAP_TEST_DATABASE_URL: url });
} catch (err) {
  console.error(`test:pg: ${err.message}`);
} finally {
  cleanup();
}
process.exit(code);
