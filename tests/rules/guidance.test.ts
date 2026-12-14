import { describe, expect, it } from 'vitest';
import {
  CLOUD_ONLY_FRAGMENTS,
  firstIntent,
  intentCloseBlocked,
  intentOutcomesRequired,
  intentOutcomesUnverified,
  phaseValidation,
  phaseValidationFor,
  subtasksRetired,
  summaryMissing,
  taskCloseCheck,
  workLogLooksReconstructed,
} from '../../src/rules/guidance.js';
import type { IntentView, LogEntryRecord } from '../../src/rules/reader.js';
import { entry, inMemoryReader } from './in-memory-reader.js';

// The guidance texts are pinned byte for byte by the golden rule cases
// (tests/contract/rules-replay-files.test.ts). What stays here is what no case reaches: the
// Summary detector, the reconstructed-log heuristic at its edges, problem codes no case
// produces, slot splicing, and the cloud-only fragment list the replay itself relies on.

const intent = (over: Partial<IntentView> = {}): IntentView => ({
  intent_number: 'IN-abc123',
  status: 'build',
  mission: 'MS-xyz789',
  outcome: null,
  design: '# Summary\n\nDone.',
  plan: '# Summary\n\nDone.',
  tasks: [],
  issues: [],
  ...over,
});

/** Every non-blank body line indented two spaces, header at column 0. */
function expectShape(text: string, rule: string): void {
  const [header, ...body] = text.split('\n');
  expect(header).toBe(`Instructions (${rule}):`);
  for (const line of body) if (line !== '') expect(line.startsWith('  ')).toBe(true);
  expect(text).not.toMatch(/\{[A-Za-z_]+\}/);
}

describe('summaryMissing (the TldrParser flag)', () => {
  it('is false for an outcomes list, a non-empty "# Summary" section or a --- rule; true otherwise', () => {
    expect(summaryMissing('1. A promise made here. [user]')).toBe(false);
    expect(summaryMissing('\n# summary\n\nBody text.\n\n## Next')).toBe(false);
    expect(summaryMissing('Opening paragraph.\n---\nrest')).toBe(false);
    expect(summaryMissing('# Summary\n\n## Next heading')).toBe(true);
    expect(summaryMissing('Just a paragraph.')).toBe(true);
    expect(summaryMissing('  ')).toBe(true);
    expect(summaryMissing(null)).toBe(true);
  });
});

describe('phaseValidationFor (reader-backed)', () => {
  it('returns null for an unknown intent', async () => {
    expect(await phaseValidationFor(inMemoryReader(), 'IN-zzzzzz', 'new', 'design')).toBeNull();
  });
});

describe('close-out evidence from the work log', () => {
  const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 1, 10, 0, seconds)).toISOString();
  const rec = (type: string, seconds: number, metadata?: LogEntryRecord['metadata']): LogEntryRecord => ({
    ...entry('x', type),
    created_at: at(seconds),
    ...(metadata ? { metadata } : {}),
  });
  const started = (seconds: number) => rec('status_change', seconds, { from: 'todo', to: 'in_progress' });

  const closeAt = new Date(at(3600));

  it('workLogLooksReconstructed: server-authored entries do not count as work', () => {
    expect(workLogLooksReconstructed([started(0), rec('outcomes_change', 600)], closeAt)).toBe(true);
  });

  it('workLogLooksReconstructed: short stints (< 15 min) and anchor-less logs are never flagged', () => {
    expect(workLogLooksReconstructed([started(0)], new Date(at(14 * 60 + 59)))).toBe(false);
    expect(workLogLooksReconstructed([started(0)], new Date(at(15 * 60)))).toBe(true);
    expect(workLogLooksReconstructed([rec('note', 3590)], closeAt)).toBe(false);
  });

});

describe('refusals', () => {
  it('intentOutcomesRequired: one fixed line per problem no golden case produces; unknown codes skipped', () => {
    const result = intentOutcomesRequired({ intent_number: 'IN-abc123' }, 'design', [
      { code: 'line_too_long', line: 3 },
      { code: 'bad_numbering' },
      { code: 'bogus', line: 9 },
    ]);
    expect(result.text).toContain(
      '  outcomes list:\n' +
        '  - line 3 is over 160 characters\n' +
        '  - lines are not numbered 1..N\n\n' +
        '  Propose the outcomes in the terminal',
    );
    expect(result.text).not.toContain('bogus');
    expectShape(result.text, 'intent outcomes required');
  });

  it('item values are spliced last and never expand into extra slots', () => {
    const result = intentCloseBlocked({ intent_number: 'IN-abc123' }, 'done', [
      { number: '{ENTITY}', status: '{to}' },
    ]);
    expect(result.text).toContain('  - {ENTITY} ({to})');
  });
});

describe('CLOUD_ONLY_FRAGMENTS', () => {
  const rendered = (): string[] => [
    phaseValidation(intent(), 'build', 'in_review', [{ number: 'TS-1', status: 'in_progress' }], [{ code: 'no_list' }]).text,
    taskCloseCheck({ task_number: 'TS-1', delivery_status: null }, 'done', false, true)!.text,
    intentCloseBlocked({ intent_number: 'IN-1' }, 'done', [{ number: 'TS-1', status: 'todo' }]).text,
    intentOutcomesRequired({ intent_number: 'IN-1' }, 'design', [{ code: 'no_list' }]).text,
    intentOutcomesUnverified({ intent_number: 'IN-1' }, 'done', [1]).text,
    firstIntent(1).text,
    subtasksRetired({ task_number: 'TS-1' }, ['TS-2']).text,
  ];

  it('is the single list: every entry names its rule and has a distinct files-mode replacement', () => {
    expect(CLOUD_ONLY_FRAGMENTS.length).toBeGreaterThan(0);
    for (const f of CLOUD_ONLY_FRAGMENTS) {
      expect(f.rule).toBeTruthy();
      expect(f.cloud).not.toBe(f.files);
      expect(f.reason).toBeTruthy();
    }
  });

  it('no emitted text carries a cloud-only fragment, a web link, or an orbit/sharing reference', () => {
    for (const text of rendered()) {
      for (const f of CLOUD_ONLY_FRAGMENTS) expect(text).not.toContain(f.cloud);
      expect(text).not.toMatch(/https?:\/\/|\borbits?\b|\bshar(e|ed|ing)\b/i);
    }
  });
});
