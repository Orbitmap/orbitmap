/**
 * Work log content floor — the same floor the server applies.
 *
 * A FLOOR, not quality control: it refuses only what needs no judgement —
 *  a. content too short to be a report ("ok", "done", "."),
 *  b. content restating the transition line ("Status changed from X to Y"), which the layer
 *     authors itself,
 *  c. content duplicating a recent entry on the same target (bigram-Dice >= 0.9 against the
 *     last {@link RECENT_WINDOW} entries).
 *
 * Applies to caller-authored entries only. Wiring it into log writes is the writer's job; this
 * module just exports the check.
 */

import { OrbitMapAPIError, VALIDATION_STATUS } from '../errors.js';
import type { LogTarget, RulesReader } from './reader.js';

export const WORK_LOG_CONTENT_TOO_SHORT = 'WORK_LOG_CONTENT_TOO_SHORT';
export const WORK_LOG_CONTENT_IS_TRANSITION_LINE = 'WORK_LOG_CONTENT_IS_TRANSITION_LINE';
export const WORK_LOG_CONTENT_DUPLICATE = 'WORK_LOG_CONTENT_DUPLICATE';

/**
 * Minimum trimmed length, in characters. Must reject "done" (4) and accept a terse genuine
 * entry such as "Rejected poly FK: no cascade" (28).
 */
export const MINIMUM_LENGTH = 15;

/** How many stored entries the duplicate check compares against. */
export const RECENT_WINDOW = 10;

/** Bigram-Dice similarity at or above which two entries count as duplicates. */
export const SIMILARITY_THRESHOLD = 0.9;

/** Anchored, single-line: an entry that opens with the line and then explains itself passes. */
const TRANSITION_LINE_PATTERN = /^status changed from .+ to .+$/i;

export interface WorkLogContentRejection {
  code: string;
  message: string;
}

/** Characters (code points), counted the way the server counts them. */
const chars = (value: string): string[] => Array.from(value);

function normalize(content: string): string {
  return content.toLowerCase().replace(/\s+/gu, ' ').trim();
}

function bigramCounts(content: string): Map<string, number> {
  const counts = new Map<string, number>();
  const cs = chars(content);
  for (let i = 0; i < cs.length - 1; i++) {
    const bigram = cs[i]! + cs[i + 1]!;
    counts.set(bigram, (counts.get(bigram) ?? 0) + 1);
  }
  return counts;
}

/** Dice coefficient over character-bigram multisets: 2·|A∩B| / (|A|+|B|). */
function bigramDice(a: string, b: string): number {
  const bigramsA = bigramCounts(a);
  const bigramsB = bigramCounts(b);
  const sum = (m: Map<string, number>): number => [...m.values()].reduce((x, y) => x + y, 0);
  const totalA = sum(bigramsA);
  const totalB = sum(bigramsB);
  if (totalA === 0 || totalB === 0) return 0;
  let shared = 0;
  for (const [bigram, count] of bigramsA) {
    const other = bigramsB.get(bigram);
    if (other !== undefined) shared += Math.min(count, other);
  }
  return (2 * shared) / (totalA + totalB);
}

function isDuplicate(stored: string, candidate: string): boolean {
  const a = normalize(stored);
  const b = normalize(candidate);
  return a === b || bigramDice(a, b) >= SIMILARITY_THRESHOLD;
}

/**
 * Check a batch of caller-authored entries against the three rules. Pure.
 *
 * Each accepted entry becomes comparison material for the next, so a batch that repeats itself
 * is caught too.
 *
 * @param entries         the entries about to be written
 * @param recentContents  contents already stored on the target (any order; callers should pass
 *                        at most the newest {@link RECENT_WINDOW})
 * @param targetName      `task|intent|mission|issue`, named in the duplicate message
 * @returns the first rejection, or `null` when the batch is fine
 */
export function rejectWorkLogContent(
  entries: readonly { content?: string | null }[],
  recentContents: readonly string[],
  targetName = 'target',
): WorkLogContentRejection | null {
  const recent = [...recentContents];
  const total = entries.length;

  for (const [index, entry] of entries.entries()) {
    const content = (entry.content ?? '').trim();
    const label = total > 1 ? `Work log entry #${index + 1}` : 'The work log entry';
    const length = chars(content).length;

    if (length < MINIMUM_LENGTH) {
      return {
        code: WORK_LOG_CONTENT_TOO_SHORT,
        message:
          `${label} was rejected: content is ${length} characters, the minimum is ` +
          `${MINIMUM_LENGTH}. Say what you actually did — what changed, what you decided, or ` +
          'what is blocking you.',
      };
    }

    if (TRANSITION_LINE_PATTERN.test(content)) {
      return {
        code: WORK_LOG_CONTENT_IS_TRANSITION_LINE,
        message:
          `${label} was rejected: content restates the transition line ` +
          '("Status changed from X to Y"), which is written automatically. Describe the work ' +
          'behind the transition instead.',
      };
    }

    for (const stored of recent) {
      if (isDuplicate(stored, content)) {
        return {
          code: WORK_LOG_CONTENT_DUPLICATE,
          message:
            `${label} was rejected: content duplicates a recent entry on this ${targetName} ` +
            '(identical or near-identical). If this is a retry, the first entry already landed; ' +
            'if it is new work, say what changed since.',
        };
      }
    }

    recent.push(content);
  }

  return null;
}

/**
 * Reader-backed form: loads the target's recent entries and throws an `OrbitMapAPIError`
 * (code `WORK_LOG_CONTENT_*`, status 422) on the first rejection.
 */
export async function assertWorkLogContent(
  reader: RulesReader,
  target: LogTarget,
  entries: readonly { content?: string | null }[],
): Promise<void> {
  if (entries.length === 0) return;
  const log = await reader.readWorkLog(target);
  const recent = log.slice(-RECENT_WINDOW).map((entry) => entry.content);
  const rejection = rejectWorkLogContent(entries, recent, target.kind);
  if (rejection) {
    throw new OrbitMapAPIError(rejection.message, rejection.code, VALIDATION_STATUS);
  }
}
