/**
 * Agent guidance for the storage-neutral rules layer — the server's status-change and refusal
 * texts, reproduced for files mode.
 *
 * Every composer returns the cloud's own envelope `{ rule, text }` — the value of the response's
 * top-level `instructions` sibling (of `data` on a success, of `error` on a 422 refusal) — or
 * `null` where the server composes nothing. Composers are pure: they read nothing and write
 * nothing; the `*For` variants read through a {@link RulesReader} and hand the result to them.
 *
 * Shape contract (same as the server): header `Instructions (<rule>):` at column 0, body indented
 * two spaces, line breaks fixed. Clients print the text verbatim — never re-wrap or re-word it.
 *
 * SECURITY BOUNDARY — slot-filling only, never composition. Slots take identifiers (display
 * numbers), enum values and integers. Stored field content (name, outcome, design, plan, work-log
 * text) must never reach this output: agents act on whatever an Instructions section says, so a
 * path from a stored field into it is an injection channel between agents.
 *
 * Texts are byte-identical to the server's except the fragments in {@link CLOUD_ONLY_FRAGMENTS},
 * which are replaced by their files-mode wording.
 */

import { OutcomesList } from './outcomes-list.js';
import type { IntentView, LogEntryRecord, RulesReader } from './reader.js';

/** The envelope the server's `instructions` key carries. */
export interface Instructions {
  rule: string;
  text: string;
}

export const RULE_PHASE_VALIDATION = 'phase_validation';
export const RULE_SUBTASKS_RETIRED = 'subtasks_retired';
export const RULE_TASK_CLOSE_CHECK = 'task_close_check';
export const RULE_INTENT_CLOSE_BLOCKED = 'intent_close_blocked';
export const RULE_INTENT_OUTCOMES_REQUIRED = 'intent_outcomes_required';
export const RULE_INTENT_OUTCOMES_UNVERIFIED = 'intent_outcomes_unverified';
export const RULE_FIRST_INTENT = 'first_intent';

// ── Cloud-only fragments ─────────────────────────────────────────────────────

export interface CloudOnlyFragment {
  /** The rule whose text carries the fragment. */
  rule: string;
  /** The server's wording, verbatim. */
  cloud: string;
  /** What files mode says instead. */
  files: string;
  /** Why the cloud wording does not hold on files. */
  reason: string;
}

/**
 * Every place where the server's text names something that only exists in the cloud (web UI
 * links, orbits, sharing), with its files-mode replacement. The ONE list: composers apply it
 * through {@link toFilesMode}, and parity checks against the server use it to account for the
 * only allowed differences.
 */
export const CLOUD_ONLY_FRAGMENTS: readonly CloudOnlyFragment[] = [
  {
    rule: RULE_SUBTASKS_RETIRED,
    cloud: 'intent, mission, orbit and area',
    files: 'intent, mission and area',
    reason: 'orbits are a cloud grouping; a files workspace has none',
  },
];

