import { describe, it, expect } from 'vitest';
import { OrbitMapAPIError } from '../src/errors.js';
import {
  applyIntentLink,
  applyMissionLink,
  assertDeliveryStatus,
  assertEnum,
  assertIntentExclusiveMission,
  assertIntentReference,
  assertIssueSeverity,
  assertMissionReference,
  assertNoDependencyCycle,
  assertParentCompletable,
  assertReferencesResolve,
  assertTaskStatus,
  assertUniqueAreaSlug,
  assertUniqueDocumentSlug,
  assertVibeType,
  buildDependencyGraph,
  selectNextTask,
  TASK_STATUSES,
  type TaskLike,
} from '../src/adapters/local/rules.js';

/** Assert the thrown value is a VALIDATION_ERROR naming the given rule. */
function expectViolation(fn: () => unknown, rule: string): OrbitMapAPIError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected a rule violation to be thrown').toBeInstanceOf(OrbitMapAPIError);
  const error = caught as OrbitMapAPIError;
  expect(error.code).toBe('VALIDATION_ERROR');
  expect(error.message).toContain(rule);
  return error;
}

function task(overrides: Partial<TaskLike> & { task_number: string }): TaskLike {
  return {
    status: 'todo',
    parent_task: null,
    intent: null,
    mission: null,
    assigned_agent: null,
    assigned_user: null,
    sort_order: 0,
    created_at: '2026-07-27T18:00:00Z',
    depends_on: [],
    ...overrides,
  };
}

// ── Rule 1 ──────────────────────────────────────────────────────────────────

describe('rule 1 — enum validation', () => {
  it('accepts every documented task status, cancelled included', () => {
    expect(TASK_STATUSES).toContain('cancelled');
    for (const status of TASK_STATUSES) {
      expect(assertTaskStatus(status)).toBe(status);
    }
  });

  it('rejects an unknown task status and lists the allowed values', () => {
    const error = expectViolation(() => assertTaskStatus('finished'), 'Enum validation');
    expect(error.message).toContain('in_review');
    expect(error.status).toBe(422);
  });

  it('accepts other entity enums (severity, vibe type)', () => {
    expect(assertIssueSeverity('critical')).toBe('critical');
    expect(assertVibeType('discovery')).toBe('discovery');
  });

  it('rejects unknown values on those enums too', () => {
    expectViolation(() => assertIssueSeverity('blocker'), 'Enum validation');
    expectViolation(() => assertVibeType('rant'), 'Enum validation');
  });

  it('treats nullable enums as optional but still validates non-empty values', () => {
    expect(assertDeliveryStatus(null)).toBeNull();
    expect(assertDeliveryStatus(undefined)).toBeNull();
    expect(assertDeliveryStatus('merged')).toBe('merged');
    expectViolation(() => assertDeliveryStatus('shipped'), 'Enum validation');
  });

  it('rejects a missing value for a required enum', () => {
    expectViolation(() => assertEnum('priority', null, ['high', 'low']), 'Enum validation');
  });
});

// ── Rule 2 ──────────────────────────────────────────────────────────────────

describe('rule 2 — parent task cannot be done with open subtasks', () => {
  const parent = 'TS-000001';
  const subtasks = [
    task({ task_number: 'TS-000002', parent_task: parent, status: 'done' }),
    task({ task_number: 'TS-000003', parent_task: parent, status: 'in_progress' }),
  ];

  it('allows done when every subtask is done', () => {
    const finished = subtasks.map((sub) => ({ ...sub, status: 'done' }));
    expect(() => assertParentCompletable(parent, 'done', finished)).not.toThrow();
  });

  it('allows non-done transitions regardless of subtasks', () => {
    expect(() => assertParentCompletable(parent, 'in_review', subtasks)).not.toThrow();
  });

  it('rejects done while a subtask is unfinished and names the subtask', () => {
    const error = expectViolation(
      () => assertParentCompletable(parent, 'done', subtasks),
      'Parent task completion',
    );
    expect(error.message).toContain('TS-000003');
    expect(error.message).not.toContain('TS-000002');
  });

  it('is bypassed by force', () => {
    expect(() => assertParentCompletable(parent, 'done', subtasks, true)).not.toThrow();
  });

  it('treats a cancelled subtask as finished', () => {
    const mixed = subtasks.map((sub) => ({ ...sub, status: sub.status === 'done' ? 'done' : 'cancelled' }));
    expect(() => assertParentCompletable(parent, 'done', mixed)).not.toThrow();
  });

  it('still rejects when a subtask is open next to a cancelled one', () => {
    const mixed = [
      task({ task_number: 'TS-000002', parent_task: parent, status: 'cancelled' }),
      task({ task_number: 'TS-000003', parent_task: parent, status: 'blocked' }),
    ];
    const error = expectViolation(
      () => assertParentCompletable(parent, 'done', mixed),
      'Parent task completion',
    );
    expect(error.message).toContain('TS-000003');
    expect(error.message).not.toContain('TS-000002');
  });
});

