/**
 * Dual-read of the API error codes across the `PROJECT_*` → `AREA_*` rename.
 *
 * The API is renaming its area-scoping error codes. Until every deployed CLI understands the
 * new spelling, the server must be free to send either — so the client recognises BOTH, from a
 * single alias map (`ERROR_CODE_ALIASES` in `src/errors.ts`) that every dispatch site goes
 * through. What must NOT change for the old codes: the error type, the exit code, and every
 * character the user sees (the wire code is reported verbatim, never rewritten).
 *
 * Network-free: `fetch` is spied on and the adapter factory / config module are mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/config.js', () => ({
  loadConfig: vi.fn().mockResolvedValue({}),
  resolveAuth: vi.fn().mockResolvedValue({
    apiKey: 'test-key',
    apiUrl: 'https://test.orbitmap.ai/api/agent',
  }),
  DEFAULT_API_HOST: 'https://app.orbitmap.ai',
  DEFAULT_API_URL: 'https://app.orbitmap.ai/api/agent',
  resolveApiUrl: vi.fn(() => 'https://app.orbitmap.ai/api/agent'),
}));

const { createAdapter } = vi.hoisted(() => ({ createAdapter: vi.fn() }));
vi.mock('../src/adapters/factory.js', () => ({ createAdapter }));

import {
  AGENT_NOT_IN_AREA,
  AREA_CONTEXT_REQUIRED,
  AREA_WORKSPACE_MISMATCH,
  ERROR_CODE_ALIASES,
  INSUFFICIENT_AREA_ROLE,
  NO_AREA_ACCESS,
  OWNER_NO_AREA_ACCESS,
  OrbitMapAPIError,
  USER_NOT_IN_AREA,
  isErrorCode,
  normalizeErrorCode,
} from '../src/errors.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { tasksCommand } from '../src/commands/tasks.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';

/** `[legacy code, canonical code, HTTP status]` — one row per renamed code. */
const CODE_PAIRS: Array<[string, string, number]> = [
  ['PROJECT_CONTEXT_REQUIRED', AREA_CONTEXT_REQUIRED, 400],
  ['NO_PROJECT_ACCESS', NO_AREA_ACCESS, 403],
  ['INSUFFICIENT_PROJECT_ROLE', INSUFFICIENT_AREA_ROLE, 403],
  ['PROJECT_WORKSPACE_MISMATCH', AREA_WORKSPACE_MISMATCH, 422],
  ['OWNER_NO_PROJECT_ACCESS', OWNER_NO_AREA_ACCESS, 403],
  ['AGENT_NOT_IN_PROJECT', AGENT_NOT_IN_AREA, 422],
  ['USER_NOT_IN_PROJECT', USER_NOT_IN_AREA, 422],
];

function apiError(code: string, status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message, status } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ERROR_CODE_ALIASES — one map, both spellings', () => {
  it('covers every renamed code exactly once', () => {
    expect(Object.keys(ERROR_CODE_ALIASES).sort()).toEqual(
      CODE_PAIRS.map(([legacy]) => legacy).sort(),
    );
  });

  it.each(CODE_PAIRS)('%s and %s normalise to the same canonical code', (legacy, canonical) => {
    expect(normalizeErrorCode(legacy)).toBe(canonical);
    expect(normalizeErrorCode(canonical)).toBe(canonical);
    expect(isErrorCode(legacy, canonical)).toBe(true);
    expect(isErrorCode(canonical, legacy)).toBe(true);
  });

  it('leaves every other code untouched', () => {
    for (const code of ['WORKSPACE_CONTEXT_REQUIRED', 'NOT_FOUND', 'HTTP_ERROR', 'TIMEOUT']) {
      expect(normalizeErrorCode(code)).toBe(code);
    }
    expect(isErrorCode('NOT_FOUND', AREA_CONTEXT_REQUIRED)).toBe(false);
  });

  it('a legacy code keeps its wire code on the error and only exposes the rename via canonicalCode', () => {
    const error = new OrbitMapAPIError('boom', 'NO_PROJECT_ACCESS', 403);
    expect(error.code).toBe('NO_PROJECT_ACCESS');
    expect(error.canonicalCode).toBe(NO_AREA_ACCESS);

    const current = new OrbitMapAPIError('boom', NO_AREA_ACCESS, 403);
    expect(current.code).toBe(NO_AREA_ACCESS);
    expect(current.canonicalCode).toBe(NO_AREA_ACCESS);
  });
});

