import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Task references: a prefixed display ID (`TS-ddd555`), a bare code or a uuid must reach the
 * same request in every task command. Resolution lives in `src/id-resolve.ts` + the adapter
 * layer.
 *
 * Issue and idea references are never resolved client-side; `tests/contract/routes.test.ts`
 * pins that every reference form lands on the same `{id_or_number}` route.
 *
 * Commands reach the network only through `createAdapter`, so the factory is stubbed with a
 * **real** `CloudAdapter` over a spied `fetch`: the assertions are about the final HTTP request,
 * and nothing reads config files, credentials or `~/.orbitmap/` at any point.
 */
vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { OrbitMapAPIError } from '../src/errors.js';
import {
  OBJECT_PREFIXES,
  isObjectNumber,
  isUuid,
  objectPrefix,
  resolveTaskRef,
  stripPrefix,
} from '../src/id-resolve.js';

import { statusCommand } from '../src/commands/status.js';
import { logCommand } from '../src/commands/log.js';
import { subtaskCommand } from '../src/commands/subtask.js';
import { taskUpdateCommand } from '../src/commands/task-update.js';
import { startCommand } from '../src/commands/start.js';
import { depAddCommand, depRemoveCommand } from '../src/commands/dep.js';
import { assignCommand } from '../src/commands/assign.js';
import { taskCommand } from '../src/commands/task.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

const API_URL = 'https://test.orbitmap.ai/api/agent';

const TASK_UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';
const TARGET_UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9b';
const TASK_CODE = 'ddd555';
const TASK_REF = `TS-${TASK_CODE}`;
const TARGET_CODE = '9k2m4p';
const TARGET_REF = `TS-${TARGET_CODE}`;

/** What `/tasks/by-number/{n}` answers with in these tests. */
const BY_NUMBER: Record<string, string> = {
  [TASK_CODE]: TASK_UUID,
  [TARGET_CODE]: TARGET_UUID,
};

const mockCreateAdapter = vi.mocked(createAdapter);

let fetchSpy: ReturnType<typeof vi.spyOn>;
let consoleSpy: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const NOT_FOUND_BODY = {
  error: { code: 'NOT_FOUND', message: 'Task not found.', status: 404 },
};

/**
 * Spy on `fetch`: `/tasks/by-number/{n}` answers from {@link BY_NUMBER} (or from the caller's
 * override, for the failure paths), everything else answers a bland success envelope so the
 * test can stay focused on the request that went out.
 */
function installFetch(byNumber?: (code: string) => Response): void {
  fetchSpy.mockImplementation((async (input: unknown) => {
    const url = String(input);
    const match = /\/tasks\/by-number\/([^/?]+)/.exec(url);
    if (match) {
      const code = match[1]!;
      if (byNumber) return byNumber(code);
      const id = BY_NUMBER[code];
      if (!id) return jsonResponse(NOT_FOUND_BODY, 404);
      return jsonResponse({
        data: {
          task: { id, task_number: code, display_number: `TS-${code}` },
          logs: [],
          subtasks: [],
          area: {
            name: 'test',
            git_url: null,
            default_branch: 'main',
            agent_instructions_template: null,
          },
          available_docs: [],
        },
      });
    }
    return jsonResponse({ data: { ok: true } });
  }) as never);
}

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

function recorded(): Recorded[] {
  return fetchSpy.mock.calls.map((call) => {
    const url = String(call[0]);
    const init = call[1] as { method?: string; body?: string } | undefined;
    return {
      method: init?.method ?? 'GET',
      path: url.startsWith(API_URL) ? url.slice(API_URL.length) : url,
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
    };
  });
}

/** Every request except the `/tasks/by-number/{n}` resolution hops. */
function actionCalls(): Recorded[] {
  return recorded().filter((call) => !call.path.startsWith('/tasks/by-number/'));
}