// ── Rule 3 ──────────────────────────────────────────────────────────────────

describe('rule 3 — reference containment', () => {
  const index = { intents: ['IN-000001'], missions: ['MS-000001'] };

  it('accepts references that resolve, and null references', () => {
    expect(() =>
      assertReferencesResolve({ intent: 'IN-000001', mission: null }, index),
    ).not.toThrow();
    expect(() => assertReferencesResolve({ intent: null, mission: null }, index)).not.toThrow();
    expect(() => assertMissionReference('MS-000001', index.missions)).not.toThrow();
  });

  it('rejects a dangling intent reference', () => {
    const error = expectViolation(
      () => assertIntentReference('IN-999999', index.intents),
      'Reference containment',
    );
    expect(error.message).toContain('IN-999999');
  });

  it('rejects a dangling mission reference', () => {
    expectViolation(
      () => assertReferencesResolve({ mission: 'MS-999999' }, index),
      'Reference containment',
    );
  });

  it('rejects a reference with the wrong prefix', () => {
    expectViolation(
      () => assertIntentReference('MS-000001', index.intents),
      'Reference containment',
    );
  });
});

// ── Rule 4 ──────────────────────────────────────────────────────────────────

describe('rule 4 — intent-exclusive mission', () => {
  it('allows a direct mission when there is no intent', () => {
    expect(() =>
      assertIntentExclusiveMission({ intent: null, mission: 'MS-000001' }),
    ).not.toThrow();
    expect(() =>
      assertIntentExclusiveMission({ intent: 'IN-000001', mission: null }),
    ).not.toThrow();
  });

  it('clears a direct mission when the item is linked to an intent', () => {
    const item = task({ task_number: 'TS-000001', mission: 'MS-000001' });
    const linked = applyIntentLink(item, 'IN-000001');
    expect(linked.intent).toBe('IN-000001');
    expect(linked.mission).toBeNull();
    // input untouched (pure function)
    expect(item.mission).toBe('MS-000001');
    expect(item.intent).toBeNull();
  });

  it('unlinking an intent leaves the mission alone', () => {
    const linked = applyIntentLink({ intent: 'IN-000001', mission: null }, null);
    expect(linked.intent).toBeNull();
  });

  it('rejects linking a mission directly to an item that has an intent', () => {
    expectViolation(
      () => applyMissionLink({ intent: 'IN-000001', mission: null }, 'MS-000001'),
      'Intent-exclusive mission',
    );
    expect(applyMissionLink({ intent: null, mission: null }, 'MS-000001').mission).toBe(
      'MS-000001',
    );
  });
});

// ── Rule 6 ──────────────────────────────────────────────────────────────────

describe('rule 6 — unique slugs', () => {
  it('accepts a fresh area slug and a fresh document slug', () => {
    expect(() => assertUniqueAreaSlug('my-app', ['other-app'])).not.toThrow();
    expect(() => assertUniqueDocumentSlug('architecture', ['user-guide'])).not.toThrow();
  });

  it('rejects a duplicate area slug', () => {
    expectViolation(() => assertUniqueAreaSlug('my-app', ['my-app']), 'Unique area slug');
  });

  it('rejects a duplicate document slug', () => {
    expectViolation(
      () => assertUniqueDocumentSlug('architecture', ['architecture', 'user-guide']),
      'Unique document slug',
    );
  });
});

// ── Rule 7 ──────────────────────────────────────────────────────────────────

describe('rule 7 — depends_on cycles', () => {
  it('accepts a dependency that does not close a cycle', () => {
    const graph = buildDependencyGraph([
      task({ task_number: 'TS-000001' }),
      task({ task_number: 'TS-000002' }),
    ]);
    expect(() => assertNoDependencyCycle('TS-000001', 'TS-000002', graph)).not.toThrow();
  });

  it('rejects a direct 2-node cycle', () => {
    const graph = buildDependencyGraph([
      task({ task_number: 'TS-000001' }),
      task({ task_number: 'TS-000002', depends_on: ['TS-000001'] }),
    ]);
    const error = expectViolation(
      () => assertNoDependencyCycle('TS-000001', 'TS-000002', graph),
      'Dependency cycle',
    );
    expect(error.message).toContain('TS-000002');
  });

  it('rejects an indirect 3-node cycle', () => {
    // B depends on A, C depends on B; adding "A depends on C" closes A→C→B→A.
    const graph = buildDependencyGraph([
      task({ task_number: 'TS-A' }),
      task({ task_number: 'TS-B', depends_on: ['TS-A'] }),
      task({ task_number: 'TS-C', depends_on: ['TS-B'] }),
    ]);
    // the same edge in the safe direction is fine
    expect(() => assertNoDependencyCycle('TS-C', 'TS-A', graph)).not.toThrow();
    expectViolation(() => assertNoDependencyCycle('TS-A', 'TS-C', graph), 'Dependency cycle');
  });

  it('rejects self-dependency', () => {
    const graph = buildDependencyGraph([task({ task_number: 'TS-000001' })]);
    expectViolation(() => assertNoDependencyCycle('TS-000001', 'TS-000001', graph), 'Dependency cycle');
  });

  it('terminates on an already-cyclic graph instead of looping forever', () => {
    const graph = new Map<string, string[]>([
      ['TS-A', ['TS-B']],
      ['TS-B', ['TS-A']],
    ]);
    expectViolation(() => assertNoDependencyCycle('TS-A', 'TS-B', graph), 'Dependency cycle');
  });
});