/** Replace every cloud-only fragment by its files-mode wording. */
export function toFilesMode(text: string): string {
  return CLOUD_ONLY_FRAGMENTS.reduce((acc, f) => replaceAll(acc, f.cloud, f.files), text);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Replace with arrays of searches: each search applied in order over the result so far. */
function fill(text: string, slots: ReadonlyArray<readonly [string, string]>): string {
  return slots.reduce((acc, [search, replacement]) => replaceAll(acc, search, replacement), text);
}

function replaceAll(text: string, search: string, replacement: string): string {
  return text.split(search).join(replacement);
}

/** The server's envelope, with the cloud-only fragments swapped for their files-mode wording. */
const envelope = (rule: string, text: string): Instructions => ({ rule, text: toFilesMode(text) });

const lines = (...parts: string[]): string => parts.join('\n');

/** `intent_close_blocked` → `intent close blocked` (the header's human form). */
const human = (rule: string): string => rule.replace(/_/g, ' ');

/** Underscores to spaces, the first letter of every word upper-cased. */
const titleCase = (status: string): string =>
  human(status).replace(/(^|\s)(\S)/g, (_m, space: string, ch: string) => space + ch.toUpperCase());

// ── Phase validation ─────────────────────────────────────────────────────────

const PHASE_VALIDATION_TEMPLATE = lines(
  'Instructions ({rule}):',
  '  {ENTITY} moved {from} → {to}. {phase_hint}',
  '  Validate the phase you just closed, using your session context and the work log',
  '  written since the last validation.',
  '',
  '  1. Reconcile — do outcome, design and plan still match what was decided — in',
  '     the log and in your session? Update whichever has fallen behind.',
  "  2. Summarise — log the closed phase's team-level decisions as ONE entry, holding",
  '     only what a teammate would need: orbitmap log {ENTITY} "{From_Status}: …" --type decision',
  '  3. Roll up — log a short phase summary on mission {MISSION}, naming the transition.',
  '  4. Record the check — orbitmap log {ENTITY} "Phase {from} validated: …"{extra_steps}',
  '',
  "  Write all of this in English. Keep replying to the user in the session's language.",
  '',
  '  If you cannot do any of these honestly from the data you have, do NOT invent it —',
  '  log what is missing and move on.{tldr_nudge}{outcomes_nudge}{open_tasks_nudge}',
);

const VERIFY_OUTCOMES_STEP =
  '\n' +
  lines(
    "  5. Verify outcomes — test each line of {ENTITY}'s outcomes list against what",
    '     shipped (the intent test and your checks). Append ✅ to every verified line;',
    '     leave the rest plain. Update the field, never the work log.',
  );

const RECHECK_OUTCOMES_STEP =
  '\n' +
  lines(
    "  5. Outcomes — re-check the marks on {ENTITY}'s outcomes list: every line ✅, or",
    '     struck through with a reason. Re-verify anything that changed since the last mark.',
  );

/** Per-transition extra steps, keyed `{from}:{to}`; transitions without an entry render nothing. */
export const EXTRA_STEPS: Readonly<Record<string, string>> = {
  'build:in_review': VERIFY_OUTCOMES_STEP,
  'in_review:design': RECHECK_OUTCOMES_STEP,
  'in_review:plan': RECHECK_OUTCOMES_STEP,
  'in_review:build': RECHECK_OUTCOMES_STEP,
  'in_review:done': RECHECK_OUTCOMES_STEP,
  'in_review:cancelled': RECHECK_OUTCOMES_STEP,
};

/** The per-transition hint, keyed by the status being closed (plus `cancelled` and `reopen`). */
export const PHASE_HINTS: Readonly<Record<string, string>> = {
  new: 'The outcome was just agreed — check it says what was actually decided.',
  design: 'Record the approach chosen and the alternatives rejected.',
  plan: 'Record the task shape and sequencing, and why.',
  build: 'Record what shipped and what deliberately did not.',
  in_review: "Record the review's verdict and anything the reviewer changed or rejected.",
  cancelled:
    'Record why this was abandoned and what supersedes it — the entry future readers will need most.',
  reopen: 'State why the phase reopens and what invalidated the earlier validation.',
};

const PHASE_ORDER: Readonly<Record<string, number>> = {
  new: 0,
  design: 1,
  plan: 2,
  build: 3,
  in_review: 4,
  done: 5,
};

/** The intent field each phase authors, keyed by the status being closed. */
const PHASE_FIELDS: Readonly<Record<string, 'design' | 'plan'>> = {
  design: 'design',
  plan: 'plan',
};

const SUMMARY_NUDGE =
  '\n\n' +
  lines(
    '  {field} has no Summary section — start the field with "# Summary" and a paragraph',
    '  that sums up the whole field.',
  );

const OUTCOMES_CAP_NUDGE =
  '\n' +
  lines(
    '  outcomes list has {n} lines — over the cap of 7: merge the lowest-impact lines or split',
    '  into a second intent.',
  );

const OUTCOMES_NARRATION_NUDGE =
  '\n' +
  lines(
    '  line {n} may read as narration (second person, a key, a date or code): rewrite it as a',
    '  user promise.',
  );

const OUTCOMES_MISSING_NUDGE =
  '\n' +
  lines(
    '  {ENTITY} has no outcomes list — propose one from the outcome field and the work log,',
    '  get it accepted, record the acceptance under Source.',
  );

const OPEN_TASKS_ITEM_LINE = '  - {number} ({status})';
const OPEN_TASKS_NUDGE_DIRECTIVE =
  '  these tasks are still in_progress — finish or block them before review';

const NO_MISSION = '(none — skip this step)';

/** An outcomes-list nudge reduced to a code and integers — never line text. */
export interface OutcomesNudgeInput {
  code: string;
  line?: number;
  n?: number;
}

/** A work item reduced to its display number and status enum — never its title. */
export interface ItemRef {
  number: string;
  status: string;
}

function isReopen(from: string, to: string): boolean {
  if (from === 'cancelled') return true;
  const f = PHASE_ORDER[from];
  const t = PHASE_ORDER[to];
  return f !== undefined && t !== undefined && t < f;
}

/**
 * Whether a design/plan field lacks its Summary — the server's `missing` Summary flag, and
 * nothing else. A field opening with an outcomes list, with a non-empty
 * level-1 "# Summary" section, or carrying a `---` rule has one.
 */
export function summaryMissing(field: string | null | undefined): boolean {
  if (field === null || field === undefined || field.trim() === '') return true;
  if (OutcomesList.parse(field) !== null) return false;

  const text = field.replace(/\r\n?/g, '\n');

  const heading = /^(?:[ \t]*\n)*#[ \t]+Summary[ \t]*\n?/i.exec(text);
  if (heading) {
    const after = text.slice(heading[0].length);
    const next = /^#{1,6}[ \t]+/m.exec(after);
    const body = next ? after.slice(0, next.index) : after;
    return body.trim() === '';
  }

  const rulePos = (text + '\n').indexOf('\n---\n');
  if (rulePos !== -1) return text.slice(0, rulePos).trim() === '';

  return true;
}

function summaryNudge(intent: IntentView, from: string, to: string): string {
  if (to === 'cancelled' || isReopen(from, to)) return '';
  const field = PHASE_FIELDS[from];
  if (field === undefined || !summaryMissing(intent[field])) return '';
  return replaceAll(SUMMARY_NUDGE, '{field}', field);
}

function outcomesNudge(nudges: readonly OutcomesNudgeInput[]): string {
  const rendered = nudges
    .map((nudge) => {
      switch (nudge.code) {
        case 'over_cap':
          return replaceAll(OUTCOMES_CAP_NUDGE, '{n}', String(nudge.n ?? 0));
        case 'narration':
          return replaceAll(OUTCOMES_NARRATION_NUDGE, '{n}', String(nudge.line ?? 0));
        case 'no_list':
          return OUTCOMES_MISSING_NUDGE;
        default:
          return '';
      }
    })
    .filter((line) => line !== '')
    .join('');
  return rendered === '' ? '' : '\n' + rendered;
}

function openTasksNudge(to: string, inProgressTasks: readonly ItemRef[]): string {
  if (to !== 'in_review' || inProgressTasks.length === 0) return '';
  const items = inProgressTasks.map((t) =>
    fill(OPEN_TASKS_ITEM_LINE, [
      ['{number}', t.number],
      ['{status}', t.status],
    ]),
  );
  return '\n\n' + items.join('\n') + '\n' + OPEN_TASKS_NUDGE_DIRECTIVE;
}

/**
 * Phase-validation guidance for an intent status change. `intent` supplies the display number,
 * the mission and the design/plan fields (consulted for the Summary flag only). `inProgressTasks`
 * and `outcomesNudges` are decided by the caller exactly as the server does — see
 * {@link phaseValidationFor}.
 */
export function phaseValidation(
  intent: IntentView,
  from: string,
  to: string,
  inProgressTasks: readonly ItemRef[] = [],
  outcomesNudges: readonly OutcomesNudgeInput[] = [],
): Instructions {
  const hint =
    to === 'cancelled'
      ? PHASE_HINTS['cancelled']!
      : isReopen(from, to)
        ? PHASE_HINTS['reopen']!
        : (PHASE_HINTS[from] ?? '');

  let text = fill(PHASE_VALIDATION_TEMPLATE, [
    ['{extra_steps}', EXTRA_STEPS[`${from}:${to}`] ?? ''],
    ['{tldr_nudge}', summaryNudge(intent, from, to)],
    ['{outcomes_nudge}', outcomesNudge(outcomesNudges)],
    ['{open_tasks_nudge}', openTasksNudge(to, inProgressTasks)],
  ]);

  text = fill(text, [
    ['{rule}', human(RULE_PHASE_VALIDATION)],
    ['{ENTITY}', intent.intent_number],
    ['{from}', from],
    ['{to}', to],
    ['{From_Status}', titleCase(from)],
    ['{MISSION}', intent.mission ?? NO_MISSION],
    ['{phase_hint}', hint],
  ]);

  // An empty hint leaves a trailing space on the first line — strip it.
  text = text.replace(/ +$/gm, '');

  return envelope(RULE_PHASE_VALIDATION, text);
}

/**
 * Reader-backed phase validation: call AFTER the intent's status was written (the server composes
 * after the update). Derives the in-progress child tasks (in the reader's order), and the outcomes
 * nudges — the list's own nudges, or `no_list` when the intent has none and sits past `new`
 * (legacy grace made visible; `cancelled` is exempt). `null` when the intent does not exist.
 */
export async function phaseValidationFor(
  reader: RulesReader,
  intentRef: string,
  from: string,
  to: string,
): Promise<Instructions | null> {
  const intent = await reader.readIntent(intentRef);
  if (intent === null) return null;

  const inProgressTasks =
    to === 'in_review'
      ? intent.tasks
          .filter((t) => t.status === 'in_progress')
          .map((t) => ({ number: t.task_number, status: t.status }))
      : [];

  const list = OutcomesList.parse(intent.outcome);
  const outcomesNudges: OutcomesNudgeInput[] = list
    ? list.nudges()
    : !['new', 'cancelled'].includes(to)
      ? [{ code: 'no_list' }]
      : [];

  return phaseValidation(intent, from, to, inProgressTasks, outcomesNudges);
}

// ── Task close check ─────────────────────────────────────────────────────────

const TASK_CLOSE_TEMPLATE = lines(
  'Instructions ({rule}):',
  '  {ENTITY} moved to {to}, but its close-out record has gaps — fix them now:',
  '{checks}',
);

const TASK_CLOSE_CHECKS = {
  reconstructed_work_log: lines(
    '  - The work log looks written after the fact: nothing was logged during',
    '    the work, only at the close or not at all. Log now what you still know',
    "    (decisions, deviations, discoveries) in this task's log, not the intent's:",
    '    orbitmap log {ENTITY} "…" --type <decision|note>',
  ),
  closing_code_change: lines(
    '  - No closing code_change since in_progress — log what shipped before',
    '    finishing: orbitmap log {ENTITY} "…" --type code_change',
  ),
  delivery_status: lines(
    '  - The delivery status is not set — set it:',
    '    orbitmap status {ENTITY} {to} --delivery <on_branch|merged|released>',
  ),
} as const;

/**
 * Close-out guidance for a task moved into `in_review` or `done` — `null` when the close is
 * clean (the response then carries no `instructions` key at all). Never blocks the transition.
 * `deliveryStatus` is the value AFTER the update, so one set in the same call counts as clean.
 */
export function taskCloseCheck(
  task: { task_number: string; delivery_status: string | null },
  to: string,
  hasClosingCodeChange: boolean,
  workLogLooksReconstructed = false,
): Instructions | null {
  const checks: string[] = [];
  if (workLogLooksReconstructed) checks.push(TASK_CLOSE_CHECKS.reconstructed_work_log);
  if (!hasClosingCodeChange) checks.push(TASK_CLOSE_CHECKS.closing_code_change);
  if (task.delivery_status === null) checks.push(TASK_CLOSE_CHECKS.delivery_status);
  if (checks.length === 0) return null;

  const text = fill(fill(TASK_CLOSE_TEMPLATE, [['{checks}', checks.join('\n')]]), [
    ['{rule}', human(RULE_TASK_CLOSE_CHECK)],
    ['{ENTITY}', task.task_number],
    ['{to}', to],
  ]);

  return envelope(RULE_TASK_CLOSE_CHECK, text);
}

/** The server's thresholds for "written after the fact". */
export const WORKLOG_GATE = { minInProgressMinutes: 15, windowSeconds: 120 } as const;

/** Newest status_change into in_progress — the anchor both close checks measure from. */
function inProgressAnchor(log: readonly LogEntryRecord[]): LogEntryRecord | null {
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]!;
    if (e.type === 'status_change' && e.metadata?.to === 'in_progress') return e;
  }
  return null;
}

