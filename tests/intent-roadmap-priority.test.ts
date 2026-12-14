/**
 * `orbitmap intent update --roadmap-priority`: the intent's roadmap lane, a closed
 * vocabulary, in both adapters. The value reaches the body exactly as typed (the two-word
 * lane is pinned in `reference-passthrough.test.ts`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { data, useTwoAdapterHarness } from './support/two-adapter-harness.js';
import { intentUpdateCommand } from '../src/commands/intent.js';
import { INTENT_ROADMAP_PRIORITIES } from '../src/enums.js';

const CODE = 'fff777';

const h = useTwoAdapterHarness();

describe('intent update --roadmap-priority (cloud)', () => {
  it('sends roadmap_priority in the PATCH body, verbatim', async () => {
    h.respondWith('intent-update');

    await intentUpdateCommand(`IN-${CODE}`, { json: false, roadmapPriority: 'roadmap' });

    h.assertClean();
    const request = h.sent();
    expect(request.method).toBe('PATCH');
    expect(request.path).toBe(`/intents/IN-${CODE}`);
    expect(request.body).toEqual({ roadmap_priority: 'roadmap' });
  });

  it('leaves roadmap_priority out entirely when the flag is absent', async () => {
    h.respondWith('intent-update');

    await intentUpdateCommand(`IN-${CODE}`, { json: true, status: 'design' });

    expect(h.sent().body).not.toHaveProperty('roadmap_priority');
  });

  it('reports the lane the server answered with', async () => {
    h.respondWith('intent-update');

    await intentUpdateCommand(`IN-${CODE}`, { json: false, roadmapPriority: 'candidate' });

    // The golden answers `roadmap`; the printed line must follow the server, not the flag.
    expect(h.out.join('\n')).toContain('Roadmap priority: roadmap');
  });

  it('refuses a lane outside the five', async () => {
    h.respondWith('intent-update');

    await intentUpdateCommand(`IN-${CODE}`, { json: false, roadmapPriority: 'someday' });

    h.assertRefused('Invalid roadmap priority "someday"');
    for (const lane of INTENT_ROADMAP_PRIORITIES) {
      expect(h.err.join('\n'), `the refusal must name the ${lane} lane`).toContain(lane);
    }
  });

  it('names --roadmap-priority among the fields an update can carry', async () => {
    h.respondWith('intent-update');

    await intentUpdateCommand(`IN-${CODE}`, { json: false });

    h.assertRefused('--roadmap-priority');
  });
});

describe('intent update --roadmap-priority (local)', () => {
  beforeEach(h.startLocal);
  afterEach(h.stopLocal);

  it('writes the lane into the intent record', async () => {
    const created = data<{ display_number: string; roadmap_priority?: string }>(
      await h.workspace.adapter.createIntent({ name: 'Ordering the roadmap' }),
    );
    expect(created.roadmap_priority).toBe('parking lot');

    await intentUpdateCommand(created.display_number, {
      json: true,
      roadmapPriority: 'mission',
    });

    expect(process.exitCode ?? 0).toBe(0);
    expect(h.printedEnvelope<{ data: Record<string, unknown> }>().data).toMatchObject({
      display_number: created.display_number,
      roadmap_priority: 'mission',
    });

    const stored = data<Record<string, unknown>>(
      await h.workspace.adapter.getIntent(created.display_number),
    );
    expect(stored['roadmap_priority']).toBe('mission');
  });

  it('refuses a lane outside the five, leaving the record as it was', async () => {
    const created = data<{ display_number: string }>(
      await h.workspace.adapter.createIntent({ name: 'Ordering the roadmap' }),
    );

    await intentUpdateCommand(created.display_number, { json: false, roadmapPriority: 'someday' });

    expect(process.exitCode).toBe(1);
    const stored = data<Record<string, unknown>>(
      await h.workspace.adapter.getIntent(created.display_number),
    );
    expect(stored['roadmap_priority']).toBe('parking lot');
  });
});