// ── Rule 8 ──────────────────────────────────────────────────────────────────

describe('rule 8 — start-next selection', () => {
  it('picks the first todo task ordered by sort_order', () => {
    const picked = selectNextTask([
      task({ task_number: 'TS-000002', sort_order: 5, created_at: '2026-01-01T00:00:00Z' }),
      task({ task_number: 'TS-000001', sort_order: 1, created_at: '2026-06-01T00:00:00Z' }),
    ]);
    expect(picked?.task_number).toBe('TS-000001');
  });

  it('falls back to created_at when sort_order ties', () => {
    const picked = selectNextTask([
      task({ task_number: 'TS-000002', sort_order: 3, created_at: '2026-06-01T00:00:00Z' }),
      task({ task_number: 'TS-000003', sort_order: 3, created_at: '2026-02-01T00:00:00Z' }),
      task({ task_number: 'TS-000004', sort_order: 4, created_at: '2026-01-01T00:00:00Z' }),
    ]);
    expect(picked?.task_number).toBe('TS-000003');
  });

  it('skips tasks assigned to another agent, keeps unassigned and own tasks', () => {
    const picked = selectNextTask(
      [
        task({ task_number: 'TS-000001', sort_order: 1, assigned_agent: 'other-agent' }),
        task({ task_number: 'TS-000002', sort_order: 2, assigned_agent: 'local-agent' }),
        task({ task_number: 'TS-000003', sort_order: 3, assigned_agent: null }),
      ],
      { agent: 'local-agent' },
    );
    expect(picked?.task_number).toBe('TS-000002');
  });

  it('skips a task assigned to the implicit user in favour of the next eligible one', () => {
    const picked = selectNextTask(
      [
        task({
          task_number: 'TS-000001',
          sort_order: 1,
          assigned_agent: null,
          assigned_user: 'me',
        }),
        task({ task_number: 'TS-000002', sort_order: 2, assigned_agent: null }),
      ],
      { agent: 'local-agent' },
    );
    expect(picked?.task_number).toBe('TS-000002');
  });

  it('still picks a task assigned to the local agent when a user is named too', () => {
    const picked = selectNextTask(
      [
        task({
          task_number: 'TS-000001',
          sort_order: 1,
          assigned_agent: 'local-agent',
          assigned_user: 'me',
        }),
        task({ task_number: 'TS-000002', sort_order: 2, assigned_agent: null }),
      ],
      { agent: 'local-agent' },
    );
    expect(picked?.task_number).toBe('TS-000001');
  });

  it('returns null when the only todo task belongs to the user', () => {
    expect(
      selectNextTask(
        [task({ task_number: 'TS-000001', assigned_agent: null, assigned_user: 'me' })],
        { agent: 'local-agent' },
      ),
    ).toBeNull();
  });

  it('only considers todo tasks', () => {
    const picked = selectNextTask([
      task({ task_number: 'TS-000001', sort_order: 1, status: 'in_progress' }),
      task({ task_number: 'TS-000002', sort_order: 2, status: 'backlog' }),
      task({ task_number: 'TS-000003', sort_order: 3, status: 'todo' }),
    ]);
    expect(picked?.task_number).toBe('TS-000003');
  });

  it('returns null when nothing is startable', () => {
    expect(selectNextTask([])).toBeNull();
    expect(
      selectNextTask([task({ task_number: 'TS-000001', assigned_agent: 'other-agent' })], {
        agent: 'local-agent',
      }),
    ).toBeNull();
  });

  it('does not mutate the input array', () => {
    const tasks = [
      task({ task_number: 'TS-000002', sort_order: 9 }),
      task({ task_number: 'TS-000001', sort_order: 1 }),
    ];
    selectNextTask(tasks);
    expect(tasks[0]?.task_number).toBe('TS-000002');
  });
});
