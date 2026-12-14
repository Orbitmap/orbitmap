/**
 * Work log on tasks, intents, missions and issues.
 *
 * Three things are pinned here, because each of them breaks silently:
 *
 * 1. **Dispatch by reference.** `orbitmap log` reads the display-number prefix — `TS-` → `/tasks/{uuid}/logs`, `IN-` → `/intents/{ref}/logs`,
 *    `MS-` → `/missions/{ref}/logs`, `IS-` → `/issues/{ref}/logs` — and a wrong route does
 *    not fail loudly at the client, it 404s (or worse, writes against the wrong object) at
 *    the server. The task path resolves through `taskId()` by number (pinned in
 *    `id-resolve.test.ts`), while intent/mission/issue references travel VERBATIM (the
 *    server resolves those, see `reference-passthrough.test.ts`).
 * 2. **The `--log` batch.** Repeatable, ORDER-PRESERVING, split on the FIRST colon only —
 *    log content is prose and routinely contains colons. Entries reach the API as `logs[]`
 *    on the same PATCH as the status change, never as separate requests.
 * 3. **The 422.** The API refuses a status transition that carries no entry and writes
 *    nothing at all. The CLI must say what to do about it, not echo a bare validation error.
 *
 * Offline: `fetch` is spied at the command level, and the spawned-binary section talks to a
 * loopback stub started by the test. Nothing here reaches a real API.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { logCommand } from '../src/commands/log.js';
import { intentUpdateCommand } from '../src/commands/intent.js';
import { missionStatusCommand, missionUpdateCommand } from '../src/commands/mission.js';
import { parseLogFlags, resolveWorkLogTarget } from '../src/work-log.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';
const TASK_UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';

let fetchSpy: ReturnType<typeof vi.spyOn>;
let out: string[];
let err: string[];

/** The request made at `index`, as `[method, path]` with the base URL stripped. */
function call(index = 0): [string, string] {
  const request = fetchSpy.mock.calls[index];
  const init = request?.[1] as { method?: string } | undefined;
  return [String(init?.method), String(request?.[0]).replace(API_URL, '')];
}

