/**
 * Static proof on Postgres: every `orbitmap <command> --flag` the installed skills tell an agent
 * to run is accepted by a Postgres workspace, never refused as
 * NOT_SUPPORTED_IN_LOCAL_MODE, except the documented refusals (ADR 0005 decision 7).
 *
 * Mirrors tests/skills-commands-on-files.test.ts and shares its probe machinery
 * (tests/support/skill-probes.ts): the commands are read out of the exported skill texts, then
 * each command + flag is EXECUTED through the built CLI against a seeded workspace. A semantic
 * refusal (a gate, a validation error) proves the surface is wired; only a
 * NOT_SUPPORTED_IN_LOCAL_MODE refusal (or an unknown command/option) fails the check.
 *
 * What Postgres refuses on purpose: orbits (`orbit *`, `intent orbit`) and per-agent document
 * visibility (`doc-visibility`: people only, no agents). Unlike files mode it ACCEPTS document
 * sharing and scope (`doc-share`, `doc-unshare`, `doc-import --scope`). Both directions are
 * pinned by the negative control.
 *
 * Network: the same trap as the files proof (every fetch and every socket is recorded and
 * refused), except sockets to the test database's own port, which a Postgres workspace needs.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { UNROUTABLE_API_URL, type RunResult, type Sandbox } from '../support/cli-sandbox.js';
import { extractSkillCommands, probe, seedProbeRecords, skillTexts } from '../support/skill-probes.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = join(root, 'dist', 'index.js');

/** Records and refuses every outbound connection except to the database's own port. */
const NET_TRAP = `
import { appendFileSync } from 'node:fs';
import net from 'node:net';
const log = process.env.ORBITMAP_TEST_NET_LOG;
const allowed = String(process.env.ORBITMAP_TEST_ALLOWED_PORT);
const hit = (what) => {
  appendFileSync(log, what + '\\n');
  throw new Error('network access is blocked in this test: ' + what);
};
globalThis.fetch = (...args) => hit('fetch ' + String(args[0]));
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const target = args[0];
  const port = String(typeof target === 'object' && target !== null ? target.port : target);
  if (port !== allowed) hit('socket ' + JSON.stringify(target));
  return connect.apply(this, args);
};
`;

describe.skipIf(!pgAvailable)('every skill command is accepted by a Postgres workspace', () => {
  let ws: TeamWorkspace;
  let tmp: string;
  let project: string;
  let netLog: string;
  let docFile: string;
  let sandbox: Pick<Sandbox, 'run' | 'runOk'>;

  function exec(args: string[]): Promise<RunResult> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('ORBITMAP_')) delete env[key];
    delete env['XDG_CONFIG_HOME'];
    env['HOME'] = tmp;
    env['USERPROFILE'] = tmp;
    env['ORBITMAP_CONFIG_HOME'] = join(tmp, '.orbitmap');
    env['ORBITMAP_API_URL'] = UNROUTABLE_API_URL;
    env['ORBITMAP_NO_UPDATE_CHECK'] = '1';
    env['ORBITMAP_TEST_NET_LOG'] = netLog;
    env['ORBITMAP_TEST_ALLOWED_PORT'] = new URL(ws.people[0]!.url).port || '5432';
    env['NODE_OPTIONS'] = `--import=${pathToFileURL(join(tmp, 'net-trap.mjs')).href}`;
    return new Promise((res, rej) => {
      const child = spawn(process.execPath, [cli, ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += String(c)));
      child.stderr.on('data', (c) => (stderr += String(c)));
      child.on('error', rej);
      child.on('close', (code) => {
        const parse = (t: string): any => {
          try {
            return t.trim().startsWith('{') || t.trim().startsWith('[') ? JSON.parse(t.trim()) : null;
          } catch {
            return null;
          }
        };
        res({ code: code ?? 0, stdout, stderr, json: parse(stdout) ?? parse(stderr) });
      });
    });
  }

  beforeAll(async () => {
    const built = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc')], { cwd: root, encoding: 'utf8' });
    if (built.status !== 0) throw new Error(`build failed:\n${built.stdout}${built.stderr}`);

    ws = await createTeamWorkspace(['Anna']);
    await ws.adapter(0).adapter.createArea({ name: 'Web App' });
    tmp = mkdtempSync(join(tmpdir(), 'orbitmap-pg-skills-'));
    project = join(tmp, 'project');
    netLog = join(tmp, 'net-attempts.log');
    mkdirSync(join(project, '.orbitmap'), { recursive: true });
    mkdirSync(join(tmp, '.orbitmap'), { recursive: true });
    writeFileSync(join(tmp, 'net-trap.mjs'), NET_TRAP, 'utf-8');
    const u = new URL(ws.people[0]!.url);
    const key = `${u.host}${u.pathname}`;
    writeFileSync(join(project, '.orbitmap', 'config.json'), JSON.stringify({ mode: 'postgres', database: key, area: 'web-app' }));
    const credentials = join(tmp, '.orbitmap', 'credentials.json');
    writeFileSync(credentials, JSON.stringify({ databases: { [key]: { url: ws.people[0]!.url } } }));
    chmodSync(credentials, 0o600);

    sandbox = {
      run: (args) => exec(args),
      async runOk(args) {
        const result = await exec(args);
        if (result.code !== 0) {
          throw new Error(`\`orbitmap ${args.join(' ')}\` exited ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
        }
        return result;
      },
    };
    docFile = join(tmp, 'probe-doc.md');
    writeFileSync(docFile, '# Probe Doc\n\nintro\n\n## Auth\n\nold auth\n', 'utf-8');
    await seedProbeRecords(sandbox, docFile);
  }, 120_000);

  afterAll(async () => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    await ws?.drop();
  });

  it(
    'a Postgres workspace accepts every command and flag in the installed skills, minus the documented refusals',
    async () => {
      const commands = skillTexts().flatMap(({ name, text }) =>
        extractSkillCommands(text).map((c) => ({ ...c, source: `${name}: ${c.source}` })),
      );
      const report = await probe(commands, sandbox, docFile);

      expect(report.executed).toBeGreaterThan(50);
      expect(report.unprobed, 'skill uses a command/flag this proof has no probe for').toEqual([]);
      // No skill shows an orbit or per-agent visibility today; if one starts to, it must be listed here
      // together with what the skill says to do in a Postgres workspace.
      expect(report.refused, 'skill uses a surface a Postgres workspace refuses').toEqual([]);
      expect(report.usage, 'skill uses a command/option the CLI does not know').toEqual([]);
      // The database connection is the only socket the CLI opened.
      expect(existsSync(netLog) ? readFileSync(netLog, 'utf-8').trim() : '').toBe('');
    },
    300_000,
  );

  // Negative control: the check must be able to fail, in both directions.
  it('reports what Postgres refuses and accepts what files mode refuses (negative control)', async () => {
    const synthetic = [
      'Attach it: `orbitmap orbit list`.',
      '```',
      'orbitmap doc-import <title> --file <f.md> --type guide --scope workspace',
      'orbitmap doc-share <slug> web-app',
      'orbitmap doc-visibility <slug> web-app',
      'orbitmap intent orbit IN-x <uuid>',
      '```',
    ].join('\n');

    const report = await probe(extractSkillCommands(synthetic), sandbox, docFile);
    expect(report.refused.map((f) => f.command).sort()).toEqual(['doc-visibility', 'intent orbit', 'orbit list']);
    const unknown = await probe(extractSkillCommands('`orbitmap teleport IN-x --now`'), sandbox, docFile);
    expect(unknown.unprobed).toContain('command `teleport`');
  }, 120_000);
});
