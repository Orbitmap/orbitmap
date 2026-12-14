import { describe, expect, it } from 'vitest';
import { OutcomesList } from '../../src/rules/index.js';

// Ported from the app's tests/Unit/Support/OutcomesListTest — same grammar, same cases
// (grouped one test per guarantee).

const parse = (field: string): OutcomesList => OutcomesList.parse(field)!;

describe('parse — list-first detection', () => {
  it('parses a list with or without the "# Outcomes list" heading (blank lines tolerated)', () => {
    const list = '1. First outcome here. [user]\n2. Second outcome here. [customer]';
    expect(parse(list).lines()).toHaveLength(2);
    expect(parse(`# Outcomes list\n\n${list}`).lines()).toHaveLength(2);
    expect(parse(`# Outcomes list\n${list}`).lines()).toHaveLength(2);
  });

  it('returns null for anything that is not list-first', () => {
    for (const field of [
      '# Outcomes list\n\nSome unrelated prose.\n\n1. Too late.',
      'Just a plain paragraph with no list at all.',
      '# Summary\n\nA paragraph summarizing the whole field.',
      '',
      '   \n\t\n  ',
    ]) {
      expect(OutcomesList.parse(field)).toBeNull();
    }
    expect(OutcomesList.parse(null)).toBeNull();
  });

  it('stops the list block at a blank line or the next heading', () => {
    expect(parse('1. A. [user]\n2. B. [user]\n\n# Why\n\nBecause.').lines()).toHaveLength(2);
    expect(parse('1. A. [user]\n2. B. [user]\n\nTrailing prose.').lines()).toHaveLength(2);
  });
});

describe('line grammar', () => {
  it('reads plain, verified and struck lines with their type, mark and reason', () => {
    const list = parse(
      '1. A plain line. [user]\n' +
        '2. A verified line. [customer] ✅\n' +
        '3. ~~A dropped line. [internal]~~ ❌ dropped: superseded by a later decision',
    );
    expect(list.lines()).toEqual([
      { n: 1, text: 'A plain line.', type: 'user', mark: null, reason: null },
      { n: 2, text: 'A verified line.', type: 'customer', mark: 'verified', reason: null },
      {
        n: 3,
        text: 'A dropped line.',
        type: 'internal',
        mark: 'dropped',
        reason: 'superseded by a later decision',
      },
    ]);
  });
});

describe('problems', () => {
  const problems = (field: string) => parse(field).problems();

  it('measures line length without number, tag or marks: 160 is fine, 161 is too long', () => {
    expect(problems(`1. ${'a'.repeat(160)} [user]`)).toEqual([]);
    expect(problems(`1. ${'a'.repeat(161)} [user]`)).toEqual([{ code: 'line_too_long', line: 1 }]);
  });

  it('flags a missing or unrecognised type tag', () => {
    expect(problems('1. No tag at all.')).toEqual([{ code: 'missing_type', line: 1 }]);
    expect(problems('1. Bad tag. [admin]')).toEqual([{ code: 'missing_type', line: 1 }]);
  });

  it('flags non-sequential numbering once, including a list not starting at 1', () => {
    expect(problems('1. A. [user]\n3. C. [user]')).toEqual([{ code: 'bad_numbering' }]);
    expect(problems('2. A. [user]\n3. B. [user]')).toEqual([{ code: 'bad_numbering' }]);
    expect(problems('1. A. [user]\n2. B. [user]\n3. C. [user]')).toEqual([]);
  });
});

describe('acceptance record', () => {
  it('reads the date of "Outcomes accepted by <who> on <date>" under ## Source', () => {
    expect(
      OutcomesList.acceptance('1. An outcome. [user]\n\n## Source\n\nOutcomes accepted by Grace on 2026-09-09'),
    ).toBe('2026-09-09');
  });

  it('is null without the heading, without a matching line, past the next heading, or for blank fields', () => {
    expect(OutcomesList.acceptance('1. X. [user]\n\nNo source section.')).toBeNull();
    expect(
      OutcomesList.acceptance('1. X. [user]\n\n## Source\n\n2026-09-08 session; no formal acceptance line.'),
    ).toBeNull();
    expect(
      OutcomesList.acceptance(
        '1. X. [user]\n\n## Source\n\nNotes.\n\n## Other\n\nOutcomes accepted by Grace on 2026-09-09',
      ),
    ).toBeNull();
    expect(OutcomesList.acceptance(null)).toBeNull();
    expect(OutcomesList.acceptance('')).toBeNull();
  });
});