const time = (entry: LogEntryRecord): number => Date.parse(entry.created_at);

/**
 * Whether the log carries a `code_change` at or after the task's last move into in_progress
 * (the anchor second counts). A task never in_progress falls back to any `code_change`.
 * Existence only — entry text is never read. `log` is the task's full work log.
 */
export function hasClosingCodeChange(log: readonly LogEntryRecord[]): boolean {
  const anchor = inProgressAnchor(log);
  return log.some(
    (e) => e.type === 'code_change' && (anchor === null || time(e) >= time(anchor)),
  );
}

const CALLER_TYPES: readonly string[] = ['note', 'code_change', 'decision', 'blocker'];

/**
 * Whether a long in_progress stint's client-authored entries all landed in the final window —
 * i.e. the log was written after the fact. Fail-open: no in_progress anchor means never flagged.
 * Evaluate BEFORE the closing status_change entry is appended (it would become the newest entry
 * but is not a caller type, so order does not matter for the result, only for `now`).
 */
export function workLogLooksReconstructed(
  log: readonly LogEntryRecord[],
  now: Date,
  gate: { minInProgressMinutes: number; windowSeconds: number } = WORKLOG_GATE,
): boolean {
  const anchor = inProgressAnchor(log);
  if (anchor === null) return false;

  const minutesInProgress = Math.floor((now.getTime() - time(anchor)) / 1000 / 60);
  if (minutesInProgress < gate.minInProgressMinutes) return false;

  const windowStart = now.getTime() - gate.windowSeconds * 1000;
  return !log.some(
    (e) => CALLER_TYPES.includes(e.type) && time(e) > time(anchor) && time(e) < windowStart,
  );
}