function lookupCalls(): Recorded[] {
  return recorded().filter((call) => call.path.startsWith('/tasks/by-number/'));
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchSpy = vi.spyOn(globalThis, 'fetch');
  installFetch();
  // A fresh adapter per command, exactly like a real CLI invocation — so the per-instance
  // `taskIdCache` never leaks between the two halves of a same-request comparison.
  mockCreateAdapter.mockImplementation(
    async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

// ── Unit level: the shared helpers ──────────────────────────────────────────

describe('isObjectNumber / isUuid', () => {
  const ACCEPTED = [
    TASK_REF,
    TASK_CODE,
    ...Object.keys(OBJECT_PREFIXES).map((prefix) => `${prefix}-${TASK_CODE}`),
    'TS-000001', // the local-mode display number form
    '000001',
  ];

  const REJECTED = [
    TASK_UUID,
    '',
    'uw9yh', // 5 characters
    'ddd5555', // 7 characters
    'UW9YH5', // uppercase code
    'TS-UW9YH5',
    'TS-', // prefix alone
    'ts-ddd555', // lowercase prefix
    'TSS-ddd555', // 3-letter prefix
  ];

  it('accepts a bare code and every prefix in OBJECT_PREFIXES', () => {
    for (const id of ACCEPTED) {
      expect(isObjectNumber(id), id).toBe(true);
    }
    // Belt and braces: all six prefixes are actually exercised above.
    expect(Object.keys(OBJECT_PREFIXES)).toEqual(['TS', 'IS', 'ID', 'VB', 'IN', 'MS']);
  });

  it('rejects uuids, empty input, wrong lengths, uppercase codes and a bare prefix', () => {
    for (const id of REJECTED) {
      expect(isObjectNumber(id), id).toBe(false);
    }
  });

  it('recognises a uuid, in either case, and nothing that is an object number', () => {
    expect(isUuid(TASK_UUID)).toBe(true);
    expect(isUuid(TASK_UUID.toUpperCase())).toBe(true);
    expect(isUuid(` ${TASK_UUID} `)).toBe(true);
    expect(isUuid('019cc8a1-621b-71fa-ad96-75eb06a7aa')).toBe(false);
    expect(isUuid(TASK_REF)).toBe(false);
    expect(isUuid('')).toBe(false);
  });

  it('is mutually exclusive with isUuid — a uuid can never take the by-number path', () => {
    for (const id of [...ACCEPTED, ...REJECTED, TASK_UUID.toUpperCase()]) {
      expect(isObjectNumber(id) && isUuid(id), id).toBe(false);
    }
    // On the two well-formed shapes exactly one of the two predicates fires.
    for (const id of ACCEPTED) {
      expect(Number(isObjectNumber(id)) + Number(isUuid(id)), id).toBe(1);
    }
    expect(Number(isObjectNumber(TASK_UUID)) + Number(isUuid(TASK_UUID))).toBe(1);
  });

  it('tolerates surrounding whitespace', () => {
    expect(isObjectNumber(` ${TASK_REF} `)).toBe(true);
  });
});

describe('stripPrefix', () => {
  it('drops a two-letter prefix', () => {
    expect(stripPrefix(TASK_REF)).toBe(TASK_CODE);
    expect(stripPrefix('IS-eee666')).toBe('eee666');
    expect(stripPrefix(' TS-000001 ')).toBe('000001');
  });

  it('is a no-op on a bare code and on a uuid', () => {
    expect(stripPrefix(TASK_CODE)).toBe(TASK_CODE);
    expect(stripPrefix(TASK_UUID)).toBe(TASK_UUID);
    expect(stripPrefix('ts-ddd555')).toBe('ts-ddd555'); // lowercase is not a prefix
  });
});

describe('objectPrefix', () => {
  it('returns the prefix for all six object types', () => {
    for (const prefix of Object.keys(OBJECT_PREFIXES)) {
      expect(objectPrefix(`${prefix}-${TASK_CODE}`)).toBe(prefix);
    }
  });

  it('returns undefined for an unknown prefix, no prefix, a uuid and empty input', () => {
    expect(objectPrefix('XX-ddd555')).toBeUndefined();
    expect(objectPrefix(TASK_CODE)).toBeUndefined();
    expect(objectPrefix(TASK_UUID)).toBeUndefined();
    expect(objectPrefix('')).toBeUndefined();
    expect(objectPrefix('ts-ddd555')).toBeUndefined();
  });
});

describe('resolveTaskRef', () => {
  it('returns a uuid without calling the lookup at all', async () => {
    const lookup = { getTaskByNumber: vi.fn() };
    expect(await resolveTaskRef(TASK_UUID, lookup)).toBe(TASK_UUID);
    expect(lookup.getTaskByNumber).not.toHaveBeenCalled();
  });

  it('passes anything unrecognised through untouched, still without a lookup', async () => {
    const lookup = { getTaskByNumber: vi.fn() };
    expect(await resolveTaskRef('task-123', lookup)).toBe('task-123');
    expect(lookup.getTaskByNumber).not.toHaveBeenCalled();
  });

  it('digs the id out of the by-number envelope for a prefixed and a bare ref', async () => {
    const lookup = {
      getTaskByNumber: vi.fn().mockResolvedValue({ data: { task: { id: TASK_UUID } } }),
    };
    expect(await resolveTaskRef(TASK_REF, lookup)).toBe(TASK_UUID);
    expect(lookup.getTaskByNumber).toHaveBeenCalledWith(TASK_CODE);

    expect(await resolveTaskRef(` ${TASK_CODE} `, lookup)).toBe(TASK_UUID);
    expect(lookup.getTaskByNumber).toHaveBeenLastCalledWith(TASK_CODE);
  });

  it('also accepts the flatter `{ data: { id } }` envelope', async () => {
    const lookup = {
      getTaskByNumber: vi.fn().mockResolvedValue({ data: { id: TASK_UUID } }),
    };
    expect(await resolveTaskRef(TASK_REF, lookup)).toBe(TASK_UUID);
  });

  it('throws a NOT_FOUND OrbitMapAPIError when the lookup answers without an id', async () => {
    for (const answer of [{}, { data: {} }, { data: { task: {} } }, { data: { task: { id: '' } } }]) {
      const lookup = { getTaskByNumber: vi.fn().mockResolvedValue(answer) };
      const error = await resolveTaskRef(TASK_REF, lookup).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(OrbitMapAPIError);
      expect((error as OrbitMapAPIError).code).toBe('NOT_FOUND');
      expect((error as OrbitMapAPIError).status).toBe(404);
      expect((error as OrbitMapAPIError).message).toContain(TASK_REF);
    }
  });
});

// ── Task commands that take a task reference ────────────────────────────────

/**
 * Each case is run twice — once with `TS-ddd555`, once with the uuid it resolves to — and the
 * *final* request must be byte-identical.
 */
const COMMANDS: Array<{
  name: string;
  run: (ref: string) => Promise<void>;
  method: string;
  path: string;
}> = [
  {
    name: 'status',
    run: (ref) => statusCommand(ref, 'done', { json: true }),
    method: 'PATCH',
    path: `/tasks/${TASK_UUID}/status`,
  },
  {
    name: 'log',
    run: (ref) => logCommand(ref, 'Did the thing.', { json: true, type: 'note' }),
    method: 'POST',
    path: `/tasks/${TASK_UUID}/logs`,
  },
  {
    name: 'subtask',
    run: (ref) => subtaskCommand(ref, 'Sub one', { json: true }),
    method: 'POST',
    path: `/tasks/${TASK_UUID}/split`,
  },
  {
    name: 'task update',
    run: (ref) => taskUpdateCommand(ref, { json: true, title: 'New title' }),
    method: 'PATCH',
    path: `/tasks/${TASK_UUID}/content`,
  },
  {
    name: 'start',
    run: (ref) => startCommand(ref, { json: true }),
    method: 'POST',
    path: `/tasks/${TASK_UUID}/start`,
  },
  {
    name: 'dep add',
    run: (ref) => depAddCommand(ref, TARGET_UUID, { json: true, note: 'B first' }),
    method: 'POST',
    path: `/tasks/${TASK_UUID}/dependencies`,
  },
  {
    name: 'dep remove',
    run: (ref) => depRemoveCommand(ref, TARGET_UUID, { json: true }),
    method: 'DELETE',
    path: `/tasks/${TASK_UUID}/dependencies/${TARGET_UUID}`,
  },
  {
    name: 'assign',
    run: (ref) => assignCommand(ref, 'agent-1', { json: true }),
    method: 'PATCH',
    path: `/tasks/${TASK_UUID}/assign`,
  },
];

describe.each(COMMANDS)('$name accepts a prefixed task ID', ({ run }) => {
  it('produces exactly the same request as the uuid form', async () => {
    await run(TASK_REF);
    const prefixed = actionCalls();
    expect(lookupCalls()).toHaveLength(1);

    vi.clearAllMocks();
    installFetch();
    await run(TASK_UUID);
    const uuidForm = actionCalls();

    expect(lookupCalls()).toHaveLength(0);
    expect(prefixed).toEqual(uuidForm);
  });
});

// The bare-code and 404 paths run through the same `resolveTaskRef` for every command
// above, so one command stands for all of them.
describe('a task command given a bare code or an unknown reference', () => {
  it('resolves the bare object code through the by-number endpoint', async () => {
    await statusCommand(TASK_CODE, 'done', { json: true });
    expect(process.exitCode).toBeUndefined();
    expect(lookupCalls()).toHaveLength(1);
    expect(lookupCalls()[0]!.path).toBe(`/tasks/by-number/${TASK_CODE}`);
    expect(actionCalls()[0]!.path).toBe(`/tasks/${TASK_UUID}/status`);
  });

  it('surfaces a 404 from the by-number lookup instead of sending an unresolved ref', async () => {
    installFetch(() => jsonResponse(NOT_FOUND_BODY, 404));

    await statusCommand(TASK_REF, 'done', { json: true });

    expect(process.exitCode).toBe(1);
    expect(actionCalls()).toEqual([]);
    // Not `calls[0]`: write commands announce their target area on stderr before the
    // request goes out, so the error is not the first stderr line.
    expect(consoleErrorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'Task not found.',
    );
  });
});

// ── Request-count guarantees ────────────────────────────────────────────────

describe('request counts', () => {
  it('a uuid costs exactly one request, a prefixed ID exactly two', async () => {
    await statusCommand(TASK_UUID, 'done', { json: true });
    expect(recorded()).toHaveLength(1);

    vi.clearAllMocks();
    installFetch();
    await statusCommand(TASK_REF, 'done', { json: true });
    expect(recorded()).toHaveLength(2);
    expect(recorded()[0]!.path).toBe(`/tasks/by-number/${TASK_CODE}`);
    expect(recorded()[1]!.path).toBe(`/tasks/${TASK_UUID}/status`);
  });

  it('`task TS-x` is one request against the by-number endpoint, not resolve-then-fetch', async () => {
    await taskCommand(TASK_REF, { json: true });

    expect(process.exitCode).toBeUndefined();
    expect(recorded()).toEqual([
      { method: 'GET', path: `/tasks/by-number/${TASK_CODE}`, body: undefined },
    ]);
  });

  it('`task <uuid>` is one request against /tasks/{id}', async () => {
    await taskCommand(TASK_UUID, { json: true });
    expect(recorded()).toEqual([
      { method: 'GET', path: `/tasks/${TASK_UUID}`, body: undefined },
    ]);
  });

  it('`dep add TS-a TS-b` resolves both ends, including the one in the body', async () => {
    await depAddCommand(TASK_REF, TARGET_REF, { json: true });

    expect(process.exitCode).toBeUndefined();
    expect(lookupCalls().map((call) => call.path).sort()).toEqual([
      `/tasks/by-number/${TARGET_CODE}`,
      `/tasks/by-number/${TASK_CODE}`,
    ].sort());

    const actions = actionCalls();
    expect(actions).toHaveLength(1);
    expect(actions[0]!.path).toBe(`/tasks/${TASK_UUID}/dependencies`);
    expect(actions[0]!.body).toEqual({
      target_task_id: TARGET_UUID,
      type: 'depends_on',
      note: undefined,
    });
  });

  it('`dep remove TS-a TS-b` resolves both ends into the path', async () => {
    await depRemoveCommand(TASK_REF, TARGET_REF, { json: true });

    expect(lookupCalls()).toHaveLength(2);
    expect(actionCalls()[0]!.path).toBe(
      `/tasks/${TASK_UUID}/dependencies/${TARGET_UUID}`,
    );
  });

  it('memoises a reference for the lifetime of one adapter instance', async () => {
    const adapter = new CloudAdapter('test-key', 'test-area', API_URL);

    await adapter.updateTaskStatus(TASK_REF, 'in_progress');
    await adapter.logWork(TASK_REF, 'note', 'Same task again.');
    await adapter.assignTask(TASK_REF, { agent_id: 'agent-1' });

    expect(lookupCalls()).toHaveLength(1);
    expect(actionCalls().map((call) => call.path)).toEqual([
      `/tasks/${TASK_UUID}/status`,
      `/tasks/${TASK_UUID}/logs`,
      `/tasks/${TASK_UUID}/assign`,
    ]);

    // …and the cache is per instance, so a second command re-resolves.
    const other = new CloudAdapter('test-key', 'test-area', API_URL);
    await other.logWork(TASK_REF, 'note', 'Fresh adapter.');
    expect(lookupCalls()).toHaveLength(2);
  });
});

// ── assign across object types ──────────────────────────────────────────────

describe('assign across object types', () => {
  it('TS- resolves through the by-number endpoint', async () => {
    await assignCommand(TASK_REF, 'agent-1', { json: true });
    expect(lookupCalls()).toHaveLength(1);
    expect(actionCalls()[0]!.path).toBe(`/tasks/${TASK_UUID}/assign`);
  });

  it.each([
    ['IS-eee666', 'issues'],
    ['ID-fff777', 'ideas'],
    ['IN-ggg888', 'intents'],
  ])('%s is passed through unstripped to /%s/{ref}/assign', async (ref, segment) => {
    await assignCommand(ref, 'agent-1', { json: true });

    expect(process.exitCode).toBeUndefined();
    // No by-number lookup: the API resolves these prefixes server-side.
    expect(lookupCalls()).toEqual([]);
    expect(recorded()).toHaveLength(1);
    expect(recorded()[0]!.method).toBe('PATCH');
    expect(recorded()[0]!.path).toBe(`/${segment}/${ref}/assign`);
    // Explicitly NOT stripped — `/issues/eee666/assign` would 404.
    expect(recorded()[0]!.path).toContain(ref);
  });

  it.each(['VB-ggg888', 'MS-abc123'])(
    '%s is a known prefix but has no assign endpoint — clear error, no request',
    async (ref) => {
      await assignCommand(ref, 'agent-1', { json: true });

      expect(process.exitCode).toBe(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(String(consoleErrorSpy.mock.calls[0]?.[0])).toContain('Invalid object type');
    },
  );

  it('--type overrides prefix detection, and never strips the reference', async () => {
    await assignCommand(TASK_REF, 'agent-1', { json: true, type: 'issue' });
    expect(recorded()).toEqual([
      {
        method: 'PATCH',
        path: `/issues/${TASK_REF}/assign`,
        body: { agent_id: 'agent-1' },
      },
    ]);
  });

  it('--type also picks the task path for an issue-looking reference', async () => {
    await assignCommand('IS-eee666', 'agent-1', { json: true, type: 'task' });
    expect(lookupCalls()[0]!.path).toBe('/tasks/by-number/eee666');
  });

  it('a bare uuid still defaults to task, with no lookup', async () => {
    await assignCommand(TASK_UUID, undefined, { json: true, userId: '7' });
    expect(recorded()).toEqual([
      {
        method: 'PATCH',
        path: `/tasks/${TASK_UUID}/assign`,
        body: { user_id: 7 },
      },
    ]);
  });

  it('rejects an unknown --type before any request', async () => {
    await assignCommand(TASK_REF, 'agent-1', { json: true, type: 'mission' });
    expect(process.exitCode).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // `--confirm-reassign` takes over a task held by another agent (API 10.9.0).
  describe('--confirm-reassign', () => {
    it('folds confirm_reassign: true into the request body for a task', async () => {
      await assignCommand(TASK_REF, 'agent-1', { json: true, confirmReassign: true });
      expect(actionCalls()[0]!.body).toEqual({ agent_id: 'agent-1', confirm_reassign: true });
    });

    it('is omitted from the body when not set', async () => {
      await assignCommand(TASK_REF, 'agent-1', { json: true });
      expect(actionCalls()[0]!.body).toEqual({ agent_id: 'agent-1' });
    });

    it.each(['IS-eee666', 'ID-fff777', 'IN-ggg888'])(
      'is refused for %s before any request',
      async (ref) => {
        await assignCommand(ref, 'agent-1', { json: true, confirmReassign: true });
        expect(process.exitCode).toBe(1);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(String(consoleErrorSpy.mock.calls[0]?.[0])).toContain(
          '--confirm-reassign applies to tasks only',
        );
      },
    );
  });
});
