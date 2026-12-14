/**
 * End-to-end replay of the app's golden RULE CASES on a Postgres workspace (ADR 0005 §9), through
 * the LocalAdapter methods the CLI commands call, over a PgStore. Same cases, same driver
 * (`tests/contract/rules-replay-store.ts`) and same comparison as the files replay
 * (`tests/contract/rules-replay-files.test.ts`); only the target differs.
 *
 * Guarantee: a Postgres workspace answers every case with the app's refusal code and payload,
 * guidance text, authored work-log entries and resulting item states — except for the
 * POSTGRES_MODE_DIFFERENCES below, each one a documented mode difference.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { toFilesMode } from '../../src/rules/index.js';
import {
  CASE_NOW,
  canonicalExpect,
  isMatrix,
  loadRuleCase,
  matrixCell,
  operationFromRequest,
  ruleCaseNames,
  seedFromState,
  type CaseExpect,
  type Observed,
  type RuleCase,
} from '../contract/rules-cases.js';
import { replayOnStore, seedWorkspace, swapActor, type ReplayWorkspace } from '../contract/rules-replay-store.js';
import { createPgReplayTarget, type PgReplayTarget } from './rules-replay-pg-target.js';
import { pgAvailable } from './support.js';

/**
 * Cases whose answer differs in a Postgres workspace ON PURPOSE. Each is still replayed; `apply`
 * turns the app's expectation into the Postgres one, so the difference is the only one allowed.
 */
const POSTGRES_MODE_DIFFERENCES: Record<string, { reason: string; apply: (e: CaseExpect) => CaseExpect }> = {
  'work-log-content-is-transition-line--refused-restates-the-line': {
    reason: 'the refusal says the line "is written automatically": there is no server to name (as in files mode)',
    apply: (e) => ({
      ...e,
      error: {
        ...e.error,
        message: String(e.error?.['message']).replace('which the server writes itself', 'which is written automatically'),
      },
    }),
  },
  'demo-mission--accepted-untouched-demo-in-its-own-area': {
    reason: 'a Postgres workspace seeds no demo workspace (as in files mode): the demo area is a plain area and a workspace with no work gets first_intent (2 areas)',
    apply: (e) => ({ ...e, instructions: firstIntentTwoAreas() }),
  },
  'demo-mission--accepted-silent-once-the-demo-is-started': {
    reason: 'no demo exists in a Postgres workspace; an empty workspace gets first_intent where the app (demo in progress) is quiet',
    apply: (e) => ({ ...e, instructions: firstIntentTwoAreas() }),
  },
};

function firstIntentTwoAreas(): { rule: string; text: string } {
  return loadRuleCase('first-intent--accepted-real-area-beats-an-untouched-demo').expect.instructions!;
}

function expectedFor(name: string, expectation: CaseExpect, actorName: string): CaseExpect {
  let out = canonicalExpect(expectation);
  // The guidance wording is the files-mode one: a workspace with no server (ADR 0005 decision 7).
  if (out.instructions) out.instructions = { ...out.instructions, text: toFilesMode(out.instructions.text) };
  out = swapActor(out, actorName);
  const difference = POSTGRES_MODE_DIFFERENCES[name];
  return difference ? difference.apply(out) : out;
}

const names = ruleCaseNames();
const single = names.filter((n) => !isMatrix(loadRuleCase(n)));
const matrices = names.filter((n) => isMatrix(loadRuleCase(n)));

describe.skipIf(!pgAvailable)('golden rule cases — end-to-end replay on a Postgres workspace', () => {
  let pgTarget: PgReplayTarget;
  let ws: ReplayWorkspace;

  beforeAll(async () => {
    pgTarget = await createPgReplayTarget(process.env['ORBITMAP_TEST_DATABASE_URL']!);
  }, 60_000);
  afterAll(async () => {
    await pgTarget?.dispose();
  }, 60_000);
  beforeEach(async () => {
    ws = await pgTarget.target.open();
  });
  afterEach(async () => {
    await ws.close();
  });

  async function replay(state: RuleCase['state'], request: RuleCase['request']): Promise<Observed> {
    const seed = seedFromState(state);
    // The close-check windows compare against the DATABASE clock: seed relative to it.
    const seeded = await seedWorkspace(ws, seed, await ws.now!(), CASE_NOW);
    return replayOnStore(ws, seed, seeded, operationFromRequest(request, seed));
  }

  it.each(single)('%s', async (name) => {
    const c = loadRuleCase(name);
    expect(await replay(c.state, c.request)).toEqual(expectedFor(name, c.expect, ws.identity.actor.name));
  });

  it.each(matrices)('%s', async (name) => {
    const c = loadRuleCase(name);
    const observed: Record<string, Record<string, string>> = {};
    for (const from of Object.keys(c.expect.matrix!)) {
      for (const to of Object.keys(c.expect.matrix![from]!)) {
        // A fresh workspace per cell, like the app's freshly seeded issue per cell.
        await ws.close();
        ws = await pgTarget.target.open();
        const cell = matrixCell(c, from, to);
        const result = await replay(cell.state, cell.request);
        (observed[from] ??= {})[to] = result.status < 400 ? 'accepted' : String(result.error!['code']);
      }
    }
    expect(observed).toEqual(c.expect.matrix);
  }, 120_000); // one database per matrix cell

  // Negative control: a changed case (altered in memory, vendored files untouched) must not replay green.
  it('a changed refusal code or authored entry fails the comparison', async () => {
    const refused = loadRuleCase('intent-status-log-required--refused-no-entries');
    const observed = await replay(refused.state, refused.request);
    expect(observed).toEqual(expectedFor('x', refused.expect, ws.identity.actor.name)); // control: unaltered is green
    const code = structuredClone(refused.expect);
    code.error!['code'] = 'CHANGED';
    expect(observed).not.toEqual(expectedFor('x', code, ws.identity.actor.name));

    await ws.close();
    ws = await pgTarget.target.open();
    const closing = loadRuleCase('task-close-check--accepted-close-to-done');
    const closed = await replay(closing.state, closing.request);
    const entry = structuredClone(closing.expect);
    entry.authored_logs!['task']![0]!.content += '!';
    expect(closed).not.toEqual(expectedFor('x', entry, ws.identity.actor.name));
  });

  it('every declared difference names a real case', () => {
    for (const name of Object.keys(POSTGRES_MODE_DIFFERENCES)) expect(names).toContain(name);
  });
});