/**
 * Reader-backed close check: reads the task's work log and composes the guidance. Returns `null`
 * unless `to` is `in_review`/`done` and the status actually changed (`from !== to`). Call it with
 * the log as it stood BEFORE the closing status_change entry; `now` is injectable for tests.
 */
export async function taskCloseCheckFor(
  reader: RulesReader,
  task: { task_number: string; delivery_status: string | null },
  from: string,
  to: string,
  now?: Date,
): Promise<Instructions | null> {
  if (!['in_review', 'done'].includes(to) || from === to) return null;
  const log = await reader.readWorkLog({ kind: 'task', ref: task.task_number });
  const at = now ?? (await reader.now?.()) ?? new Date();
  return taskCloseCheck(task, to, hasClosingCodeChange(log), workLogLooksReconstructed(log, at));
}

// ── Intent refusals ──────────────────────────────────────────────────────────

const INTENT_CLOSE_TEMPLATE = lines(
  'Instructions ({rule}):',
  '  {ENTITY} was NOT moved to {to} — these work items on it are still open:',
  '{items}',
  '',
  '  Present this list to the user and ask what should happen to the open items —',
  '  do not decide for them. Then retry the same status change carrying their',
  '  choice as close_with_open_items=<choice>:',
  '  - relocate — move the open items back to the workspace backlog (every move',
  '    is recorded on the work log), then close {ENTITY}.',
  '  - cancel — close the open issues as not happening (issues become wont_fix;',
  '    open tasks stay attached with their status unchanged), then close',
  '    {ENTITY}.',
  '  - force — close {ENTITY} now, leaving the items attached and open.',
);