describe('nudges', () => {
  const numbered = (count: number): string =>
    Array.from({ length: count }, (_, i) => `${i + 1}. Outcome number ${i + 1} in the accepted list. [user]`).join('\n');

  it('flags more than 7 lines as over_cap', () => {
    expect(parse(numbered(7)).nudges()).toEqual([]);
    expect(parse(numbered(8)).nudges()).toContainEqual({ code: 'over_cap', n: 8 });
  });

  it.each([
    'The team hopes you will love this outcome soon.',
    'Related work already shipped in IN-abc123.',
    'Ships for everyone around 2026-09-09.',
    'The fix landed inside Service.php today.',
    'Uses `TldrParser` behind the scenes.',
    'The new OutcomesList class powers this.',
  ])('flags narration: %s', (text) => {
    expect(parse(`1. ${text} [user]`).nudges()).toContainEqual({ code: 'narration', line: 1 });
  });

  it('leaves a clean user-facing line alone', () => {
    expect(parse('1. A user can accept outcomes right in the terminal. [user]').nudges()).toEqual([]);
  });
});

describe('unverified / summary', () => {
  const field =
    '1. Plain line. [user]\n2. Verified line. [user] ✅\n' +
    '3. ~~Struck line. [user]~~ ❌ dropped: no longer needed\n4. Another plain line. [user]';

  it('lists only unmarked lines as unverified', () => {
    expect(parse(field).unverified()).toEqual([1, 4]);
  });

  it('summarises counts and acceptance date; an unparseable or null field is all zero', () => {
    expect(OutcomesList.summary(`${field}\n\n## Source\n\nOutcomes accepted by Grace on 2026-09-09`)).toEqual({
      count: 4,
      verified: 1,
      struck: 1,
      accepted_on: '2026-09-09',
    });
    const empty = { count: 0, verified: 0, struck: 0, accepted_on: null };
    expect(OutcomesList.summary('No list here at all.')).toEqual(empty);
    expect(OutcomesList.summary(null)).toEqual(empty);
  });
});

describe('diff', () => {
  const diff = (before: string, after: string) => parse(after).diff(parse(before));
  const none = { added: [], edited: [], struck: [], removed: [] };

  it('detects added, edited, struck and removed lines', () => {
    expect(diff('1. First. [user]', '1. First. [user]\n2. Second. [user]')).toEqual({ ...none, added: [2] });
    expect(diff('1. Original text. [user]', '1. Changed text. [user]')).toEqual({ ...none, edited: [1] });
    expect(
      diff('1. Still active. [user]', '1. ~~Still active. [user]~~ ❌ dropped: no longer needed'),
    ).toEqual({ ...none, struck: [1] });
    expect(diff('1. First. [user]\n2. Second. [user]', '1. First. [user]')).toEqual({ ...none, removed: [2] });
  });

  it('ignores marking a line verified and identical lists', () => {
    expect(diff('1. Some outcome text. [user]', '1. Some outcome text. [user] ✅')).toEqual(none);
    expect(diff('1. A. [user]\n2. B. [user]', '1. A. [user]\n2. B. [user]')).toEqual(none);
  });
});

describe('tldr', () => {
  it('joins the list lines verbatim and excludes the heading and trailing chapters', () => {
    const lines =
      '1. First. [user]\n2. Second, verified. [customer] ✅\n3. ~~Third. [internal]~~ ❌ dropped: no longer needed';
    expect(parse(lines).tldr()).toBe(lines);
    expect(parse(`# Outcomes list\n\n1. Only line. [user]\n\n# Why\n\nReason text.`).tldr()).toBe(
      '1. Only line. [user]',
    );
  });
});
