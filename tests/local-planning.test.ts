import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { OrbitMapAPIError } from '../src/errors.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'contract', 'fixtures');
const AREA_SLUG = 'my-app';

let dir: string;
let adapter: LocalAdapter;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-planning-'));
  const workspacePath = join(dir, 'workspace');
  const store = new LocalStore(workspacePath);
  await store.scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'My App', slug: AREA_SLUG },
  });
  adapter = new LocalAdapter({ workspacePath, area: AREA_SLUG });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ── Helpers ─────────────────────────────────────────────────────────────────

type Dict = Record<string, unknown>;

interface Envelope<T> {
  data: T;
  meta?: Dict;
}

async function fixtureKeys(name: string, path: 'data' | 'data[0]'): Promise<string[]> {
  const raw = JSON.parse(await readFile(join(FIXTURES, `${name}.json`), 'utf8')) as {
    data: Dict | Dict[];
  };
  const target = path === 'data' ? (raw.data as Dict) : (raw.data as Dict[])[0]!;
  return Object.keys(target).sort();
}

async function createMission(name: string, extra: Dict = {}): Promise<Dict> {
  const response = (await adapter.createMission({ name, ...extra })) as Envelope<Dict>;
  return response.data;
}

async function createIntent(name: string, extra: Dict = {}): Promise<Dict> {
  const response = (await adapter.createIntent({ name, ...extra })) as Envelope<Dict>;
  return response.data;
}

/** A transition request carries at least one log entry (the cloud's log gate). */
const LOG = [{ type: 'note', content: 'Settled the open question before moving on.' }];

/** An accepted outcomes list — leaving `new` needs one (the cloud's outcomes gate). */
const ACCEPTED_OUTCOME = [
  '# Outcomes list',
  '1. A user can export a report [user]',
  '',
  '## Source',
  'Outcomes accepted by Ada on 2026-11-01',
].join('\n');

async function createTask(title: string, extra: Dict = {}): Promise<Dict> {
  const response = (await adapter.createTask({ title, ...extra })) as Envelope<Dict>;
  return response.data;
}

async function taskShape(displayNumber: string): Promise<Dict> {
  const response = (await adapter.getTask(displayNumber)) as Envelope<Dict>;
  return response.data.task as Dict;
}

async function expectApiError(
  run: () => Promise<unknown>,
  code: string,
): Promise<OrbitMapAPIError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OrbitMapAPIError);
  expect((caught as OrbitMapAPIError).code).toBe(code);
  return caught as OrbitMapAPIError;
}

// ── Missions ────────────────────────────────────────────────────────────────

