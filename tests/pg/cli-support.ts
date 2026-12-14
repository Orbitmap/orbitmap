/**
 * Shared helpers for the team-proof and scale suites: the BUILT CLI as asynchronous
 * subprocesses (the event loop must stay free: the latency proxy lives in the test process),
 * a project directory in postgres mode, and a fake HOME + ORBITMAP_CONFIG_HOME per person so the
 * real `~/.orbitmap` is never read or written.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const cliPath = join(root, 'dist', 'index.js');

export interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
  all: string;
  /** Wall-clock milliseconds from spawn to exit. */
  ms: number;
}

export function buildCli(): void {
  const built = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc')], {
    cwd: root,
    encoding: 'utf8',
  });
  if (built.status !== 0) throw new Error(`build failed:\n${built.stdout}${built.stderr}`);
}

export interface CliProject {
  dir: string;
  project: string;
  home(label: string): string;
  cleanup(): void;
}

/** A temp project in postgres mode (area `web`); connections come from ORBITMAP_DATABASE_URL per run. */
export function createProject(area = 'web'): CliProject {
  const dir = mkdtempSync(join(tmpdir(), 'orbitmap-pgproof-'));
  const project = join(dir, 'project');
  mkdirSync(join(project, '.orbitmap'), { recursive: true });
  writeFileSync(join(project, '.orbitmap', 'config.json'), JSON.stringify({ mode: 'postgres', area }));
  return {
    dir,
    project,
    home(label) {
      const home = join(dir, `home-${label}`);
      mkdirSync(home, { recursive: true });
      return home;
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface CliWho {
  url: string;
  home: string;
  /** Agent tool label (`ORBITMAP_AGENT`). */
  agent?: string;
}

export function runCli(
  p: CliProject,
  who: CliWho,
  args: string[],
  env: Record<string, string | undefined> = {},
  input?: string,
): Promise<CliRun> {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: p.project,
      env: {
        PATH: process.env['PATH'],
        HOME: p.dir,
        ORBITMAP_CONFIG_HOME: who.home,
        ORBITMAP_NO_UPDATE_CHECK: '1',
        ORBITMAP_DATABASE_URL: who.url,
        ...(who.agent ? { ORBITMAP_AGENT: who.agent } : {}),
        ...env,
      } as NodeJS.ProcessEnv,
    });
    child.stdin.end(input ?? '');
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) =>
      resolveRun({ status, stdout, stderr, all: `${stdout}\n${stderr}`, ms: Date.now() - started }),
    );
  });
}

export const jsonOf = (r: CliRun): any => JSON.parse(r.stdout);
