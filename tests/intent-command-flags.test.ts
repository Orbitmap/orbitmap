/**
 * The flags of `intent create`, `intent update` and `intent show`: what reaches the request,
 * and what the local adapter does with the same fields.
 *
 * - `--design` / `--plan` (mirroring `--outcome`) land on the create and update bodies. The
 *   CloudAdapter forwards whatever the command passes to `body: data`, so the contract here
 *   is that the command layer puts the field on that object; `intent show` rendering them is
 *   covered against the goldens in `tests/contract/commands.test.ts`.
 * - `--areas a,b` maps to `area_ids[]` (slug-or-uuid) on `POST /intents` and
 *   `PATCH /intents/{id}`: comma split, trim, an effectively empty value rejected before any
 *   request. Create and update parse it separately, so both are pinned.
 * - `intent create --log <type>:<content>` (repeatable) COMPOSES the create with one
 *   `POST /intents/{id}/logs` per entry, in flag order — the create endpoint takes no
 *   `logs[]`. A failed entry never rolls back the create: the created intent is printed,
 *   each failed entry is named with its reason, and the exit code is non-zero.
 * - `intent show --no-logs` sends `?logs=0` (API 10.0.0); the default sends nothing.
 *
 * Local mode: a real LocalAdapter on a throwaway workspace — `area_ids` resolves to area
 * SLUGS (the local stand-in for the provider's uuids), and intent work logs pass
 * the work-log content guard, so `create --log` with entries below its floor is the
 * partial-failure path.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import {
  intentCreateCommand,
  intentShowCommand,
  intentUpdateCommand,
} from '../src/commands/intent.js';
import { OrbitMapAPIError } from '../src/errors.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';
const UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';

type Dict = Record<string, unknown>;

let fetchSpy: ReturnType<typeof vi.spyOn>;
let logs: string[];
let errors: string[];

function requestUrl(index = 0): URL {
  return new URL(String(fetchSpy.mock.calls[index]?.[0]));
}

/** The parsed JSON body of the n-th request. */
function body(index = 0): Dict {
  const init = fetchSpy.mock.calls[index]?.[1] as { body?: string } | undefined;
  return JSON.parse(init?.body ?? '{}') as Dict;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function intentData(extra: Dict = {}): Dict {
  return {
    id: UUID,
    intent_number: 'fff777',
    display_number: 'IN-fff777',
    name: 'Cut onboarding time in half',
    outcome: null,
    design: null,
    plan: null,
    status: 'new',
    workspace_id: 'workspace-1',
    orbit_id: null,
    mission_id: null,
    assigned_user_id: null,
    assigned_agent_id: null,
    created_by: { type: 'agent', id: UUID, name: 'Test Agent' },
    metadata: [],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

function intentResponse(extra: Dict = {}): Response {
  return jsonResponse({ data: intentData(extra) });
}

function apiError(code: string, message: string, status: number): Response {
  return jsonResponse({ error: { code, message, status } }, status);
}

const WORK_LOGS = [
  {
    id: 'log-1',
    type: 'decision',
    content: 'A long tail of prior decisions that bloats every fetch of this intent.',
    metadata: {},
    created_at: '2026-01-02T00:00:00Z',
    author: 'agent:test',
  },
];

/** Answers like the 10.0.0 provider: the work-log tail rides along unless `logs=0`. */
function mockIntentEndpoint(extra: Dict = {}): void {
  fetchSpy.mockImplementation((async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const withLogs = url.searchParams.get('logs') !== '0';
    return intentResponse(withLogs ? { ...extra, work_logs: WORK_LOGS } : extra);
  }) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.join(' ')));

  fetchSpy = vi.spyOn(globalThis, 'fetch');
  fetchSpy.mockImplementation((async () => intentResponse()) as never);

  vi.mocked(createAdapter).mockImplementation(
    async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

// ---------------------------------------------------------------------------
// intent create (cloud)
// ---------------------------------------------------------------------------

describe('intent create --design / --plan (cloud mode)', () => {
  it('sends design and plan on the create request body', async () => {
    await intentCreateCommand('Cut onboarding time in half', {
      json: true,
      outcome: 'New users reach first value in under 5 minutes',
      design: 'Two-step wizard replacing the current five-step form.',
      plan: 'Phase 1: wizard skeleton. Phase 2: inline validation.',
    });

    expect(process.exitCode).toBeUndefined();
    expect(body()).toMatchObject({
      name: 'Cut onboarding time in half',
      outcome: 'New users reach first value in under 5 minutes',
      design: 'Two-step wizard replacing the current five-step form.',
      plan: 'Phase 1: wizard skeleton. Phase 2: inline validation.',
    });
  });

  it('leaves design, plan and area_ids out entirely when the flags are absent', async () => {
    await intentCreateCommand('Cut onboarding time in half', { json: true });

    expect(body()).not.toHaveProperty('design');
    expect(body()).not.toHaveProperty('plan');
    expect(body()).not.toHaveProperty('area_ids');
  });
});

describe('intent create --areas (cloud mode)', () => {
  it('sends area_ids on the create body, comma-split and trimmed', async () => {
    await intentCreateCommand('Cut onboarding time in half', {
      json: true,
      areas: ' orbitmap-cli , acme-app ',
    });

    expect(process.exitCode).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(body()).toMatchObject({
      name: 'Cut onboarding time in half',
      area_ids: ['orbitmap-cli', 'acme-app'],
    });
  });

  it('rejects an effectively empty --areas before any request', async () => {
    await intentCreateCommand('Cut onboarding time in half', { json: false, areas: ' , ' });

    expect(process.exitCode).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('prints the declared areas in the text report', async () => {
    fetchSpy.mockImplementation((async () =>
      intentResponse({ area_ids: ['orbitmap-cli'] })) as never);

    await intentCreateCommand('Cut onboarding time in half', {
      json: false,
      areas: 'orbitmap-cli',
    });

    expect(process.exitCode).toBeUndefined();
    expect(logs.join('\n')).toContain('Declared areas: orbitmap-cli');
  });
});

describe('intent create --log (cloud mode)', () => {
  it('composes the create with one POST /intents/{id}/logs per entry, in order', async () => {
    await intentCreateCommand('Cut onboarding time in half', {
      json: false,
      log: ['note:first entry', 'decision:chose 3 FKs: one per target'],
    });

    expect(process.exitCode).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(requestUrl(0).href).toBe(`${API_URL}/intents`);
    expect(requestUrl(1).href).toBe(`${API_URL}/intents/${UUID}/logs`);
    expect(requestUrl(2).href).toBe(`${API_URL}/intents/${UUID}/logs`);
    expect(body(1)).toMatchObject({ type: 'note', content: 'first entry' });
    // Split on the FIRST colon only — content keeps its own colons.
    expect(body(2)).toMatchObject({
      type: 'decision',
      content: 'chose 3 FKs: one per target',
    });
    expect(logs.join('\n')).toContain('Logged 2 work log entries.');
  });

  it('rejects a malformed --log value before creating anything', async () => {
    await intentCreateCommand('Cut onboarding time in half', {
      json: false,
      log: ['no separator here'],
    });

    expect(process.exitCode).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects an invalid --log type before creating anything', async () => {
    await intentCreateCommand('Cut onboarding time in half', {
      json: false,
      log: ['status_change:client cannot author this'],
    });

    expect(process.exitCode).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports a partial failure: intent created, failed entries listed, exit 1', async () => {
    let calls = 0;
    fetchSpy.mockImplementation((async () => {
      calls += 1;
      if (calls === 3) return apiError('VALIDATION_ERROR', 'The content field is required.', 422);
      return intentResponse();
    }) as never);

    await intentCreateCommand('Cut onboarding time in half', {
      json: false,
      log: ['note:written fine', 'blocker:this one fails'],
    });

    expect(process.exitCode).toBe(1);
    // Every entry is attempted — the failure of one does not skip the rest, and the
    // report still names the created intent.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(logs.join('\n')).toContain('Intent created: Cut onboarding time in half [IN-fff777]');
    expect(logs.join('\n')).toContain('Logged 1 work log entry.');
    const warnings = errors.join('\n');
    expect(warnings).toContain('work log entry 2 (blocker) failed');
    expect(warnings).toContain('The content field is required.');
  });

  it('carries the failed entries in the --json payload with exit 1', async () => {
    let calls = 0;
    fetchSpy.mockImplementation((async () => {
      calls += 1;
      if (calls === 2) return apiError('VALIDATION_ERROR', 'Nope.', 422);
      return intentResponse();
    }) as never);

    await intentCreateCommand('Cut onboarding time in half', {
      json: true,
      log: ['note:fails', 'decision:succeeds'],
    });

    expect(process.exitCode).toBe(1);
    const payload = JSON.parse(logs.at(-1) as string) as Dict;
    expect(payload.log_entries_failed).toEqual([
      { index: 1, type: 'note', error: '[422] VALIDATION_ERROR: Nope.' },
    ]);
  });

  it('adds no failure fields to --json output when every entry lands', async () => {
    await intentCreateCommand('Cut onboarding time in half', {
      json: true,
      log: ['note:fine'],
    });

    expect(process.exitCode).toBeUndefined();
    const payload = JSON.parse(logs.at(-1) as string) as Dict;
    expect(payload).not.toHaveProperty('log_entries_failed');
  });
});

// ---------------------------------------------------------------------------
// intent update (cloud)
// ---------------------------------------------------------------------------

describe('intent update --design / --plan (cloud mode)', () => {
  it('sends design and plan on the update request body, and nothing else', async () => {
    await intentUpdateCommand('IN-fff777', {
      json: true,
      design: 'Revised: single-step form with inline validation.',
      plan: 'Revised: single milestone, ship behind a flag.',
    });

    expect(process.exitCode).toBeUndefined();
    expect(body()).toEqual({
      design: 'Revised: single-step form with inline validation.',
      plan: 'Revised: single milestone, ship behind a flag.',
    });
  });

  it('accepts --design alone, and --plan alone, as a complete update', async () => {
    await intentUpdateCommand('IN-fff777', { json: false, design: 'Design-only update.' });
    expect(process.exitCode).toBeUndefined();

    await intentUpdateCommand('IN-fff777', { json: false, plan: 'Plan-only update.' });
    expect(process.exitCode).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('still rejects an empty patch when design and plan are also absent', async () => {
    await intentUpdateCommand('IN-fff777', { json: false });

    expect(process.exitCode).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('intent update --areas (cloud mode)', () => {
  it('splits the comma list into area_ids[] on the PATCH body', async () => {
    mockIntentEndpoint({ area_ids: ['area-alpha', 'area-bravo'] });

    await intentUpdateCommand('IN-fff777', { json: false, areas: 'alpha, bravo' });

    const init = fetchSpy.mock.calls[0]?.[1] as { method?: string } | undefined;
    expect(init?.method).toBe('PATCH');
    expect(body(0)).toEqual({ area_ids: ['alpha', 'bravo'] });

    // The re-read half of the acceptance: the response's declared set is what prints.
    expect(logs.join('\n')).toContain('Declared areas: area-alpha, area-bravo');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('rejects an empty --areas value without a request', async () => {
    mockIntentEndpoint();

    await intentUpdateCommand('IN-fff777', { json: false, areas: ' , ' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect([...logs, ...errors].join('\n')).toContain('--areas needs at least one area');
  });

  it('leaves area_ids off the body entirely when --areas is not passed', async () => {
    mockIntentEndpoint();

    await intentUpdateCommand('IN-fff777', { json: false, title: 'Renamed' });

    expect(body(0)).toEqual({ name: 'Renamed' });
  });
});

// ---------------------------------------------------------------------------
// intent show (cloud)
// ---------------------------------------------------------------------------

describe('intent show (cloud mode)', () => {
  it('--no-logs sends ?logs=0, and the default sends nothing at all', async () => {
    mockIntentEndpoint();

    await intentShowCommand('IN-fff777', { json: false, logs: false });
    expect(requestUrl(0).pathname.endsWith('/intents/IN-fff777')).toBe(true);
    expect(requestUrl(0).searchParams.get('logs')).toBe('0');

    // Commander default (`opts.logs === true`) must keep the historical request.
    await intentShowCommand('IN-fff777', { json: false, logs: true });
    expect(requestUrl(1).searchParams.has('logs')).toBe(false);
  });

  it('prints the Areas line when the response carries area_ids', async () => {
    mockIntentEndpoint({ area_ids: ['area-alpha', 'area-bravo'] });

    await intentShowCommand('IN-fff777', { json: false });

    expect(logs.join('\n')).toContain('Areas: area-alpha, area-bravo');
  });
});

// ---------------------------------------------------------------------------
// Local mode — the same fields over files
// ---------------------------------------------------------------------------

describe('LocalAdapter — the local half of the same contract', () => {
  const AREA_SLUG = 'my-app';
  let dir: string;
  let adapter: LocalAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'orbitmap-intent-flags-'));
    const workspacePath = join(dir, 'workspace');
    const store = new LocalStore(workspacePath);
    await store.scaffold({
      name: 'My Orbit',
      slug: 'my-orbit',
      area: { name: 'My App', slug: AREA_SLUG },
    });
    await store.scaffoldArea({ name: 'My CLI', slug: 'my-cli' });
    adapter = new LocalAdapter({ workspacePath, area: AREA_SLUG });
    vi.mocked(createAdapter).mockImplementation(async () => adapter as never);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function createIntent(): Promise<string> {
    const created = (await adapter.createIntent({ name: 'Local intent' })) as {
      data: Dict;
    };
    return created.data.display_number as string;
  }

  it('omits work_logs on logs:false and answers it (empty) by default', async () => {
    const number = await createIntent();

    const full = (await adapter.getIntent(number)) as { data: Dict };
    expect(full.data.work_logs).toEqual([]);

    const trimmed = (await adapter.getIntent(number, { logs: false })) as { data: Dict };
    expect(trimmed.data).not.toHaveProperty('work_logs');
  });

  it('createIntent resolves area_ids to slugs, deduplicated, and show echoes them', async () => {
    const response = (await adapter.createIntent({
      name: 'Auth rework',
      area_ids: [AREA_SLUG, AREA_SLUG],
    })) as { data: Dict };

    expect(response.data.area_ids).toEqual([AREA_SLUG]);

    const shown = (await adapter.getIntent(response.data.display_number as string)) as {
      data: Dict;
    };
    expect(shown.data.area_ids).toEqual([AREA_SLUG]);
  });

  it('createIntent fails the whole create on an unknown area ref', async () => {
    await expect(
      adapter.createIntent({ name: 'Auth rework', area_ids: ['no-such-area'] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const list = (await adapter.listIntents()) as { data: unknown[] };
    expect(list.data).toHaveLength(0);
  });

  it('updateIntent area_ids declares areas (slugs), and a re-read shows them', async () => {
    const number = await createIntent();

    // Undeclared: the key is absent, exactly like the provider without pivot rows.
    const before = (await adapter.getIntent(number, { logs: false })) as { data: Dict };
    expect(before.data).not.toHaveProperty('area_ids');

    // Declare by slug and by uuid — both reference forms, deduped, stored as slugs.
    const areas = (await adapter.getAreas()) as { data: Array<Dict> };
    const cliUuid = areas.data.find((a) => a.slug === 'my-cli')!.id as string;
    await adapter.updateIntent(number, { area_ids: ['my-app', cliUuid, 'my-app'] });

    const after = (await adapter.getIntent(number, { logs: false })) as { data: Dict };
    expect(after.data.area_ids).toEqual(['my-app', 'my-cli']);

    // Replacing the declared set, not merging.
    await adapter.updateIntent(number, { area_ids: ['my-cli'] });
    const replaced = (await adapter.getIntent(number, { logs: false })) as { data: Dict };
    expect(replaced.data.area_ids).toEqual(['my-cli']);
  });

  it('an update declaring an unknown area fails whole, writing nothing', async () => {
    const number = await createIntent();

    await expect(
      adapter.updateIntent(number, { area_ids: ['my-app', 'does-not-exist'] }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof OrbitMapAPIError && error.code === 'NOT_FOUND',
    );

    const unchanged = (await adapter.getIntent(number, { logs: false })) as {
      data: Dict;
    };
    expect(unchanged.data).not.toHaveProperty('area_ids');
  });

  it('declared areas beat task-derived ones in the context matching material', async () => {
    const number = await createIntent();

    // A task in my-app linked to the intent → derived areas say my-app.
    const task = ((await adapter.createTask({ title: 'Derived' })) as { data: Dict })
      .data;
    await adapter.linkIntentItem(number, {
      item_type: 'task',
      item_id: task.task_id as string,
    });

    let context = (await adapter.getContext()) as { data: { intents: Dict[] } };
    expect(context.data.intents[0]!.areas).toEqual(['my-app']);

    // Declaring my-cli overrides the derivation.
    await adapter.updateIntent(number, { area_ids: ['my-cli'] });
    context = (await adapter.getContext()) as { data: { intents: Dict[] } };
    expect(context.data.intents[0]!.areas).toEqual(['my-cli']);
  });

  it('create --log reports the intent created and every guard-rejected entry', async () => {
    await intentCreateCommand('Auth rework', {
      json: false,
      log: ['note:one', 'decision:two'],
    });

    expect(process.exitCode).toBe(1);
    expect(logs.join('\n')).toContain('Intent created: Auth rework');
    const warnings = errors.join('\n');
    expect(warnings).toContain('work log entry 1 (note) failed');
    expect(warnings).toContain('work log entry 2 (decision) failed');
    expect(warnings).toContain('WORK_LOG_CONTENT_TOO_SHORT');

    // The create itself stands — the failed log entries never roll it back.
    const list = (await adapter.listIntents()) as { data: unknown[] };
    expect(list.data).toHaveLength(1);
  });
});