const INTENT_CLOSE_ITEM_LINE = '  - {number} ({status})';

/** Refusal guidance for closing an intent (done/cancelled) that still has open items. */
export function intentCloseBlocked(
  intent: { intent_number: string },
  to: string,
  openItems: readonly ItemRef[],
): Instructions {
  const items = openItems.map((item) =>
    fill(INTENT_CLOSE_ITEM_LINE, [
      ['{number}', item.number],
      ['{status}', item.status],
    ]),
  );

  const text = fill(
    fill(INTENT_CLOSE_TEMPLATE, [
      ['{rule}', human(RULE_INTENT_CLOSE_BLOCKED)],
      ['{ENTITY}', intent.intent_number],
      ['{to}', to],
    ]),
    // Spliced in LAST so no item value passes through an earlier pass.
    [['{items}', items.join('\n')]],
  );

  return envelope(RULE_INTENT_CLOSE_BLOCKED, text);
}

const INTENT_OUTCOMES_REQUIRED_TEMPLATE = lines(
  'Instructions ({rule}):',
  '  {ENTITY} was NOT moved to {to} — its outcome field does not carry an accepted',
  '  outcomes list:',
  '{problems}',
  '',
  '  Propose the outcomes in the terminal (1–7 lines, ≤160 chars, one promise each, the',
  '  user type in brackets), refine them with the user until the user accepts the whole',
  '  list, then write ONLY the accepted lines as the field\'s first paragraph under',
  '  "# Outcomes list" and record the acceptance under "## Source" as',
  '  "Outcomes accepted by <who> on <YYYY-MM-DD>". Then retry the same status change.',
);

