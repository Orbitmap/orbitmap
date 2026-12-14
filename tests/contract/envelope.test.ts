/**
 * Response-envelope contract, exercised through the real consumer parsing layer
 * (`OrbitMapClient.request` in src/adapters/cloud.ts).
 *
 * Every Agent API response is one of three shapes:
 *
 *     Success (single):  { "data": { ... } }
 *     Success (list):    { "data": [ ... ], "meta": { "count": <int> } }
 *     Error:             { "error": { "code", "message", "status" } }
 *
 * The CLI client returns the
 * **full body** untouched — the command layer reads `response.data` itself.
 * These tests pin that behaviour against the provider goldens.
 *
 * Plus one documented divergence: billing/usage-limit rejections (402/429)
 * return a flat `{ error: "<string>", message }` shape.
 * The CLI normalises it into an OrbitMapAPIError by dispatching on the *type*
 * of `error`.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

// Bypass the real auth/config layer — the client takes explicit args anyway.
vi.mock('../../src/config.js', () => ({
  resolveAuth: vi.fn().mockResolvedValue({
    apiKey: 'test-key',
    area: 'test-area',
    apiUrl: 'https://test.orbitmap.ai/api/agent',
  }),
  DEFAULT_API_HOST: 'https://app.orbitmap.ai',
  DEFAULT_API_URL: 'https://app.orbitmap.ai/api/agent',
}));

import { OrbitMapClient } from '../../src/adapters/cloud.js';
import {
  AREA_CONTEXT_REQUIRED,
  AREA_WORKSPACE_MISMATCH,
  INSUFFICIENT_AREA_ROLE,
  NO_AREA_ACCESS,
  OrbitMapAPIError,
  WORKSPACE_CONTEXT_REQUIRED,
  WORKSPACE_NOT_FOUND,
} from '../../src/errors.js';
import { loadGolden, loadManifest, successNames, errorNames } from './fixtures.js';
import { createLocalWorkspace, destroyLocalWorkspace } from './local-harness.js';

function newClient(): OrbitMapClient {
  return new OrbitMapClient('test-key', 'test-area', 'https://test.orbitmap.ai/api/agent');
}

function mockFetch(body: unknown, status: number): void {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Structural checks straight from the goldens
// ---------------------------------------------------------------------------

describe('success envelope shape', () => {
  it.each(successNames())('%s is single (data object) or list (data + meta.count)', (name) => {
    const body = loadGolden(name);
    expect('error' in body, `${name} is a success fixture but has an error key`).toBe(false);
    expect('data' in body, `${name} success envelope missing 'data'`).toBe(true);
    const data = body.data;
    if (Array.isArray(data)) {
      expect('meta' in body, `${name} list envelope missing 'meta'`).toBe(true);
      expect(typeof (body.meta as { count?: unknown }).count).toBe('number');
    } else {
      expect(typeof data, `${name} 'data' must be object or list`).toBe('object');
      expect(data).not.toBeNull();
    }
  });
});

describe('error envelope shape', () => {
  it.each(errorNames())('%s carries error.{code, message, status}', (name) => {
    const body = loadGolden(name) as { error: Record<string, unknown> };
    expect('error' in body, `${name} error envelope missing 'error'`).toBe(true);
    expect(typeof body.error.code).toBe('string');
    expect(typeof body.error.message).toBe('string');
    expect(typeof body.error.status).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// The real consumer parsing layer: OrbitMapClient.request
// ---------------------------------------------------------------------------

describe('OrbitMapClient.request — success', () => {
  it('returns the full single-object body untouched (no data unwrap)', async () => {
    const body = loadGolden('context');
    mockFetch(body, 200);
    const result = await newClient().getContext();
    expect(result).toEqual(body);
    expect((result as { data: { agent: unknown } }).data.agent).toBeDefined();
  });

  it('returns the full list body with data array + meta.count', async () => {
    const body = loadGolden('tasks-list');
    mockFetch(body, 200);
    const result = (await newClient().getTasks()) as { data: unknown[]; meta: { count: number } };
    expect(result).toEqual(body);
    expect(Array.isArray(result.data)).toBe(true);
    expect(result.meta.count).toBe(result.data.length);
  });
});

describe('OrbitMapClient.request — error envelope → OrbitMapAPIError', () => {
  // Goldens the client passes through untouched. `error-403-rich` moved from
  // INSUFFICIENT_PROJECT_ROLE to INSUFFICIENT_AREA_ROLE in the provider's
  // workspace/area pivot; the CLI accepts both spellings (ERROR_CODE_ALIASES),
  // so what is pinned here is the wire code the goldens now actually carry.
  const cases: Array<[string, string, number]> = [
    ['error-401', 'MISSING_AUTH', 401],
    ['error-403', 'ACCESS_DENIED', 403],
    ['error-403-rich', INSUFFICIENT_AREA_ROLE, 403],
    ['error-403-workspace-no-access', 'OWNER_NO_WORKSPACE_ACCESS', 403],
    ['error-403-workspace-role', 'INSUFFICIENT_WORKSPACE_ROLE', 403],
    ['error-400-no-area-access', NO_AREA_ACCESS, 400],
    ['error-404', 'TASK_NOT_FOUND', 404],
    ['error-404-workspace', WORKSPACE_NOT_FOUND, 404],
  ];

  it.each(cases)('%s → code %s, status %d', async (name, code, status) => {
    const body = loadGolden(name) as { error: { message: string } };
    mockFetch(body, status);
    await expect(newClient().getContext()).rejects.toMatchObject({
      name: 'OrbitMapAPIError',
      code,
      status,
      message: body.error.message,
    });
  });

  // API 10.22.0: a CLI below the server's minimum is refused on every route with
  // 426 CLI_UPGRADE_REQUIRED; the details carry the versions and the server's update command.
  it('error-426-cli-upgrade-required → CLI_UPGRADE_REQUIRED 426 with version details', async () => {
    const body = loadGolden('error-426-cli-upgrade-required') as {
      error: { message: string; details: Record<string, string> };
    };
    mockFetch(body, 426);
    await expect(newClient().getContext()).rejects.toMatchObject({
      name: 'OrbitMapAPIError',
      code: 'CLI_UPGRADE_REQUIRED',
      canonicalCode: 'CLI_UPGRADE_REQUIRED',
      status: 426,
      message: body.error.message,
      details: {
        minimum_version: body.error.details['minimum_version'],
        current_version: body.error.details['current_version'],
        update_command: 'npx orbitmap@latest',
      },
    });
  });

  // The three codes `CloudAdapter.explainContextError` augments. The server knows what it
  // received; only the CLI knows what it *sent*, so these are the one place where the wire
  // message is NOT passed through verbatim — the server's sentence is kept and the client's
  // half (which knob to turn, which headers went out) is appended. Pinning them against the
  // goldens is what keeps that augmentation attached to the real 8.x error bodies.
  const contextCases: Array<[string, string, number]> = [
    ['error-400-workspace-context', WORKSPACE_CONTEXT_REQUIRED, 400],
    ['error-400-area-context', AREA_CONTEXT_REQUIRED, 400],
  ];

  // API 9.0.0 REMOVED `error-422-area-workspace-mismatch` — the workspace ceiling answers
  // 403 ACCESS_DENIED before the area and the workspace are ever compared — so the vendored
  // artifact has no such golden and this asserts its replacement instead. A consumer must
  // not dual-read a 422 here.
  it('error-403-workspace-header-mismatch → passes through unaugmented', async () => {
    const body = loadGolden('error-403-workspace-header-mismatch') as {
      error: { message: string };
    };
    mockFetch(body, 403);

    await expect(newClient().getContext()).rejects.toMatchObject({
      name: 'OrbitMapAPIError',
      status: 403,
      message: body.error.message,
    });
  });

  it.each(contextCases)(
    '%s → %s, server message kept and the client hint appended',
    async (name, code, status) => {
      const body = loadGolden(name) as { error: { message: string } };
      mockFetch(body, status);
      const error = (await newClient()
        .getContext()
        .then(
          () => undefined,
          (caught: unknown) => caught,
        )) as OrbitMapAPIError;

      expect(error).toBeInstanceOf(OrbitMapAPIError);
      expect(error.code).toBe(code);
      expect(error.canonicalCode).toBe(code);
      expect(error.status).toBe(status);
      // The provider's own wording survives; the CLI only adds to it.
      expect(error.message).toContain(body.error.message);
      expect(error.message.length).toBeGreaterThan(body.error.message.length);
      // …and it reports the context the client actually put on the wire.
      expect(error.details?.sent_context).toEqual({ 'X-Orbitmap-Area': 'test-area' });
    },
  );

  it('preserves field-validation details when present', async () => {
    // Synthesised against the documented ApiErrorBody.details shape — the goldens
    // do not currently carry a 422 validation envelope, but the consumer maps it.
    const body = {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'The given data was invalid.',
        status: 422,
        details: { title: ['The title field is required.'] },
      },
    };
    mockFetch(body, 422);
    try {
      await newClient().getContext();
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(OrbitMapAPIError);
      expect((err as OrbitMapAPIError).details).toEqual(body.error.details);
    }
  });
});

// ---------------------------------------------------------------------------
// Billing / usage-limit divergence
// ---------------------------------------------------------------------------

describe('billing flat-error handling', () => {
  // The provider returns a flat { error: "<string>", message } for 402/429
  // instead of the standard envelope. The CLI dispatches on the type of the
  // `error` field and normalises the flat shape into a rich OrbitMapAPIError
  // with a status-derived code, preserving the human-readable billing message.
  const flatCases: Array<[number, string]> = [
    [402, 'PAYMENT_REQUIRED'],
    [429, 'RATE_LIMITED'],
  ];

  it.each(flatCases)('%d → %s with the billing message preserved', async (status, code) => {
    const flat = { error: 'Usage limit exceeded', message: 'You have hit your plan limit.' };
    mockFetch(flat, status);
    try {
      await newClient().getContext();
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(OrbitMapAPIError);
      const e = err as OrbitMapAPIError;
      expect(e.code).toBe(code);
      expect(e.status).toBe(status);
      expect(e.message).toContain('plan limit');
    }
  });

  it('falls back to USAGE_LIMIT for other statuses with a flat error string', async () => {
    const flat = { error: 'Some other limit hit' };
    mockFetch(flat, 403);
    try {
      await newClient().getContext();
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(OrbitMapAPIError);
      const e = err as OrbitMapAPIError;
      expect(e.code).toBe('USAGE_LIMIT');
      expect(e.message).toBe('Some other limit hit');
    }
  });
});

// ---------------------------------------------------------------------------
// 204 No Content
// ---------------------------------------------------------------------------

describe('204 No Content', () => {
  it('returns undefined with no body to parse', async () => {
    mockFetch(null, 204);
    const result = await newClient().removeTaskDependency('task-1', 'task-2');
    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The same envelope contract, produced by the LocalAdapter
// ---------------------------------------------------------------------------

describe('LocalAdapter envelope contract', () => {
  it('returns success envelopes in the golden shapes (single + list)', async () => {
    const workspace = await createLocalWorkspace();
    try {
      const single = (await workspace.adapter.getContext()) as Record<string, unknown>;
      expect('error' in single).toBe(false);
      expect(typeof single.data).toBe('object');
      expect(single.data).not.toBeNull();
      expect(Array.isArray(single.data)).toBe(false);

      await workspace.adapter.createTask({ title: 'Enveloped' });
      const list = (await workspace.adapter.getTasks()) as {
        data: unknown[];
        meta: { count: number };
      };
      expect(Array.isArray(list.data)).toBe(true);
      expect(list.meta.count).toBe(list.data.length);
    } finally {
      await destroyLocalWorkspace(workspace);
    }
  });

  it('raises the same OrbitMapAPIError shape the error goldens describe', async () => {
    const workspace = await createLocalWorkspace();
    try {
      const cases: Array<[() => Promise<unknown>, string, number]> = [
        [() => workspace.adapter.getTask('TS-999999'), 'NOT_FOUND', 404],
        [
          () => workspace.adapter.createTask({ title: 'Bad', status: 'nope' }),
          'VALIDATION_ERROR',
          422,
        ],
        [() => workspace.adapter.listOrbits(), 'NOT_SUPPORTED_IN_LOCAL_MODE', 400],
      ];

      for (const [call, code, status] of cases) {
        const error = await call().then(
          () => undefined,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(OrbitMapAPIError);
        const api = error as OrbitMapAPIError;
        expect(api.code).toBe(code);
        expect(typeof api.message).toBe('string');
        expect(api.message.length).toBeGreaterThan(0);
        expect(api.status).toBe(status);
      }
    } finally {
      await destroyLocalWorkspace(workspace);
    }
  });
});

// Reference the manifest so an empty error/success set fails loudly rather than
// silently passing zero parametrised cases.
describe('fixture coverage sanity', () => {
  it('has both success and error goldens to exercise', () => {
    const m = loadManifest();
    expect(m.fixtures.filter((e) => e.status < 400).length).toBeGreaterThan(0);
    expect(m.fixtures.filter((e) => e.status >= 400).length).toBeGreaterThan(0);
  });
});