describe('missions', () => {
  it('creates a mission in the contract envelope shape', async () => {
    const data = await createMission('Ship v1', {
      description: 'The first milestone.',
      outcome: 'v1 in production.',
      end_date: '2026-09-30',
    });

    expect(Object.keys(data).sort()).toEqual(await fixtureKeys('mission-create', 'data'));
    expect(data.name).toBe('Ship v1');
    expect(data.description).toBe('The first milestone.');
    expect(data.outcome).toBe('v1 in production.');
    expect(data.status).toBe('new');
    expect(data.end_date).toBe('2026-09-30');
    expect(data.start_date).toBeNull();
    expect(data.display_number).toMatch(/^MS-[a-hj-km-np-z2-9]{6}$/);
    expect(data.mission_number).toBe((data.display_number as string).slice(3));
    expect(data.created_by).toEqual({
      type: 'agent',
      id: 'local-agent',
      name: 'Local Agent',
    });
    expect(typeof data.workspace_id).toBe('string');
  });

  it('lists missions with the contract row shape and filters by status', async () => {
    await createMission('Alpha');
    const beta = await createMission('Beta');
    await adapter.setMissionStatus(beta.display_number as string, { status: 'active', logs: LOG });

    const all = (await adapter.listMissions()) as Envelope<Dict[]>;
    expect(all.data).toHaveLength(2);
    // Missions have no area dimension, so `areas` is null and `per_area` empty — the same
    // answer the provider gives for `/missions` (9.0.0).
    expect(all.meta).toMatchObject({
      count: 2,
      total: 2,
      next_cursor: null,
      per_area: [],
      scope: 'workspace',
      applied_filters: {
        areas: null,
        status: 'new,active',
        hidden_by_status: 0,
        assignee: null,
        limit: 30,
      },
    });
    expect(Object.keys(all.data[0]!).sort()).toEqual(
      await fixtureKeys('missions-list', 'data[0]'),
    );

    const active = (await adapter.listMissions({ status: 'active' })) as Envelope<Dict[]>;
    expect(active.data.map((m) => m.name)).toEqual(['Beta']);

    const limited = (await adapter.listMissions({ limit: '1' })) as Envelope<Dict[]>;
    expect(limited.data).toHaveLength(1);
  });

  it('resolves a mission by uuid and by bare code', async () => {
    const mission = await createMission('Ship v1');

    const byUuid = (await adapter.getMission(mission.id as string)) as Envelope<Dict>;
    const byCode = (await adapter.getMission((mission.display_number as string).slice(3))) as Envelope<Dict>;

    expect(byUuid.data.display_number).toBe(mission.display_number);
    expect(byCode.data.display_number).toBe(mission.display_number);
  });

  it('updates name, description, outcome and end date', async () => {
    const mission = await createMission('Ship v1', { description: 'Old.' });

    const updated = (await adapter.updateMission(mission.display_number as string, {
      name: 'Ship v1.1',
      description: 'New.',
      outcome: 'Better outcome.',
      end_date: '2026-12-01',
    })) as Envelope<Dict>;

    expect(updated.data.name).toBe('Ship v1.1');
    expect(updated.data.description).toBe('New.');
    expect(updated.data.outcome).toBe('Better outcome.');
    expect(updated.data.end_date).toBe('2026-12-01');

    await expectApiError(
      () => adapter.updateMission(mission.display_number as string, {}),
      'VALIDATION_ERROR',
    );
  });

  it('rejects a second active mission and names the rule', async () => {
    const first = await createMission('Alpha');
    const second = await createMission('Beta');

    await adapter.setMissionStatus(first.display_number as string, { status: 'active', logs: LOG });

    const error = await expectApiError(
      () =>
        adapter.setMissionStatus(second.display_number as string, { status: 'active', logs: LOG }),
      'MISSION_ALREADY_ACTIVE',
    );
    expect(error.message).toBe('Mission "Alpha" is already active in this workspace.');
  });

  it('allows activating once the previous mission is completed', async () => {
    const first = await createMission('Alpha');
    const second = await createMission('Beta');

    await adapter.setMissionStatus(first.display_number as string, { status: 'active', logs: LOG });
    await adapter.setMissionStatus(first.display_number as string, {
      status: 'completed',
      logs: [{ type: 'note', content: 'Alpha shipped; wrapping the mission up.' }],
    });

    const activated = (await adapter.setMissionStatus(second.display_number as string, {
      status: 'active',
      logs: LOG,
    })) as Envelope<Dict>;

    expect(activated.data.status).toBe('active');
    expect(activated.data.start_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('rejects an invalid mission status', async () => {
    const mission = await createMission('Alpha');
    await expectApiError(
      () => adapter.setMissionStatus(mission.display_number as string, { status: 'wip' }),
      'VALIDATION_ERROR',
    );
  });
});

// ── Intents ─────────────────────────────────────────────────────────────────

describe('intents', () => {
  it('creates an intent in the contract envelope shape', async () => {
    const data = await createIntent('Auth rework', {
      outcome: 'Sessions are stateless.',
      design: 'Use short-lived JWTs with a refresh token rotation.',
      plan: 'Ship the token service first, then migrate sessions.',
    });

    expect(Object.keys(data).sort()).toEqual(await fixtureKeys('intent-create', 'data'));
    expect(data.name).toBe('Auth rework');
    expect(data.outcome).toBe('Sessions are stateless.');
    expect(data.design).toBe('Use short-lived JWTs with a refresh token rotation.');
    expect(data.plan).toBe('Ship the token service first, then migrate sessions.');
    expect(data.status).toBe('new');
    expect(data.display_number).toMatch(/^IN-[a-hj-km-np-z2-9]{6}$/);
    expect(data.intent_number).toBe((data.display_number as string).slice(3));
    expect(data.orbit_id).toBeNull();
    expect(data.mission_id).toBeNull();
  });

  it('walks the full status ladder and rejects an invalid status', async () => {
    const intent = await createIntent('Auth rework', { outcome: ACCEPTED_OUTCOME });
    const number = intent.display_number as string;

    for (const status of ['design', 'plan', 'build']) {
      const updated = (await adapter.updateIntent(number, {
        status,
        logs: [{ type: 'note', content: `Finished the ${status} phase of the rework.` }],
      })) as Envelope<Dict>;
      expect(updated.data.status).toBe(status);
    }

    // `done` refuses an outcome line that is neither verified nor struck.
    await adapter.updateIntent(number, { outcome: ACCEPTED_OUTCOME.replace('[user]', '[user] ✅') });
    const done = (await adapter.updateIntent(number, {
      status: 'done',
      logs: [{ type: 'note', content: 'Shipped and checked against every outcome line.' }],
    })) as Envelope<Dict>;
    expect(done.data.status).toBe('done');
  });

  it('updates name, outcome, design and plan, and rejects an empty patch', async () => {
    const intent = await createIntent('Auth rework', {
      outcome: 'Old outcome.',
      design: 'Old design.',
      plan: 'Old plan.',
    });
    const number = intent.display_number as string;

    const updated = (await adapter.updateIntent(number, {
      name: 'Auth rework v2',
      outcome: 'New outcome.',
      design: 'New design.',
      plan: 'New plan.',
    })) as Envelope<Dict>;

    expect(updated.data.name).toBe('Auth rework v2');
    expect(updated.data.outcome).toBe('New outcome.');
    expect(updated.data.design).toBe('New design.');
    expect(updated.data.plan).toBe('New plan.');

    // --design alone is a valid patch (mirrors --outcome alone).
    const designOnly = (await adapter.updateIntent(number, {
      design: 'Design-only update.',
    })) as Envelope<Dict>;
    expect(designOnly.data.design).toBe('Design-only update.');
    expect(designOnly.data.name).toBe('Auth rework v2');

    // --plan alone is likewise a valid patch.
    const planOnly = (await adapter.updateIntent(number, {
      plan: 'Plan-only update.',
    })) as Envelope<Dict>;
    expect(planOnly.data.plan).toBe('Plan-only update.');
    expect(planOnly.data.name).toBe('Auth rework v2');

    await expectApiError(() => adapter.updateIntent(number, {}), 'VALIDATION_ERROR');
  });

  it('filters intents by status', async () => {
    await createIntent('Auth rework');
    const billing = await createIntent('Billing', { outcome: ACCEPTED_OUTCOME });
    await adapter.updateIntent(billing.display_number as string, { status: 'build', logs: LOG });

    const built = (await adapter.listIntents({ status: 'build' })) as Envelope<Dict[]>;
    expect(built.data.map((i) => i.name)).toEqual(['Billing']);
  });
});

// ── Link routing ────────────────────────────────────────────────────────────

describe('link routing', () => {
  it('clears a direct mission when the task is linked to an intent', async () => {
    const mission = await createMission('Ship v1');
    const intent = await createIntent('Auth rework');
    const task = await createTask('Rotate keys', {
      mission_id: mission.display_number as string,
    });

    expect((await taskShape(task.display_number as string)).mission_id).toBe(mission.display_number);

    const linked = (await adapter.linkIntentItem(intent.display_number as string, {
      item_type: 'task',
      item_id: task.display_number as string,
    })) as Envelope<Dict>;

    expect(linked.data.linked).toBe(true);
    expect(linked.data.item_type).toBe('task');
    expect(linked.data.item_number).toBe(task.display_number);

    const after = await taskShape(task.display_number as string);
    expect(after.intent_id).toBe(intent.display_number);
    expect(after.mission_id).toBeNull();
  });

  it('rejects a direct mission link on an intent-linked item', async () => {
    const mission = await createMission('Ship v1');
    const intent = await createIntent('Auth rework');
    const task = await createTask('Rotate keys');

    await adapter.linkIntentItem(intent.display_number as string, {
      item_type: 'task',
      item_id: task.display_number as string,
    });

    const error = await expectApiError(
      () =>
        adapter.linkMissionItem(mission.display_number as string, {
          item_type: 'task',
          item_id: task.display_number as string,
        }),
      'VALIDATION_ERROR',
    );
    expect(error.message).toContain('Intent-exclusive mission');
  });

  it('links and unlinks an intent to a mission', async () => {
    const mission = await createMission('Ship v1');
    const intent = await createIntent('Auth rework');

    await adapter.linkMissionItem(mission.display_number as string, {
      item_type: 'intent',
      item_id: intent.display_number as string,
    });
    let show = (await adapter.getIntent(intent.display_number as string)) as Envelope<Dict>;
    expect(show.data.mission_id).toBe(mission.display_number);

    const unlinked = (await adapter.unlinkMissionItem(mission.display_number as string, {
      item_type: 'intent',
      item_id: intent.display_number as string,
    })) as Envelope<Dict>;
    expect(unlinked.data.unlinked).toBe(true);

    show = (await adapter.getIntent(intent.display_number as string)) as Envelope<Dict>;
    expect(show.data.mission_id).toBeNull();
  });

  it('unlinks a task from its intent', async () => {
    const intent = await createIntent('Auth rework');
    const task = await createTask('Rotate keys');

    await adapter.linkIntentItem(intent.display_number as string, {
      item_type: 'task',
      item_id: task.display_number as string,
    });
    await adapter.unlinkIntentItem(intent.display_number as string, {
      item_type: 'task',
      item_id: task.display_number as string,
    });

    expect((await taskShape(task.display_number as string)).intent_id).toBeNull();
  });

  it('rejects an unsupported item type', async () => {
    const intent = await createIntent('Auth rework');
    await expectApiError(
      () =>
        adapter.linkIntentItem(intent.display_number as string, {
          item_type: 'idea',
          item_id: 'ID-zzzzzz',
        }),
      'VALIDATION_ERROR',
    );
  });

  // The server validates `item_id` as an EntityRef (uuid, display number or bare code), so
  // the local adapter resolves the same three forms.
  it('links by item uuid and unlinks by bare code', async () => {
    const intent = await createIntent('Auth rework');
    const task = await createTask('Rotate keys');

    const linked = (await adapter.linkIntentItem(intent.display_number as string, {
      item_type: 'task',
      item_id: task.task_id as string,
    })) as Envelope<Dict>;
    expect(linked.data.linked).toBe(true);
    expect((await taskShape(task.display_number as string)).intent_id).toBe(intent.display_number);

    await adapter.unlinkIntentItem(intent.display_number as string, {
      item_type: 'task',
      item_id: task.task_number as string, // the bare code
    });
    expect((await taskShape(task.display_number as string)).intent_id).toBeNull();
  });

  it('links a mission item by bare code and unlinks it by uuid', async () => {
    const mission = await createMission('Ship v1');
    const intent = await createIntent('Auth rework');

    await adapter.linkMissionItem(mission.display_number as string, {
      item_type: 'intent',
      item_id: (intent.display_number as string).slice(3), // the bare code
    });
    let show = (await adapter.getIntent(intent.display_number as string)) as Envelope<Dict>;
    expect(show.data.mission_id).toBe(mission.display_number);

    const unlinked = (await adapter.unlinkMissionItem(mission.display_number as string, {
      item_type: 'intent',
      item_id: intent.id as string,
    })) as Envelope<Dict>;
    expect(unlinked.data.unlinked).toBe(true);

    show = (await adapter.getIntent(intent.display_number as string)) as Envelope<Dict>;
    expect(show.data.mission_id).toBeNull();
  });

  it('still names the kind mismatch when a bare code exists under another type only', async () => {
    const intent = await createIntent('Auth rework');
    const task = await createTask('Rotate keys'); // a task code is no issue code

    const error = await expectApiError(
      () =>
        adapter.linkIntentItem(intent.display_number as string, {
          item_type: 'issue',
          item_id: task.display_number as string,
        }),
      'VALIDATION_ERROR',
    );
    expect(error.message).toContain('is a task, not a issue');
  });
});

// ── Mission aggregation ─────────────────────────────────────────────────────

describe('mission show aggregation', () => {
  it('lists directly linked items and items linked through an intent', async () => {
    const mission = await createMission('Ship v1');
    const intent = await createIntent('Auth rework');
    const direct = await createTask('Directly attached', {
      mission_id: mission.display_number as string,
    });
    const viaIntent = await createTask('Attached through the intent');

    await adapter.linkMissionItem(mission.display_number as string, {
      item_type: 'intent',
      item_id: intent.display_number as string,
    });
    await adapter.linkIntentItem(intent.display_number as string, {
      item_type: 'task',
      item_id: viaIntent.display_number as string,
    });
    await adapter.updateTaskStatus(viaIntent.display_number as string, 'in_progress');

    const response = (await adapter.getMission(
      mission.display_number as string,
    )) as Envelope<Dict>;
    const items = response.data.items as {
      intents: Dict[];
      tasks: Dict[];
      issues: Dict[];
      ideas: Dict[];
    };

    expect(items.intents).toHaveLength(1);
    expect(items.intents[0]).toMatchObject({
      type: 'intent',
      display_number: intent.display_number,
      title: 'Auth rework',
      status: 'new',
      linked_via: 'direct',
    });

    expect(items.tasks).toHaveLength(2);
    // Same-second creates share `created_at` and codes are random, so look rows up by number.
    expect(items.tasks.map((t) => t.display_number).sort()).toEqual(
      [direct.display_number, viaIntent.display_number].sort(),
    );
    const row = (number: unknown): Dict | undefined =>
      items.tasks.find((t) => t.display_number === number);
    expect(row(direct.display_number)).toMatchObject({
      status: 'todo',
      linked_via: 'direct',
    });
    expect(row(viaIntent.display_number)).toMatchObject({
      status: 'in_progress',
      linked_via: intent.display_number,
    });

    expect(response.data.items_count).toBe(3);
  });

  it('drops items once they are unlinked', async () => {
    const mission = await createMission('Ship v1');
    const task = await createTask('Directly attached', {
      mission_id: mission.display_number as string,
    });

    await adapter.unlinkMissionItem(mission.display_number as string, {
      item_type: 'task',
      item_id: task.display_number as string,
    });

    const response = (await adapter.getMission(
      mission.display_number as string,
    )) as Envelope<Dict>;
    expect((response.data.items as { tasks: Dict[] }).tasks).toEqual([]);
    expect(response.data.items_count).toBe(0);
  });
});
