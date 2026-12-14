/**
 * `intent show` on the API 10.1.0 surface:
 *
 * - `intent show` renders the context bundle (docs by `when_to_use`, mission TL;DR,
 *   sibling handles, own items), `--no-bundle` maps to `?bundle=0`, `--slim` maps to
 *   `?slim=1` and prints the freshness probe including the `updated_at`/`last_log_id`
 *   pair.
 * - Freshness fields pass through untouched in `--json` (the CLI is a pass-through).
 * - LocalAdapter parity for the same surface, on a throwaway workspace.
 *
 * Cloud mode: mocked fetch, real CloudAdapter + command — pins the REQUEST the CLI
 * builds and the rendering of a populated bundle/probe. Local mode: real LocalAdapter.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { intentShowCommand } from '../src/commands/intent.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';
const UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';

type Dict = Record<string, unknown>;

let fetchSpy: ReturnType<typeof vi.spyOn>;
let logs: string[];
let errors: string[];

function requestUrl(index = 0): URL {
  return new URL(String(fetchSpy.mock.calls[index]?.[0]));
}

function rendered(): string {
  return logs.join('\n');
}

/** A populated 10.1.0 bundle — every section non-empty. */
const BUNDLE = {
  available_docs: [
    {
      slug: 'agent-api-contract',
      title: 'Agent API Contract',
      when_to_use: 'Before changing any response shape.',
      scope: 'area',
    },
  ],
  workspace_knowledge: [
    {
      slug: 'release-process',
      title: 'Release Process',
      when_to_use: null,
      scope: 'workspace',
    },
  ],
  orbit_docs: [],
  mission: {
    number: 'MS-aaaaaa',
    name: 'Q3 focus',
    status: 'active',
    outcome_tldr: 'Ship the bundle.',
  },
  siblings: [
    {
      number: 'IN-bbbbbb',
      name: 'Sibling intent',
      status: 'build',
      outcome_tldr: 'Neighbouring goal.',
    },
  ],
  items: [
    { number: 'TS-cccccc', title: 'Own task', status: 'todo', area: 'my-app' },
    { number: 'IS-dddddd', title: 'Own issue', status: 'open', area: null },
  ],
};

function intentData(extra: Dict = {}): Dict {
  return {
    id: UUID,
    intent_number: 'bndl01',
    display_number: 'IN-bndl01',
    name: 'Context bundle intent',
    outcome: null,
    design: null,
    plan: null,
    status: 'build',
    workspace_id: 'workspace-1',
    orbit_id: null,
    mission_id: null,
    assigned_user_id: null,
    assigned_agent_id: null,
    created_by: { type: 'agent', id: UUID, name: 'Test Agent' },
    metadata: [],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    last_log_id: 'log-99',
    ...extra,
  };
}

const SLIM_DATA = {
  number: 'IN-bndl01',
  name: 'Context bundle intent',
  status: 'build',
  outcome_tldr: 'Sessions stop re-fetching what they already hold.',
  design_tldr: 'Bundle on show, probe on slim.',
  plan_tldr: null,
  areas: ['my-app', 'my-cli'],
  mission: 'MS-aaaaaa',
  task_counts: { done: 2, todo: 1 },
  updated_at: '2026-08-01T00:00:00Z',
  last_log_id: 'log-99',
};