/** Per-problem lines, keyed by the gate's problem code. */
export const OUTCOMES_PROBLEM_LINES: Readonly<Record<string, string>> = {
  no_list: '  - no outcomes list at the top of the field',
  line_too_long: '  - line {n} is over 160 characters',
  missing_type: '  - line {n} has no user type in brackets',
  bad_numbering: '  - lines are not numbered 1..N',
  no_acceptance: '  - no acceptance record under Source',
};

/**
 * Refusal guidance for leaving `new` without an accepted outcomes list. `problems` are codes plus
 * an optional line number, never field text; unknown codes are skipped.
 */
export function intentOutcomesRequired(
  intent: { intent_number: string },
  to: string,
  problems: ReadonlyArray<{ code: string; line?: number }>,
): Instructions {
  const rendered: string[] = [];
  for (const problem of problems) {
    const line = OUTCOMES_PROBLEM_LINES[problem.code];
    if (line === undefined) continue;
    rendered.push(replaceAll(line, '{n}', String(problem.line ?? '')));
  }

  const text = fill(
    fill(INTENT_OUTCOMES_REQUIRED_TEMPLATE, [
      ['{rule}', human(RULE_INTENT_OUTCOMES_REQUIRED)],
      ['{ENTITY}', intent.intent_number],
      ['{to}', to],
    ]),
    [['{problems}', rendered.join('\n')]],
  );

  return envelope(RULE_INTENT_OUTCOMES_REQUIRED, text);
}