describe('a command surfaces old and new codes identically', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  /** Runs `orbitmap tasks` against an adapter that fails with `code`. */
  async function runTasks(code: string, status: number, json: boolean) {
    const thrown = new OrbitMapAPIError('Refused.', code, status);
    createAdapter.mockResolvedValue({
      getTasks: vi.fn().mockRejectedValue(thrown),
    });
    errSpy.mockClear();
    process.exitCode = undefined;

    await tasksCommand({ json });

    return {
      exitCode: process.exitCode,
      stderr: errSpy.mock.calls.map((c) => String(c[0])).join('\n'),
    };
  }

  // Every alias goes through the same normalisation (pinned above), so one renamed pair
  // stands for all of them at the command level.
  const [LEGACY, CANONICAL, STATUS] = ['NO_PROJECT_ACCESS', NO_AREA_ACCESS, 403] as const;

  it('the old and the new code give the same exit code and name the wire code', async () => {
    const old = await runTasks(LEGACY, STATUS, false);
    const modern = await runTasks(CANONICAL, STATUS, false);

    expect(old.exitCode).toBe(1);
    expect(modern.exitCode).toBe(1);
    // The wire code is reported as received — no silent rewriting in user-facing output.
    expect(old.stderr).toContain(LEGACY);
    expect(modern.stderr).toContain(CANONICAL);
    expect(old.stderr.replace(LEGACY, CANONICAL)).toBe(modern.stderr);
  });

  it('the old and the new code produce the same --json envelope apart from the code', async () => {
    const old = await runTasks(LEGACY, STATUS, true);
    const modern = await runTasks(CANONICAL, STATUS, true);

    expect(old.exitCode).toBe(1);
    expect(modern.exitCode).toBe(1);

    const oldBody = JSON.parse(old.stderr) as { error: Record<string, unknown> };
    const newBody = JSON.parse(modern.stderr) as { error: Record<string, unknown> };

    expect(oldBody.error['code']).toBe(LEGACY);
    expect(newBody.error['code']).toBe(CANONICAL);
    expect({ ...oldBody.error, code: null }).toEqual({ ...newBody.error, code: null });
  });
});

describe('CloudAdapter dispatches on the canonical code', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Agent API 9.0.0 REMOVED the 422: the workspace ceiling refuses a foreign
  // X-Orbitmap-Workspace with 403 ACCESS_DENIED before the area and the workspace are ever
  // compared, so the code is unreachable and the CLI does not dispatch on either
  // spelling. The alias survives only so an old server (or an old fixture) still normalises
  // to one canonical code; the body now passes through untouched, like any other error.
  it.each([
    ['PROJECT_WORKSPACE_MISMATCH'],
    ['AREA_WORKSPACE_MISMATCH'],
  ])('%s passes through untouched — the code is unreachable since API 9.0.0', async (code) => {
    fetchSpy.mockResolvedValue(
      apiError(code, 422, 'Area belongs to a different workspace.'),
    );

    const error = (await new CloudAdapter('key', 'orbitmap-cli', API_URL, 'other-ws')
      .getTasks()
      .catch((e: unknown) => e)) as OrbitMapAPIError;

    expect(error).toBeInstanceOf(OrbitMapAPIError);
    expect(error.code).toBe(code);
    expect(error.canonicalCode).toBe(AREA_WORKSPACE_MISMATCH);
    expect(error.status).toBe(422);
    expect(error.message).toBe('Area belongs to a different workspace.');
    expect(error.details).toBeUndefined();
  });

  it('NO_PROJECT_ACCESS passes through untouched — no hint, unchanged message', async () => {
    fetchSpy.mockResolvedValue(apiError('NO_PROJECT_ACCESS', 403, 'Nope.'));

    const error = (await new CloudAdapter('key', 'orbitmap-cli', API_URL)
      .getTasks()
      .catch((e: unknown) => e)) as OrbitMapAPIError;

    expect(error.code).toBe('NO_PROJECT_ACCESS');
    expect(error.message).toBe('Nope.');
    expect(error.details).toBeUndefined();
  });

  // The legacy spelling of "this command needs an area" reaches the same CLI-side advice as
  // the canonical one: dispatch is on the canonical code. The advice wording itself is pinned
  // in start-workspace-scope.test.ts.
  it('PROJECT_CONTEXT_REQUIRED is dispatched as AREA_CONTEXT_REQUIRED, keeping its wire code', async () => {
    fetchSpy.mockResolvedValue(apiError('PROJECT_CONTEXT_REQUIRED', 400, 'Nope.'));

    const error = (await new CloudAdapter('key', undefined, API_URL, 'orbitmap')
      .getTasks()
      .catch((e: unknown) => e)) as OrbitMapAPIError;

    expect(error.code).toBe('PROJECT_CONTEXT_REQUIRED');
    expect(error.canonicalCode).toBe(AREA_CONTEXT_REQUIRED);
    expect(error.details?.['sent_context']).toEqual({ 'X-Orbitmap-Workspace': 'orbitmap' });
  });
});
