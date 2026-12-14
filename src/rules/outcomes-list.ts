/**
 * Parses the accepted-outcomes list that opens an intent's outcome field — the same grammar
 * the server parses.
 *
 * Grammar: an optional leading "# Outcomes list" H1 (nothing but blank lines allowed between
 * it and the list), then a numbered list. Normal line: `N. <text> [user|customer|internal]`
 * with an optional trailing " ✅". Struck line: `N. ~~<text> [type]~~ ❌ dropped: <reason>`.
 * `<text>` is measured without the number, the type tag or the marks and must be at most 160
 * characters.
 *
 * Pure: `parse()` never throws — it returns `null` for anything that is not a list-first field.
 * `problems()` never reports `no_list` or `no_acceptance` (the caller assembles those from
 * `parse()` returning `null` / `acceptance()` returning `null`).
 */

const HEADING = '# Outcomes list';
const SOURCE_HEADING = '## Source';
const MAX_TEXT_LENGTH = 160;
const CAP = 7;
const TYPES = ['user', 'customer', 'internal'];

const NUMBERED_LINE = /^\d+\.\s/u;

const NARRATION_PATTERNS: readonly RegExp[] = [
  /\b(?:[Yy]ou|[Yy]our|[Ww]e|[Oo]ur|I)\b/u,
  /\b(IN|TS|IS|MS|ID|VB)-[a-z0-9]{6}\b/u,
  /\b\d{4}-\d{2}-\d{2}\b/u,
  /\.(php|ts|py|md|json|blade)\b/u,
  /`/u,
  /\b\w*[a-z][A-Z]\w*\b/u,
];

/** Problem-code sentences; the `{n}` slot is filled by the consumer. */
export const PROBLEM_SENTENCES = {
  no_list: 'no outcomes list at the top of the field',
  line_too_long: 'line {n} is over 160 characters',
  missing_type: 'line {n} has no user type in brackets',
  bad_numbering: 'lines are not numbered 1..N',
  no_acceptance: 'no acceptance record under Source',
} as const;

export type OutcomeMark = 'verified' | 'dropped' | null;

export interface OutcomeLine {
  n: number;
  text: string;
  type: string | null;
  mark: OutcomeMark;
  reason: string | null;
}

export interface OutcomeProblem {
  code: 'line_too_long' | 'missing_type' | 'bad_numbering';
  line?: number;
}

export interface OutcomeNudge {
  code: 'over_cap' | 'narration';
  line?: number;
  n?: number;
}

export interface OutcomesDiff {
  added: number[];
  edited: number[];
  struck: number[];
  removed: number[];
}

export interface OutcomesSummary {
  count: number;
  verified: number;
  struck: number;
  accepted_on: string | null;
}

const splitLines = (field: string): string[] => field.replace(/\r\n?/g, '\n').split('\n');
const isBlank = (line: string): boolean => line.trim() === '';
const length = (value: string): number => Array.from(value).length;

function splitTypeTag(content: string): [string, string | null] {
  const m = new RegExp(`^([\\s\\S]*)\\s\\[(${TYPES.join('|')})\\]$`, 'u').exec(content);
  if (m) return [m[1]!.trimEnd(), m[2]!];
  return [content.trim(), null];
}

function parseLine(rawLine: string): OutcomeLine {
  const head = /^(\d+)\.\s+([\s\S]*)$/u.exec(rawLine)!;
  const n = Number.parseInt(head[1]!, 10);
  let rest = head[2]!;

  // Struck form: ~~<text> [type]~~ ❌ dropped: <reason>
  const struck = /^~~([\s\S]*)~~\s*❌\s*dropped:\s*([\s\S]*)$/u.exec(rest);
  if (struck) {
    const [text, type] = splitTypeTag(struck[1]!);
    return { n, text, type, mark: 'dropped', reason: struck[2]!.trim() };
  }

  let mark: OutcomeMark = null;
  const verified = /^([\s\S]*)\s✅$/u.exec(rest);
  if (verified) {
    rest = verified[1]!;
    mark = 'verified';
  }
  const [text, type] = splitTypeTag(rest);
  return { n, text, type, mark, reason: null };
}

export class OutcomesList {
  private constructor(
    private readonly parsed: readonly OutcomeLine[],
    private readonly rawLines: readonly string[],
  ) {}

  /** `null` unless the first non-blank block (after an optional heading) is a numbered list. */
  static parse(field: string | null | undefined): OutcomesList | null {
    if (field === null || field === undefined || field.trim() === '') return null;

    const lines = splitLines(field);
    const total = lines.length;
    let i = 0;
    while (i < total && isBlank(lines[i]!)) i++;
    if (i >= total) return null;

    if (lines[i]!.trim() === HEADING) {
      i++;
      // Blank lines between the heading and the list are normal spacing; any text disqualifies.
      while (i < total && isBlank(lines[i]!)) i++;
    }

    if (i >= total || !NUMBERED_LINE.test(lines[i]!)) return null;

    const rawLines: string[] = [];
    while (i < total) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed === '' || trimmed.startsWith('#') || !NUMBERED_LINE.test(line)) break;
      rawLines.push(line);
      i++;
    }
    if (rawLines.length === 0) return null;

    return new OutcomesList(rawLines.map(parseLine), rawLines);
  }

  lines(): readonly OutcomeLine[] {
    return this.parsed;
  }

  problems(): OutcomeProblem[] {
    const problems: OutcomeProblem[] = [];
    for (const line of this.parsed) {
      if (length(line.text) > MAX_TEXT_LENGTH) problems.push({ code: 'line_too_long', line: line.n });
      if (line.type === null) problems.push({ code: 'missing_type', line: line.n });
    }
    if (this.parsed.some((line, index) => line.n !== index + 1)) {
      problems.push({ code: 'bad_numbering' });
    }
    return problems;
  }

  /**
   * The date from a line "Outcomes accepted by <who> on YYYY-MM-DD" (on its own line) under the
   * "## Source" heading. `null` when the field, the heading or the line is absent.
   */
  static acceptance(field: string | null | undefined): string | null {
    if (field === null || field === undefined || field.trim() === '') return null;

    const lines = splitLines(field);
    const sourceIndex = lines.findIndex((line) => line.trim() === SOURCE_HEADING);
    if (sourceIndex === -1) return null;

    for (let i = sourceIndex + 1; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (trimmed !== '' && trimmed.startsWith('#')) break;
      const m = /^Outcomes accepted by .+ on (\d{4}-\d{2}-\d{2})\.?$/u.exec(trimmed);
      if (m) return m[1]!;
    }
    return null;
  }

  nudges(): OutcomeNudge[] {
    const nudges: OutcomeNudge[] = [];
    if (this.parsed.length > CAP) nudges.push({ code: 'over_cap', n: this.parsed.length });
    for (const line of this.parsed) {
      if (NARRATION_PATTERNS.some((pattern) => pattern.test(line.text))) {
        nudges.push({ code: 'narration', line: line.n });
      }
    }
    return nudges;
  }

  /** Numbers of lines carrying no mark (neither verified nor struck). */
  unverified(): number[] {
    return this.parsed.filter((line) => line.mark === null).map((line) => line.n);
  }

  static summary(field: string | null | undefined): OutcomesSummary {
    const list = OutcomesList.parse(field);
    const lines = list?.parsed ?? [];
    return {
      count: lines.length,
      verified: lines.filter((line) => line.mark === 'verified').length,
      struck: lines.filter((line) => line.mark === 'dropped').length,
      accepted_on: OutcomesList.acceptance(field),
    };
  }

  /**
   * Diff against a previous version, by line number and text. Marking a line verified or
   * leaving it plain is not a diff event; content changes, additions, removals and strikes are.
   */
  diff(before: OutcomesList): OutcomesDiff {
    const result: OutcomesDiff = { added: [], edited: [], struck: [], removed: [] };
    const beforeByN = new Map(before.parsed.map((line) => [line.n, line]));
    const afterByN = new Map(this.parsed.map((line) => [line.n, line]));

    for (const [n, line] of afterByN) {
      const previous = beforeByN.get(n);
      if (!previous) {
        result.added.push(n);
      } else if (previous.mark !== 'dropped' && line.mark === 'dropped') {
        result.struck.push(n);
      } else if (previous.text !== line.text) {
        result.edited.push(n);
      }
    }
    for (const n of beforeByN.keys()) {
      if (!afterByN.has(n)) result.removed.push(n);
    }
    return result;
  }

  /** The list lines verbatim (numbers, tags, marks included), joined by "\n". Never truncated. */
  tldr(): string {
    return this.rawLines.join('\n');
  }
}
