/**
 * Replay of the app's golden RULE CASES on a fresh files workspace, through the LocalAdapter
 * methods the CLI commands call. This is the proof that the CLI's rules equal the app's;
 * `pg/rules-replay-pg.test.ts` runs the same cases on Postgres through the shared driver.
 *
 * Guarantee: a files workspace answers every case with the app's refusal code and payload,
 * guidance text (files-mode wording, see CLOUD_ONLY_FRAGMENTS), authored work-log entries and
 * resulting item states.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CLOUD_ONLY_FRAGMENTS, toFilesMode } from '../../src/rules/index.js';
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
} from './rules-cases.js';
import { filesTarget } from './rules-replay-files-target.js';
import { replayOnStore, seedWorkspace, swapActor, type ReplayWorkspace } from './rules-replay-store.js';

/**
 * Cases whose answer differs in a files workspace ON PURPOSE. Each is still replayed; `apply`
 * turns the app's expectation into the files-mode one, so the difference is the only one allowed.
 */
const FILES_MODE_DIFFERENCES: Record<string, { reason: string; apply: (e: CaseExpect) => CaseExpect }> = {
  'work-log-content-is-transition-line--refused-restates-the-line': {
    reason: 'the refusal says the line "is written automatically": a files workspace has no server to name',
    apply: (e) => ({
      ...e,
      error: {
        ...e.error,
        message: String(e.error?.['message']).replace('which the server writes itself', 'which is written automatically'),
      },
    }),
  },
  'demo-mission--accepted-untouched-demo-in-its-own-area': {
    reason: 'files mode seeds no demo workspace, so demo_mission is never emitted; the demo area is a plain area and a workspace with no work gets first_intent (2 areas)',
    apply: (e) => ({ ...e, instructions: FIRST_INTENT_TWO_AREAS() }),
  },
  'demo-mission--accepted-silent-once-the-demo-is-started': {
    reason: 'no demo exists in files mode; an empty workspace gets first_intent where the app (demo in progress) is quiet',
    apply: (e) => ({ ...e, instructions: FIRST_INTENT_TWO_AREAS() }),
  },
};

function FIRST_INTENT_TWO_AREAS(): { rule: string; text: string } {
  const c = loadRuleCase('first-intent--accepted-real-area-beats-an-untouched-demo');
  return c.expect.instructions!;
}

function expectedFor(name: string, expectation: CaseExpect, actorName: string): CaseExpect {
  let out = canonicalExpect(expectation);
  if (out.instructions) out.instructions = { ...out.instructions, text: toFilesMode(out.instructions.text) };
  out = swapActor(out, actorName);
  const difference = FILES_MODE_DIFFERENCES[name];
  return difference ? difference.apply(out) : out;
}

const names = ruleCaseNames();
const single = names.filter((n) => !isMatrix(loadRuleCase(n)));
const matrices = names.filter((n) => isMatrix(loadRuleCase(n)));

describe('golden rule cases — end-to-end replay on a files workspace', () => {
  let ws: ReplayWorkspace;
  beforeEach(async () => {
    ws = await filesTarget.open();
  });
  afterEach(async () => {
    await ws.close();
  });

  async function replay(state: RuleCase['state'], request: RuleCase['request']): Promise<Observed> {
    const seed = seedFromState(state);
    const seeded = await seedWorkspace(ws, seed, new Date(), CASE_NOW);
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
        ws = await filesTarget.open();
        const cell = matrixCell(c, from, to);
        const result = await replay(cell.state, cell.request);
        (observed[from] ??= {})[to] = result.status < 400 ? 'accepted' : String(result.error!['code']);
      }
    }
    expect(observed).toEqual(c.expect.matrix);
  });

  // Negative control: a changed case (altered in memory, vendored files untouched) must not replay green.
  it('a changed refusal code, guidance text or authored entry fails the comparison', async () => {
    const refused = loadRuleCase('intent-status-log-required--refused-no-entries');
    const observed = await replay(refused.state, refused.request);
    expect(observed).toEqual(expectedFor('x', refused.expect, ws.identity.actor.name)); // control: unaltered is green
    const code = structuredClone(refused.expect);
    code.error!['code'] = 'CHANGED';
    expect(observed).not.toEqual(expectedFor('x', code, ws.identity.actor.name));

    await ws.close();
    ws = await filesTarget.open();
    const closing = loadRuleCase('task-close-check--accepted-close-to-done');
    const closed = await replay(closing.state, closing.request);
    const text = structuredClone(closing.expect);
    text.instructions!.text += ' ';
    expect(closed).not.toEqual(expectedFor('x', text, ws.identity.actor.name));
    const entry = structuredClone(closing.expect);
    entry.authored_logs!['task']![0]!.content += '!';
    expect(closed).not.toEqual(expectedFor('x', entry, ws.identity.actor.name));
  });

  it('every declared difference names a real case', () => {
    for (const name of Object.keys(FILES_MODE_DIFFERENCES)) expect(names).toContain(name);
  });

  it('the cloud-only fragment list is the only wording the replay allows to differ', () => {
    // A fragment that no vendored case exercises would be an untested replacement.
    const texts = names
      .map((n) => loadRuleCase(n).expect.instructions?.text ?? '')
      .join('\n');
    for (const fragment of CLOUD_ONLY_FRAGMENTS) expect(texts).toContain(fragment.cloud);
  });
});