/** The parsed JSON body of the request at `index`. */
function body(index = 0): Record<string, unknown> {
  const init = fetchSpy.mock.calls[index]?.[1] as { body?: string } | undefined;
  return JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The API's answer for every route these tests exercise, keyed by what the path contains. */
function route(url: string): Response {
  if (url.includes('/tasks/by-number/')) {
    return json({ data: { id: TASK_UUID, task_number: 'ddd555', display_number: 'TS-ddd555' } });
  }
  if (url.includes('/logs')) {
    return json({ data: { log_id: 'log-1', type: 'note', logged: true } }, 201);
  }
  return json({
    data: {
      id: 'obj-1',
      name: 'Sample intent',
      display_number: 'IN-hhh999',
      status: 'plan',
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));

  fetchSpy = vi.spyOn(globalThis, 'fetch');
  fetchSpy.mockImplementation((async (input: RequestInfo | URL) => route(String(input))) as never);

  vi.mocked(createAdapter).mockImplementation(
    async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('orbitmap log — dispatch by reference', () => {
  it('IN- reference writes against the intent endpoint, verbatim', async () => {
    await logCommand('IN-hhh999', 'Chose 3 FKs + CHECK.', { json: true, type: 'decision' });

    expect(process.exitCode).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(call()).toEqual(['POST', '/intents/IN-hhh999/logs']);
    expect(body()).toEqual({ type: 'decision', content: 'Chose 3 FKs + CHECK.' });
  });

  it('MS- reference writes against the mission endpoint', async () => {
    await logCommand('MS-eee666', 'Mission kicked off.', { json: true, type: 'note' });

    expect(process.exitCode).toBeUndefined();
    expect(call()).toEqual(['POST', '/missions/MS-eee666/logs']);
    expect(body()).toEqual({ type: 'note', content: 'Mission kicked off.' });
  });

  it('IS- reference writes against the issue endpoint, verbatim', async () => {
    await logCommand('IS-bbb333', 'Root cause is the stale cache.', { json: true, type: 'decision' });

    expect(process.exitCode).toBeUndefined();
    expect(call()).toEqual(['POST', '/issues/IS-bbb333/logs']);
    expect(body()).toEqual({ type: 'decision', content: 'Root cause is the stale cache.' });
  });

  it('a bare uuid still means a task — the behaviour every existing caller has', async () => {
    await logCommand(TASK_UUID, 'Did the thing.', { json: true, type: 'note' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(call()).toEqual(['POST', `/tasks/${TASK_UUID}/logs`]);
  });

  it('--target sends a bare uuid to the intent or mission endpoint', async () => {
    await logCommand(TASK_UUID, 'On the intent.', { json: true, type: 'note', target: 'intent' });
    expect(call()).toEqual(['POST', `/intents/${TASK_UUID}/logs`]);

    vi.clearAllMocks();
    await logCommand(TASK_UUID, 'On the mission.', { json: true, type: 'note', target: 'mission' });
    expect(call()).toEqual(['POST', `/missions/${TASK_UUID}/logs`]);
  });

  it('--target that contradicts the prefix is refused, not silently obeyed', async () => {
    await logCommand('TS-ddd555', 'Nope.', { json: false, type: 'note', target: 'intent' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('contradicts');
  });

  it('omitting --type defaults to note', async () => {
    await logCommand('IN-hhh999', 'Just a note.', { json: true });

    expect(body()).toMatchObject({ type: 'note' });
  });

  it('a prefix that cannot carry a work log is rejected before any request', async () => {
    await logCommand('VB-bbb333', 'Nope.', { json: false, type: 'note' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('orbitmap vibe log');

    vi.clearAllMocks();
    process.exitCode = undefined;
    await logCommand('ID-bbb333', 'Nope.', { json: false, type: 'note' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('TS-, IN-, MS- or IS-');
  });

  it('status_change is refused with the reason, on every target', async () => {
    await logCommand('IN-hhh999', 'Moved to plan.', { json: false, type: 'status_change' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('written by the server');
  });

  it('names the target it wrote to in the confirmation line', async () => {
    await logCommand('IN-hhh999', 'Note.', { json: false, type: 'note' });
    expect(out.join('\n')).toContain('intent IN-hhh999');

    out = [];
    await logCommand(TASK_UUID, 'Note.', { json: false, type: 'note' });
    expect(out.join('\n')).toContain(`task ${TASK_UUID}`);
  });

  it.each(['note', 'code_change', 'decision', 'blocker'])(
    'sends the task-log type %s to the API',
    async (type) => {
      await logCommand(TASK_UUID, 'Did the thing.', { json: true, type });

      expect(process.exitCode).toBeUndefined();
      expect(body()).toMatchObject({ type });
    },
  );

  // The task-log endpoint accepts only note, code_change, decision, blocker (and the
  // server-written status_change); the vibe types would 422 there. Refuse them in the CLI
  // and say where they belong.
  it.each(['discovery', 'exploration', 'fix'])(
    'rejects the vibe-only type %s without calling the API',
    async (type) => {
      await logCommand('TS-abc123', 'Did the thing.', { json: false, type });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(err.join('\n')).toContain('orbitmap vibe log');
    },
  );
});

describe('--log batch on a status transition', () => {
  it('intent update sends logs[] in the order the flags were given', async () => {
    await intentUpdateCommand('IN-hhh999', {
      json: true,
      status: 'plan',
      log: ['decision:chose 3 FKs + CHECK', 'note:resume: CLI next', 'blocker:API not live yet'],
    });

    expect(process.exitCode).toBeUndefined();
    // ONE request: the entries ride along with the transition, they are not separate writes.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(call()).toEqual(['PATCH', '/intents/IN-hhh999']);
    expect(body()).toEqual({
      status: 'plan',
      logs: [
        { type: 'decision', content: 'chose 3 FKs + CHECK' },
        // The content's own colon survives: split on the FIRST one only.
        { type: 'note', content: 'resume: CLI next' },
        { type: 'blocker', content: 'API not live yet' },
      ],
    });
  });

  it('keeps everything after the first colon, however many there are', async () => {
    expect(parseLogFlags(['decision:a: b'])).toEqual([{ type: 'decision', content: 'a: b' }]);
    expect(parseLogFlags(['note:10:30 — see https://x.test/a:b'])).toEqual([
      { type: 'note', content: '10:30 — see https://x.test/a:b' },
    ]);
  });

  it('mission update and mission status both carry the batch', async () => {
    await missionUpdateCommand('MS-eee666', {
      json: true,
      outcome: 'Ship it',
      log: ['note:outcome sharpened'],
    });
    expect(call()).toEqual(['PATCH', '/missions/MS-eee666']);
    expect(body()).toMatchObject({ logs: [{ type: 'note', content: 'outcome sharpened' }] });

    vi.clearAllMocks();
    await missionStatusCommand('MS-eee666', 'completed', {
      json: true,
      log: ['note:all intents done'],
    });
    expect(call()).toEqual(['PATCH', '/missions/MS-eee666/status']);
    expect(body()).toEqual({
      status: 'completed',
      logs: [{ type: 'note', content: 'all intents done' }],
    });
  });

  it('sends no logs key at all when no --log was given', async () => {
    await intentUpdateCommand('IN-hhh999', { json: true, plan: 'New plan.' });

    expect(body()).toEqual({ plan: 'New plan.' });
    expect(Object.keys(body())).not.toContain('logs');
  });

  it('--log alone is a valid update (no field flag required)', async () => {
    await intentUpdateCommand('IN-hhh999', { json: true, log: ['note:just recording this'] });

    expect(process.exitCode).toBeUndefined();
    expect(body()).toEqual({ logs: [{ type: 'note', content: 'just recording this' }] });
  });

  it.each([
    ['no colon', 'decision chose 3 FKs', 'expected <type>:<content>'],
    ['unknown type', 'reason:chose 3 FKs', 'Invalid --log type'],
    ['server-authored type', 'status_change:new -> plan', 'written by the server'],
    ['vibe type', 'discovery:found it', 'belongs to vibes'],
    ['empty content', 'note:   ', 'Empty content'],
  ])('rejects a malformed --log (%s) before any request', async (_name, value, hint) => {
    await intentUpdateCommand('IN-hhh999', { json: false, status: 'plan', log: [value] });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain(hint);
  });
});

describe('the 422 a gate transition answers with no entries', () => {
  /** The API rejects the transition and writes nothing; the CLI has to say what to re-run with. */
  function reject422(
    message: string,
    details?: Record<string, unknown>,
    code = 'VALIDATION_ERROR',
  ): void {
    fetchSpy.mockImplementation((async () =>
      json(
        {
          error: {
            code,
            message,
            status: 422,
            ...(details ? { details } : {}),
          },
        },
        422,
      )) as never);
  }

  // Body copied from a live `PATCH /intents/{id}` against the provider on localhost:8001 —
  // its own error code, and no `details` at all, which is why the code is checked first.
  it('turns it into an instruction naming --log and the valid types', async () => {
    reject422(
      'At least one work log entry is required when changing intent status.',
      undefined,
      'INTENT_STATUS_LOG_REQUIRED',
    );

    await intentUpdateCommand('IN-hhh999', { json: false, status: 'plan' });

    expect(process.exitCode).toBe(1);
    const printed = err.join('\n');
    expect(printed).toContain('At least one work log entry is required');
    expect(printed).toContain('--log <type>:<content>');
    expect(printed).toContain('note, code_change, decision, blocker');
    // The caller must understand nothing landed, so a blind retry is not the fix.
    expect(printed).toContain('nothing was written');
  });

  it('recognises it from the details payload too, whatever the message says', async () => {
    reject422('The given data was invalid.', { logs: ['The logs field is required.'] });

    await intentUpdateCommand('IN-hhh999', { json: false, status: 'plan', log: [] });

    expect(err.join('\n')).toContain('--log <type>:<content>');
  });

  it('is recognised by its code even when the entries sent were rejected for another reason', async () => {
    reject422('Nope.', undefined, 'INTENT_STATUS_LOG_REQUIRED');

    await intentUpdateCommand('IN-hhh999', {
      json: false,
      status: 'plan',
      log: ['note:this one did not satisfy it'],
    });

    expect(err.join('\n')).toContain('--log <type>:<content>');
  });

  it('applies to mission status, the mission gate', async () => {
    reject422(
      'At least one work log entry is required when changing mission status.',
      undefined,
      'MISSION_STATUS_LOG_REQUIRED',
    );

    await missionStatusCommand('MS-eee666', 'completed', { json: false });

    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('--log <type>:<content>');
  });

  it('leaves an unrelated 422 exactly as the server phrased it', async () => {
    reject422('The outcome may not be greater than 500 characters.', {
      outcome: ['The outcome may not be greater than 500 characters.'],
    });

    await intentUpdateCommand('IN-hhh999', { json: false, outcome: 'x'.repeat(600) });

    expect(process.exitCode).toBe(1);
    const printed = err.join('\n');
    expect(printed).toContain('may not be greater than 500 characters');
    expect(printed).not.toContain('--log <type>:<content>');
  });
});

describe('resolveWorkLogTarget', () => {
  it.each([
    ['TS-ddd555', 'task'],
    ['IN-hhh999', 'intent'],
    ['MS-eee666', 'mission'],
    ['ddd555', 'task'],
    [TASK_UUID, 'task'],
  ])('%s → %s', (ref, expected) => {
    expect(resolveWorkLogTarget(ref)).toBe(expected);
  });

  it('rejects an unknown --target', () => {
    expect(() => resolveWorkLogTarget(TASK_UUID, 'orbit')).toThrow(/Invalid --target/);
  });
});

/**
 * The Commander wiring, exercised through the real binary against a loopback stub.
 *
 * Everything above drives the command functions directly, which cannot see whether `--log`
 * was registered as repeatable: without the collector Commander keeps only the LAST
 * occurrence and a three-entry batch silently becomes one. That failure is invisible to
 * every other test in this repo, so it gets the one section that spawns `dist/index.js`.
 *
 * Requires a build (`npm run build`, or `npm run verify` which does both), like every
 * suite that spawns `dist/index.js`.
 */
describe('CLI wiring (spawned binary)', () => {
  const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist', 'index.js');

  let server: Server;
  let baseUrl: string;
  let received: Array<{ method: string; path: string; body: unknown }>;

  beforeEach(async () => {
    received = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => void chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        received.push({
          method: req.method ?? '',
          path: req.url ?? '',
          body: raw ? JSON.parse(raw) : undefined,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              id: 'obj-1',
              log_id: 'log-1',
              type: 'note',
              logged: true,
              name: 'Sample intent',
              display_number: 'IN-hhh999',
              status: 'plan',
            },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api/agent`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Run the built CLI with a cloud environment that points at the stub. */
  function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('ORBITMAP_')) delete env[key];
    }
    env['ORBITMAP_MODE'] = 'cloud';
    env['ORBITMAP_API_KEY'] = 'test-key';
    env['ORBITMAP_API_URL'] = baseUrl;
    env['ORBITMAP_AREA'] = 'orbitmap-cli';
    env['ORBITMAP_YES'] = '1';

    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => void (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => void (stderr += String(chunk)));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
  }

  it('collects every --log occurrence, in order, splitting on the first colon', async () => {
    const result = await run([
      '--json',
      'intent',
      'update',
      'IN-hhh999',
      '--status',
      'plan',
      '--log',
      'decision:chose 3 FKs + CHECK',
      '--log',
      'note:resume: CLI next',
    ]);

    expect(result.stderr).not.toContain('Error');
    expect(result.code).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: 'PATCH', path: '/api/agent/intents/IN-hhh999' });
    expect(received[0]?.body).toEqual({
      status: 'plan',
      logs: [
        { type: 'decision', content: 'chose 3 FKs + CHECK' },
        { type: 'note', content: 'resume: CLI next' },
      ],
    });
  });

  it('routes `log IN-…` to the intent endpoint end to end', async () => {
    const result = await run(['--json', 'log', 'IN-hhh999', 'Agreed the FK shape.', '--type', 'decision']);

    expect(result.code).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      method: 'POST',
      path: '/api/agent/intents/IN-hhh999/logs',
      body: { type: 'decision', content: 'Agreed the FK shape.' },
    });
  });
});
