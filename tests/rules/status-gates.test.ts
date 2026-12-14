import { describe, expect, it } from 'vitest';
import {
  planIntentUpdate,
  planMissionStatusChange,
  type IntentUpdateRequest,
} from '../../src/rules/status-gates.js';
import { outcomesChangeForUpdate } from '../../src/rules/authored-entries.js';
import type { IntentView, MissionView } from '../../src/rules/index.js';
import { inMemoryReader } from './in-memory-reader.js';

// What the golden rule cases (tests/contract/rules-replay-files.test.ts) do not pin: the order
// in which the gates fire when several apply, the unknown close choice, and the authored-entry
// order and silences. Every single gate's refusal and payload is a golden case.

const ACCEPTED = [
  '# Outcomes list',
  '1. A user can export a report [user]',
  '2. Admins see the audit trail [customer]',
  '',
  '## Source',
  'Outcomes accepted by Ada on 2026-11-01',
].join('\n');
const VERIFIED = ACCEPTED.replace('[user]', '[user] ✅').replace('[customer]', '[customer] ✅');

const LOG = [{ type: 'note', content: 'Settled the schema question for exports.' }];

const intent = (over: Partial<IntentView> = {}): IntentView => ({
  intent_number: 'IN-aaaaaa',
  status: 'design',
  outcome: ACCEPTED,
  tasks: [],
  issues: [],
  ...over,
});
const mission = (status = 'new'): MissionView => ({ mission_number: 'MS-aaaaaa', status, intents: [] });

const refusedCode = async (i: IntentView, req: IntentUpdateRequest, reader = inMemoryReader()) => {
  const result = await planIntentUpdate(reader, i, req);
  return result.refused?.code;
};

describe('INTENT_CLOSE_OPEN_ITEMS', () => {
  const open = intent({
    tasks: [
      { task_number: 'TS-bbbbbb', status: 'in_progress' },
      { task_number: 'TS-cccccc', status: 'done' },
    ],
    issues: [
      { issue_number: 'IS-dddddd', status: 'open' },
      { issue_number: 'IS-eeeeee', status: 'resolved', delivery_status: 'on_branch' },
      { issue_number: 'IS-ffffff', status: 'resolved', delivery_status: 'merged' },
    ],
    outcome: VERIFIED,
  });

  it('rejects an unknown choice as a validation error', async () => {
    expect(await refusedCode(open, { status: 'done', logs: LOG, close_with_open_items: 'bogus' })).toBe(
      'VALIDATION_ERROR',
    );
  });
});

describe('gate order (intent)', () => {
  const closing = intent({
    status: 'new',
    outcome: null,
    tasks: [{ task_number: 'TS-bbbbbb', status: 'todo' }],
  });

  it('log gate, then content floor, then open items, then outcomes', async () => {
    // new -> done with: no log, open item, no list. Peel one refusal at a time.
    expect(await refusedCode(closing, { status: 'done' })).toBe('INTENT_STATUS_LOG_REQUIRED');
    expect(await refusedCode(closing, { status: 'done', logs: [{ type: 'note', content: 'ok' }] })).toBe(
      'WORK_LOG_CONTENT_TOO_SHORT',
    );
    expect(await refusedCode(closing, { status: 'done', logs: LOG })).toBe('INTENT_CLOSE_OPEN_ITEMS');
    expect(await refusedCode(closing, { status: 'done', logs: LOG, close_with_open_items: 'force' })).toBe(
      'INTENT_OUTCOMES_REQUIRED',
    );
  });

  it('outcomes required is checked before unverified', async () => {
    const result = await planIntentUpdate(inMemoryReader(), intent({ status: 'new', outcome: null }), {
      status: 'done',
      logs: LOG,
    });
    expect(result.refused?.code).toBe('INTENT_OUTCOMES_REQUIRED');
  });
});

describe('authored entries on an intent transition', () => {
  it('writes caller logs, then the transition line, then the outcomes line', async () => {
    const edited = ACCEPTED.replace('export a report', 'export any report');
    const result = await planIntentUpdate(inMemoryReader(), intent(), {
      status: 'plan',
      logs: LOG,
      outcome: edited,
      actor: 'Agent',
    });
    if (result.refused) throw result.refused;
    expect(result.plan.entries.map((e) => e.type)).toEqual(['note', 'status_change', 'outcomes_change']);
    expect(result.plan.entries[1]).toMatchObject({
      content: 'Status changed from design to plan by Agent.',
      metadata: { from: 'design', to: 'plan' },
    });
    expect(result.plan.entries[2]).toMatchObject({
      content: 'Outcomes changed by Agent: line 1 edited.',
      metadata: { added: [], edited: [1], struck: [], removed: [] },
    });
  });

  // The goldens change one group at a time and never start from a legacy prose field.
  it('outcomes line: names added before edited, and stays silent on a legacy prose field', () => {
    const before = '1. One [user]\n2. Two [user]\n3. Three [user]';
    const after = '1. One edited [user]\n2. Two [user]\n3. Three [user]\n4. Four [user]';
    expect(outcomesChangeForUpdate(before, after, 'build', 'A')?.content).toBe(
      'Outcomes changed by A: line 4 added, line 1 edited.',
    );
    expect(outcomesChangeForUpdate('prose', after, 'build')).toBeNull();
  });
});

describe('mission status gates', () => {
  it('an unchanged status is not a transition: no gate, no entry', async () => {
    const result = await planMissionStatusChange(inMemoryReader(), mission('active'), { status: 'active' });
    if (result.refused) throw result.refused;
    expect(result.plan.entries).toEqual([]);
  });

  it('order: log gate, then archive rule, then content floor', async () => {
    const r = inMemoryReader();
    expect((await planMissionStatusChange(r, mission('active'), { status: 'archived' })).refused?.code).toBe(
      'MISSION_STATUS_LOG_REQUIRED',
    );
    expect(
      (await planMissionStatusChange(r, mission('active'), { status: 'archived', logs: [{ type: 'note', content: 'ok' }] }))
        .refused?.code,
    ).toBe('MISSION_ARCHIVE_REQUIRES_COMPLETED');
    expect(
      (await planMissionStatusChange(r, mission('completed'), { status: 'archived', logs: [{ type: 'note', content: 'ok' }] }))
        .refused?.code,
    ).toBe('WORK_LOG_CONTENT_TOO_SHORT');
  });
});
