import { describe, expect, it } from 'vitest';
import {
  assertWorkLogContent,
  rejectWorkLogContent,
  WORK_LOG_CONTENT_DUPLICATE,
  WORK_LOG_CONTENT_IS_TRANSITION_LINE,
  WORK_LOG_CONTENT_TOO_SHORT,
  type LogTarget,
} from '../../src/rules/index.js';
import { entry, inMemoryReader } from './in-memory-reader.js';

// The work-log content guard beyond what the golden rule cases pin (length floor, duplicate,
// near-duplicate, transition line, batch position: tests/contract/rules-replay-files.test.ts).

const TERSE_BUT_REAL = 'Rejected poly FK: no cascade';
const code = (content: string, recent: string[] = []): string | undefined =>
  rejectWorkLogContent([{ content }], recent)?.code;

describe('rule a — minimum length', () => {
  it('measures the length after trimming, so padding cannot carry a degenerate entry', () => {
    expect(code('              done              ')).toBe(WORK_LOG_CONTENT_TOO_SHORT);
  });
});

describe('rule b — not the transition line', () => {
  it('rejects the transition line regardless of case', () => {
    expect(code('Status changed from design to plan')).toBe(WORK_LOG_CONTENT_IS_TRANSITION_LINE);
    expect(code('STATUS CHANGED FROM new TO design')).toBe(WORK_LOG_CONTENT_IS_TRANSITION_LINE);
  });
});

describe('rule c — not a recent duplicate', () => {
  it('rejects a batch that repeats itself', () => {
    const rejection = rejectWorkLogContent(
      [{ content: 'Dropped the observer: two writers.' }, { content: 'Dropped the observer: two writers.' }],
      [],
    );
    expect(rejection?.code).toBe(WORK_LOG_CONTENT_DUPLICATE);
  });

  it('accepts the same content on a different target', async () => {
    const reader = inMemoryReader({ logs: { 'intent:IN-aaaaaa': [entry(TERSE_BUT_REAL)] } });
    const other: LogTarget = { kind: 'intent', ref: 'IN-bbbbbb' };
    await expect(assertWorkLogContent(reader, other, [{ content: TERSE_BUT_REAL }])).resolves.toBeUndefined();
  });
});