const INTENT_OUTCOMES_UNVERIFIED_TEMPLATE = lines(
  'Instructions ({rule}):',
  '  {ENTITY} was NOT moved to {to} — these outcome lines are neither verified (✅) nor',
  '  struck through with a reason:',
  '{lines}',
  '',
  '  Verify each against what shipped and append ✅, or strike it through as',
  '  ~~line~~ ❌ dropped: <reason> — never delete a line. Then retry the same status change.',
);

const OUTCOMES_LINE_LINE = '  - line {n}';

/** Refusal guidance for closing to `done` with outcome lines neither verified nor struck. */
export function intentOutcomesUnverified(
  intent: { intent_number: string },
  to: string,
  lineNumbers: readonly number[],
): Instructions {
  const rendered = lineNumbers.map((n) => replaceAll(OUTCOMES_LINE_LINE, '{n}', String(n)));

  const text = fill(
    fill(INTENT_OUTCOMES_UNVERIFIED_TEMPLATE, [
      ['{rule}', human(RULE_INTENT_OUTCOMES_UNVERIFIED)],
      ['{ENTITY}', intent.intent_number],
      ['{to}', to],
    ]),
    [['{lines}', rendered.join('\n')]],
  );

  return envelope(RULE_INTENT_OUTCOMES_UNVERIFIED, text);
}

// ── Onboarding and split notice ──────────────────────────────────────────────

const FIRST_INTENT_TEMPLATE = lines(
  'Instructions ({rule}):',
  '  This workspace has no missions and no intents yet. Your agent reaches {AREAS} areas.',
  '',
  '  Run `orbitmap scan` and read its output before saying anything. It carries CLAUDE.md,',
  '  README, git status, recent commits, branches, stashes, the stack, and the three most',
  '  relevant notes in the repository. Read nothing else unless the readback needs one',
  '  specific file to be true.',
  '',
  '  1. Say what you found, in one paragraph — the product, the stack, what is in flight.',
  '     A wrong fact is cheaper to fix here than inside a proposal.',
  '  2. Offer two or three intents worth building, one line each, in this product\'s own',
  '     words — never "add tests" or "improve error handling". At least one must be',
  '     product-shaped. Bias toward work whose plan lands in three to six tasks.',
  '  3. Create nothing until the user chooses. On a choice: orbitmap intent create with the',
  '     proposal as a PROPOSED outcome; orbitmap mission create, named for the product, if',
  '     none exists; orbitmap mission link; then run the brainstorm gate on that intent.',
  '',
  '  If the scan says there is nothing to read, say so and ask which repository to connect.',
);

/** Onboarding guidance for an empty workspace; `areaCount` is the only slot. */
export function firstIntent(areaCount: number): Instructions {
  const text = fill(FIRST_INTENT_TEMPLATE, [
    ['{rule}', human(RULE_FIRST_INTENT)],
    ['{AREAS}', String(areaCount)],
  ]);
  return envelope(RULE_FIRST_INTENT, text);
}

const SUBTASKS_RETIRED_TEMPLATE = lines(
  'Instructions ({rule}):',
  '  {ENTITY} was split into ordinary tasks, not subtasks: {NUMBERS}.',
  "  They carry this task's intent, mission, orbit and area, they show up in the",
  '  task lists, and any agent can be handed one. {ENTITY} now depends on them:',
  '  it will not be auto-picked until every one of them is done, and they are',
  '  listed in its `dependencies` block rather than in `subtasks`.',
  '  Subtasks are being retired — an intent is where related work is grouped.',
);

/** Notice that rides every successful split; `pieceNumbers` are display numbers only. */
export function subtasksRetired(
  parent: { task_number: string },
  pieceNumbers: readonly string[],
): Instructions {
  const text = fill(
    fill(SUBTASKS_RETIRED_TEMPLATE, [
      ['{rule}', human(RULE_SUBTASKS_RETIRED)],
      ['{ENTITY}', parent.task_number],
    ]),
    // Filled in a final pass so no number can be re-scanned by an earlier slot.
    [['{NUMBERS}', pieceNumbers.join(', ')]],
  );
  return envelope(RULE_SUBTASKS_RETIRED, text);
}