/** Answers like the 10.1.0 provider: slim wins, bundle rides unless bundle=0. */
function mockIntentEndpoint(): void {
  fetchSpy.mockImplementation((async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const body =
      url.searchParams.get('slim') === '1'
        ? { data: SLIM_DATA }
        : {
            data: intentData(
              url.searchParams.get('bundle') === '0'
                ? { work_logs: [] }
                : { work_logs: [], bundle: BUNDLE },
            ),
          };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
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

  vi.mocked(createAdapter).mockImplementation(
    async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

// ---------------------------------------------------------------------------
// Cloud — flag wiring: the request the CLI builds
// ---------------------------------------------------------------------------

describe('intent show flag wiring (cloud mode)', () => {
  it('sends no bundle/slim parameter at all by default', async () => {
    mockIntentEndpoint();
    await intentShowCommand('IN-bndl01', { json: false });
    expect(requestUrl(0).searchParams.get('bundle')).toBeNull();
    expect(requestUrl(0).searchParams.get('slim')).toBeNull();
    expect(errors).toEqual([]);
  });

  it('--no-bundle sends ?bundle=0', async () => {
    mockIntentEndpoint();
    await intentShowCommand('IN-bndl01', { json: false, bundle: false });
    expect(requestUrl(0).searchParams.get('bundle')).toBe('0');
    expect(requestUrl(0).searchParams.get('slim')).toBeNull();
  });

  it('--slim sends ?slim=1 and nothing else (slim wins over the other flags)', async () => {
    mockIntentEndpoint();
    await intentShowCommand('IN-bndl01', {
      json: false,
      slim: true,
      logs: false,
      bundle: false,
    });
    expect(requestUrl(0).searchParams.get('slim')).toBe('1');
    expect(requestUrl(0).searchParams.get('logs')).toBeNull();
    expect(requestUrl(0).searchParams.get('bundle')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Cloud — rendering
// ---------------------------------------------------------------------------

describe('intent show renders the bundle', () => {
  it('prints docs by when_to_use, the mission TL;DR, sibling handles and own items', async () => {
    mockIntentEndpoint();
    await intentShowCommand('IN-bndl01', { json: false });

    const text = rendered();
    expect(text).toContain('Context bundle:');
    // Docs listed BY their when_to_use (title only as fallback).
    expect(text).toContain('agent-api-contract [area] — Before changing any response shape.');
    expect(text).toContain('release-process [workspace] — Release Process');
    // Mission handle with its TL;DR.
    expect(text).toContain('Mission: Q3 focus [MS-aaaaaa] (active) — Ship the bundle.');
    // Sibling handles.
    expect(text).toContain('Sibling intent [IN-bbbbbb] (build) — Neighbouring goal.');
    // Own items, with the area tag only where one exists.
    expect(text).toContain('TS-cccccc Own task (todo) [my-app]');
    expect(text).toContain('IS-dddddd Own issue (open)');
    expect(text).not.toContain('IS-dddddd Own issue (open) [');
  });

  it('--no-bundle prints no bundle section at all', async () => {
    mockIntentEndpoint();
    await intentShowCommand('IN-bndl01', { json: false, bundle: false });
    expect(rendered()).not.toContain('Context bundle:');
  });
});

describe('intent show --slim renders the freshness probe', () => {
  it('prints handle, TL;DRs, areas, mission, task counts and the freshness pair', async () => {
    mockIntentEndpoint();
    await intentShowCommand('IN-bndl01', { json: false, slim: true });

    const text = rendered();
    expect(text).toContain('Intent: Context bundle intent [IN-bndl01]');
    expect(text).toContain('Status: build');
    expect(text).toContain('Outcome TL;DR: Sessions stop re-fetching what they already hold.');
    expect(text).toContain('Design TL;DR: Bundle on show, probe on slim.');
    expect(text).not.toContain('Plan TL;DR'); // null → omitted
    expect(text).toContain('Areas: my-app, my-cli');
    expect(text).toContain('Mission: MS-aaaaaa');
    expect(text).toContain('Tasks: done 2, todo 1');
    // The probe's reason to exist: BOTH halves of the pair, on one line.
    expect(text).toContain('Freshness: updated 2026-08-01T00:00:00Z · last log log-99');
  });

  it('tolerates an empty task_counts in either serialization ({} or [])', async () => {
    for (const empty of [{}, []]) {
      logs = [];
      fetchSpy.mockResolvedValue(
        new Response(JSON.stringify({ data: { ...SLIM_DATA, task_counts: empty } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }) as never,
      );
      await intentShowCommand('IN-bndl01', { json: false, slim: true });
      expect(rendered()).toContain('Tasks: none');
      expect(errors).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Cloud — freshness passthrough in --json
// ---------------------------------------------------------------------------

describe('freshness fields pass through in --json', () => {
  it('intent show --json echoes the raw body: pair + bundle intact', async () => {
    mockIntentEndpoint();
    await intentShowCommand('IN-bndl01', { json: true });

    const body = JSON.parse(logs.join('\n')) as { data: Dict };
    expect(body.data.updated_at).toBe('2026-08-01T00:00:00Z');
    expect(body.data.last_log_id).toBe('log-99');
    expect(body.data.bundle).toEqual(BUNDLE);
  });

  it('intent show --slim --json echoes the probe verbatim', async () => {
    mockIntentEndpoint();
    await intentShowCommand('IN-bndl01', { json: true, slim: true });
    expect(JSON.parse(logs.join('\n'))).toEqual({ data: SLIM_DATA });
  });
});

// ---------------------------------------------------------------------------
// Local — the local half of the same contract
// ---------------------------------------------------------------------------

describe('LocalAdapter — bundle and probe parity', () => {
  let dir: string;
  let adapter: LocalAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'orbitmap-intent-101-'));
    const workspacePath = join(dir, 'workspace');
    const store = new LocalStore(workspacePath);
    await store.scaffold({
      name: 'My Orbit',
      slug: 'my-orbit',
      area: { name: 'My App', slug: 'my-app' },
    });
    adapter = new LocalAdapter({ workspacePath, area: 'my-app' });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('show carries last_log_id and a bundle by default; bundle:false strips the key', async () => {
    const created = ((await adapter.createIntent({ name: 'Local intent' })) as {
      data: Dict;
    }).data;
    // The create echo carries the bundle too, like the provider's store().
    expect(created).toHaveProperty('bundle');
    expect(created.last_log_id).toBeNull();

    const number = created.display_number as string;
    const full = (await adapter.getIntent(number)) as { data: Dict };
    expect(full.data.last_log_id).toBeNull();
    expect(full.data.bundle).toMatchObject({
      available_docs: [],
      orbit_docs: [],
      mission: null,
      siblings: [],
      items: [],
    });

    const stripped = (await adapter.getIntent(number, { bundle: false })) as {
      data: Dict;
    };
    expect(stripped.data).not.toHaveProperty('bundle');
  });

  it('bundle: workspace docs by when_to_use, mission handle, siblings, own items', async () => {
    await adapter.importDocument({
      title: 'Release Process',
      type: 'guide',
      context: 'Before cutting a release.',
      content: 'Body.',
    });
    const mission = ((await adapter.createMission({ name: 'Q3 focus' })) as {
      data: Dict;
    }).data;
    const main = ((await adapter.createIntent({
      name: 'Main intent',
      outcome: 'Main TL;DR.\n---\nBody.',
    })) as { data: Dict }).data;
    const sibling = ((await adapter.createIntent({
      name: 'Sibling intent',
      outcome: 'Sibling TL;DR.\n---\nBody.',
    })) as { data: Dict }).data;
    for (const intent of [main, sibling]) {
      await adapter.linkMissionItem(mission.display_number as string, {
        item_type: 'intent',
        item_id: intent.id as string,
      });
    }
    const task = ((await adapter.createTask({ title: 'Own task' })) as { data: Dict })
      .data;
    await adapter.linkIntentItem(main.display_number as string, {
      item_type: 'task',
      item_id: task.task_id as string,
    });

    const shown = (await adapter.getIntent(main.display_number as string)) as {
      data: { bundle: Dict };
    };
    const bundle = shown.data.bundle;

    expect(bundle.available_docs).toEqual([]); // local docs are workspace-scoped
    expect(bundle.workspace_knowledge).toEqual([
      {
        slug: 'release-process',
        title: 'Release Process',
        when_to_use: 'Before cutting a release.',
        scope: 'workspace',
      },
    ]);
    expect(bundle.mission).toMatchObject({ name: 'Q3 focus', status: 'new' });
    expect(bundle.siblings).toEqual([
      {
        number: sibling.display_number,
        name: 'Sibling intent',
        status: 'new',
        outcome_tldr: 'Sibling TL;DR.',
      },
    ]);
    expect(bundle.items).toEqual([
      {
        number: task.display_number,
        title: 'Own task',
        status: expect.any(String),
        area: 'my-app',
      },
    ]);
  });

  it('slim: the probe with TL;DRs, sorted task_counts as an OBJECT, and the pair', async () => {
    const intent = ((await adapter.createIntent({
      name: 'Probe intent',
      outcome: 'Probe TL;DR.\n---\nBody.',
      design: 'Short design.',
    })) as { data: Dict }).data;
    const number = intent.display_number as string;

    // Empty: still a JSON OBJECT ({}), never [].
    let slim = (await adapter.getIntent(number, { slim: true })) as { data: Dict };
    expect(Array.isArray(slim.data.task_counts)).toBe(false);
    expect(slim.data.task_counts).toEqual({});

    const task = ((await adapter.createTask({ title: 'T1' })) as { data: Dict }).data;
    await adapter.linkIntentItem(number, {
      item_type: 'task',
      item_id: task.task_id as string,
    });

    slim = (await adapter.getIntent(number, { slim: true })) as { data: Dict };
    expect(slim.data).toMatchObject({
      number,
      name: 'Probe intent',
      outcome_tldr: 'Probe TL;DR.',
      design_tldr: 'Short design.',
      plan_tldr: null,
      areas: [],
      mission: null,
      last_log_id: null,
    });
    expect(slim.data.task_counts).toEqual({ [task.status as string]: 1 });
    expect(typeof slim.data.updated_at).toBe('string');
    // The probe never carries body fields, logs or the bundle.
    for (const absent of ['outcome', 'design', 'plan', 'work_logs', 'bundle']) {
      expect(slim.data).not.toHaveProperty(absent);
    }
  });
});
