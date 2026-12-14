import { createAdapter } from '../adapters/factory.js';
import { INTENT_ROADMAP_PRIORITIES } from '../enums.js';
import { OrbitMapAPIError } from '../errors.js';
import { formatOutput, printError, printSuccess, formatTable, printValidationError } from '../output.js';
import {
  describeWorkLogRequirement,
  formatWorkLogs,
  parseLogFlags,
  type WorkLogEntry,
  type WorkLogRecord,
} from '../work-log.js';
import {
  fetchAllPages,
  formatEmptyLine,
  printListMeta,
  type ListEnvelope,
} from '../list-meta.js';
import { patchState } from '../cli-state.js';
import { detectCaller } from '../version.js';
import { extractInstructionsBlock } from './emit-instructions.js';

export const VALID_INTENT_STATUSES = ['new', 'design', 'plan', 'build', 'in_review', 'done', 'cancelled'];
const VALID_ITEM_TYPES = ['task', 'issue'];

/**
 * `data.outcomes_summary` (API 10.9.0) — a
 * digest of the outcome field's parsed outcomes list. `null` when the field does not
 * parse as one (never absent — an intent whose outcome holds no list at all reads
 * differently from "a list with zero accepted lines").
 */
interface OutcomesSummary {
  count: number;
  verified: number;
  struck: number;
  accepted_on: string | null;
}

interface IntentData {
  id: string;
  intent_number: string;
  display_number: string;
  name: string;
  outcome: string | null;
  /** Additive, API 10.9.0 — present on every intent payload; `null` when the outcome holds no list. */
  outcomes_summary?: OutcomesSummary | null;
  design: string | null;
  plan: string | null;
  status: string;
  /**
   * The roadmap lane (API 10.14.0) — present on every intent payload. Writable since the
   * same version through `intent update --roadmap-priority`.
   */
  roadmap_priority?: string | null;
  workspace_id: string;
  orbit_id: string | null;
  mission_id: string | null;
  assigned_user_id: number | null;
  assigned_agent_id: string | null;
  created_by: { type: string; id: string; name: string } | null;
  created_at: string;
  updated_at: string;
  /** Declared areas (API 10.0.0) — present only when `intent_area` links exist. */
  area_ids?: string[];
  /**
   * Embedded by `GET /intents/{id}` only — absent from list responses, and absent from
   * the detail too when it was fetched with `--no-logs` (`?logs=0`).
   */
  work_logs?: WorkLogRecord[];
  /**
   * Freshness pair, second half (API 10.1.0) — rides with `updated_at` on every
   * intent response. A work log never touches `updated_at`, so drift is only
   * detectable when BOTH halves are compared.
   */
  last_log_id?: string | null;
  /**
   * Context bundle (API 10.1.0) — embedded by show and the create echo by default,
   * stripped by `?bundle=0` (`--no-bundle`). Handle tier only: TL;DRs, never bodies.
   */
  bundle?: IntentBundle;
}

/** Document handle in the bundle — metadata answering "when should I open this doc". */
interface BundleDoc {
  slug: string;
  title: string;
  when_to_use: string | null;
  scope: string;
}

/** Mission/sibling-intent handle in the bundle. */
interface BundleHandle {
  number: string;
  name: string;
  status: string;
  outcome_tldr: string | null;
}

/** The intent's own task/issue handles in the bundle. */
interface BundleItem {
  number: string;
  title: string;
  status: string;
  area: string | null;
}

/** `data.bundle` of `GET /intents/{id}` / `POST /intents` (API 10.1.0). */
interface IntentBundle {
  available_docs: BundleDoc[];
  workspace_knowledge: BundleDoc[];
  orbit_docs: BundleDoc[];
  mission: BundleHandle | null;
  /** Same mission and/or same orbit, backlog order, capped at 10 server-side. */
  siblings: BundleHandle[];
  items: BundleItem[];
}

/**
 * `data` of `GET /intents/{id}?slim=1` (API 10.1.0) — the freshness probe: handle +
 * TL;DRs + areas + mission handle + task counts + the freshness pair, ~150 tokens.
 */
interface IntentSlimData {
  number: string;
  name: string;
  status: string;
  outcome_tldr: string | null;
  design_tldr: string | null;
  plan_tldr: string | null;
  areas: string[];
  mission: string | null;
  /**
   * status→count map. On the wire it is a JSON OBJECT even when empty (`{}`); typed
   * loosely because server-side serialization of an empty map can come out as `[]` in
   * normalized artifacts, and the renderer must not crash on either.
   */
  task_counts: Record<string, number> | unknown[];
  updated_at: string | null;
  last_log_id: string | null;
}

interface IntentSlimResponse {
  data: IntentSlimData;
}

type IntentsResponse = ListEnvelope<IntentData>;

interface IntentResponse {
  data: IntentData;
  /**
   * Server-composed agent instructions (API 10.4.0), a top-level sibling of `data` —
   * present only when the server has something to say (today: an intent status
   * change). `text` arrives fully rendered — `Instructions (…):` header at column 0,
   * body indented two spaces — and must be emitted verbatim: the PostToolUse hook
   * lifts those exact bytes from stdout, so the CLI never rewords or re-indents them.
   */
  instructions?: { rule: string; text: string };
}

/**
 * `Outcomes: <count> accepted <accepted_on> · <verified> verified · <struck> dropped`
 * — or `Outcomes: <count> accepted
 * · …` when the list has no acceptance date yet, or `Outcomes: none` when the field
 * carries no parsed outcomes list at all (free-form outcome, or one not yet proposed).
 */
function formatOutcomesLine(summary: OutcomesSummary | null | undefined): string {
  if (!summary) return 'Outcomes: none';
  const accepted = summary.accepted_on
    ? `${summary.count} accepted ${summary.accepted_on}`
    : `${summary.count} accepted`;
  return `Outcomes: ${accepted} · ${summary.verified} verified · ${summary.struck} dropped`;
}

/**
 * Print a TL;DR line, respecting a multi-line value verbatim: the whole list is printed,
 * with no truncation and no cap in the CLI. The server's TL;DR is the full outcomes list
 * (or a `# Summary` paragraph) joined by `\n` rather than a single collapsed line, so a
 * TL;DR containing newlines prints as `<label>:` followed by each line indented two
 * spaces; a single-line TL;DR keeps the `<label>: <text>` form.
 */
function printTldrLine(label: string, tldr: string | null | undefined): void {
  if (!tldr) return;
  if (tldr.includes('\n')) {
    console.log(`${label}:`);
    for (const line of tldr.split('\n')) console.log(`  ${line}`);
  } else {
    console.log(`${label}: ${tldr}`);
  }
}

function printIntentDetail(intent: IntentData): void {
  console.log(`Intent: ${intent.name} [${intent.display_number}]`);
  console.log(`Status: ${intent.status}`);
  console.log(formatOutcomesLine(intent.outcomes_summary));
  // `GET /intents/{id}` returns the bare ids and no names (see the `intent-show` golden), and
  // fetching each name would be two extra round trips on a detail view — so instead of a
  // naked uuid the line names the command that resolves it. Both accept a uuid, so these are
  // copy-pasteable as printed.
  if (intent.orbit_id) console.log(`Orbit: ${intent.orbit_id}  (orbit show ${intent.orbit_id})`);
  if (intent.mission_id) {
    console.log(`Mission: ${intent.mission_id}  (mission show ${intent.mission_id})`);
  }
  if (intent.assigned_agent_id) console.log(`Assigned agent: ${intent.assigned_agent_id}`);
  if (intent.assigned_user_id) console.log(`Assigned user: ${intent.assigned_user_id}`);
  if (intent.area_ids && intent.area_ids.length > 0) {
    console.log(`Areas: ${intent.area_ids.join(', ')}`);
  }
  if (intent.created_by) console.log(`Created by: ${intent.created_by.name} (${intent.created_by.type})`);
  if (intent.outcome) console.log(`\nOutcome:\n${intent.outcome}`);
  if (intent.design) console.log(`\nDesign:\n${intent.design}`);
  if (intent.plan) console.log(`\nPlan:\n${intent.plan}`);
  // Context bundle (API 10.1.0) — after the intent's own framing, before the log
  // narrative: what surrounds this intent, at handle tier.
  if (intent.bundle) printIntentBundle(intent.bundle);
  // Embedded by the detail endpoint only. Printed last so the narrative of what
  // has happened reads after the intent's own framing.
  const logs = formatWorkLogs(intent.work_logs);
  if (logs) console.log(logs);
}

/** `— tl;dr` suffix for a handle line, empty when the handle has none. */
function tldrSuffix(tldr: string | null): string {
  return tldr ? ` — ${tldr}` : '';
}

/**
 * The context bundle, one section per non-empty part (API 10.1.0):
 * docs listed BY their `when_to_use` (that field answers "when should a session open
 * this"), the mission as a TL;DR handle, sibling handles, and the intent's own items.
 * Entirely absent bundle (`--no-bundle`, or a pre-10.1.0 server) prints nothing.
 */
function printIntentBundle(bundle: IntentBundle): void {
  const lines: string[] = [];

  if (bundle.mission) {
    const m = bundle.mission;
    lines.push(`Mission: ${m.name} [${m.number}] (${m.status})${tldrSuffix(m.outcome_tldr)}`);
  }

  const docs: Array<[string, BundleDoc[]]> = [
    ['area', bundle.available_docs],
    ['workspace', bundle.workspace_knowledge],
    ['orbit', bundle.orbit_docs],
  ];
  const docLines = docs.flatMap(([, entries]) =>
    (entries ?? []).map(
      (d) => `  ${d.slug} [${d.scope}] — ${d.when_to_use ?? d.title}`,
    ),
  );
  if (docLines.length > 0) {
    lines.push('Docs (when to use — fetch with `doc <slug>`):', ...docLines);
  }

  if (bundle.siblings.length > 0) {
    lines.push(
      'Sibling intents:',
      ...bundle.siblings.map(
        (s) => `  ${s.name} [${s.number}] (${s.status})${tldrSuffix(s.outcome_tldr)}`,
      ),
    );
  }

  if (bundle.items.length > 0) {
    lines.push(
      'Items:',
      ...bundle.items.map(
        (i) => `  ${i.number} ${i.title} (${i.status})${i.area ? ` [${i.area}]` : ''}`,
      ),
    );
  }

  if (lines.length === 0) return;
  console.log('\nContext bundle:');
  for (const line of lines) console.log(line);
}

/**
 * The `--slim` freshness probe. Prints everything the payload carries — including the
 * freshness pair, which is the reason to run the probe at all: compare it against the
 * pair remembered from the last full fetch, and skip the re-fetch when it is unchanged.
 */
function printIntentSlim(slim: IntentSlimData): void {
  console.log(`Intent: ${slim.name} [${slim.number}]`);
  console.log(`Status: ${slim.status}`);
  // The probe (`formatIntentSlim`, target ~150 tokens) does not carry `outcomes_summary`
  // — that key lives only on the full intent payload (`formatIntent`) — so the probe has
  // no Outcomes line; the TL;DR below is its outcomes signal, printed in full.
  printTldrLine('Outcome TL;DR', slim.outcome_tldr);
  printTldrLine('Design TL;DR', slim.design_tldr);
  printTldrLine('Plan TL;DR', slim.plan_tldr);
  if (slim.areas.length > 0) console.log(`Areas: ${slim.areas.join(', ')}`);
  if (slim.mission) console.log(`Mission: ${slim.mission}`);

  // A JSON object on the wire even when empty ({}); tolerate the [] an empty map
  // degrades to in some serializations rather than crashing the probe.
  const counts = Array.isArray(slim.task_counts) ? {} : slim.task_counts;
  const countParts = Object.entries(counts).map(([status, n]) => `${status} ${n}`);
  console.log(`Tasks: ${countParts.length > 0 ? countParts.join(', ') : 'none'}`);

  console.log(
    `Freshness: updated ${slim.updated_at ?? 'unknown'} · last log ${slim.last_log_id ?? 'none'}`,
  );
}

export async function intentListCommand(options: {
  json: boolean;
  area?: string;
  status?: string;
  /** `--mission MS-xxxxxx`: only the intents of that mission. */
  mission?: string;
  limit?: string;
  /** `--all`: follow `next_cursor` to the end. */
  all?: boolean;
}): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    const page = (cursor?: string) =>
      client.listIntents({
        status: options.status,
        missionId: options.mission,
        limit: options.limit,
        ...(cursor !== undefined ? { cursor } : {}),
      }) as Promise<IntentsResponse>;

    const response = options.all ? await fetchAllPages<IntentData>(page) : await page();

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const intents = response.data ?? [];

    if (intents.length === 0) {
      console.log(formatEmptyLine('intents', response.meta));
      return;
    }

    console.log(`Intents (${intents.length}):\n`);
    console.log(
      formatTable(
        ['Number', 'Name', 'Status', 'Orbit', 'Mission'],
        intents.map((i) => [
          i.display_number,
          i.name,
          i.status,
          i.orbit_id ? 'yes' : '',
          i.mission_id ? 'yes' : '',
        ]),
      ),
    );
    printListMeta(response.meta, intents.length);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function intentShowCommand(
  idOrNumber: string,
  options: {
    json: boolean;
    area?: string;
    /**
     * Commander's `--no-logs` sets this to `false`; `true`/`undefined` is the default
     * (embed the tail). `false` maps to `?logs=0` — the intent without its work-log
     * tail, a measurably smaller payload for TL;DR-vs-body triage.
     */
    logs?: boolean;
    /**
     * Commander's `--no-bundle` sets this to `false`; `true`/`undefined` is the
     * default (embed the context bundle). `false` maps to `?bundle=0` (API 10.1.0).
     */
    bundle?: boolean;
    /**
     * `--slim` (API 10.1.0): fetch the freshness probe instead of the full body.
     * Wins over `--no-logs`/`--no-bundle`, exactly as the provider resolves `slim=1`.
     */
    slim?: boolean;
  },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    if (options.slim) {
      const response = (await client.getIntent(idOrNumber, {
        slim: true,
      })) as IntentSlimResponse;

      if (options.json) {
        console.log(formatOutput(response, true));
        return;
      }

      printIntentSlim(response.data);
      return;
    }

    const response = (await client.getIntent(idOrNumber, {
      logs: options.logs,
      bundle: options.bundle,
    })) as IntentResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printIntentDetail(response.data);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/** One `--log` entry the post-create write could not deliver, and why. */
interface LogWriteFailure {
  index: number;
  type: string;
  error: string;
}

/** Uniform "[status] CODE: message" rendering for a post-create follow-up failure. */
function describeFollowUpError(err: unknown): string {
  return err instanceof OrbitMapAPIError ? `[${err.status}] ${err.code}: ${err.message}` : String(err);
}

export async function intentCreateCommand(
  title: string,
  options: {
    json: boolean;
    area?: string;
    outcome?: string;
    design?: string;
    plan?: string;
    status?: string;
    orbit?: string;
    /**
     * `--areas a,b` — comma-separated slugs or UUIDs, DECLARING the intent's areas at
     * creation (`area_ids[]` on `POST /intents`, same field `intent update` patches).
     * Not to be confused with the global `--area` context flag, or with the create
     * endpoint's `area_id` (workspace-context derivation only).
     */
    areas?: string;
    /**
     * Repeatable `--log <type>:<content>` — written AFTER the create as one
     * `POST /intents/{id}/logs` per entry, in flag order (the create endpoint takes no
     * `logs[]`). A failed entry never rolls back the create: the intent is reported as
     * created and the failed entries are listed, mirroring `--orbit`'s attach step.
     */
    log?: string[];
  },
): Promise<void> {
  let logs: WorkLogEntry[];
  try {
    logs = parseLogFlags(options.log);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
    return;
  }

  const areaIds =
    options.areas === undefined
      ? undefined
      : options.areas
          .split(',')
          .map((ref) => ref.trim())
          .filter((ref) => ref.length > 0);

  if (areaIds !== undefined && areaIds.length === 0) {
    printValidationError(
      '--areas needs at least one area slug or UUID (comma-separated).',
      options.json,
    );
    return;
  }

  if (options.status && !VALID_INTENT_STATUSES.includes(options.status)) {
    printValidationError(
      `Invalid status "${options.status}". Valid: ${VALID_INTENT_STATUSES.join(', ')}`,
      options.json,
    );
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = (await client.createIntent({
      name: title,
      outcome: options.outcome,
      design: options.design,
      plan: options.plan,
      status: options.status,
      area_ids: areaIds,
    })) as IntentResponse;

    // Create endpoint does not accept an orbit — attach in a second call.
    // A failure here must not retry the create.
    let orbitAttachError: string | undefined;
    if (options.orbit) {
      const intentId = response.data?.id;
      if (!intentId) {
        orbitAttachError = 'Intent created but response had no id — orbit not attached.';
      } else {
        try {
          await client.setIntentOrbit(intentId, options.orbit);
        } catch (err) {
          orbitAttachError = describeFollowUpError(err);
        }
      }
    }

    // Work log entries are a second step too (`POST /intents/{id}/logs`, one per entry,
    // in flag order). Every entry is attempted even after one fails, so the report names
    // the complete set of what needs re-running — the created intent is never retried.
    const logFailures: LogWriteFailure[] = [];
    let logsWritten = 0;
    if (logs.length > 0) {
      const intentId = response.data?.id;
      if (!intentId) {
        logs.forEach((entry, index) => {
          logFailures.push({
            index: index + 1,
            type: entry.type,
            error: 'Intent created but response had no id — entry not written.',
          });
        });
      } else {
        for (const [index, entry] of logs.entries()) {
          try {
            await client.logIntentWork(intentId, entry.type, entry.content);
            logsWritten += 1;
          } catch (err) {
            logFailures.push({ index: index + 1, type: entry.type, error: describeFollowUpError(err) });
          }
        }
      }
    }

    const partialFailure = orbitAttachError !== undefined || logFailures.length > 0;

    if (options.json) {
      let payload: Record<string, unknown> = response as unknown as Record<string, unknown>;
      if (orbitAttachError) {
        payload = { ...payload, orbit_attach_failed: true, orbit_attach_error: orbitAttachError };
      }
      if (logFailures.length > 0) {
        payload = { ...payload, log_entries_failed: logFailures };
      }
      console.log(formatOutput(payload, true));
      if (partialFailure) process.exitCode = 1;
      return;
    }

    const d = response.data;
    let msg = `Intent created: ${d.name} [${d.display_number}] (${d.status})`;
    if (areaIds !== undefined) {
      msg += `\nDeclared areas: ${(d.area_ids ?? areaIds).join(', ')}`;
    }
    if (options.orbit && !orbitAttachError) {
      msg += `\nAttached to orbit ${options.orbit}`;
    }
    if (logsWritten > 0) {
      msg += `\nLogged ${logsWritten} work log ${logsWritten === 1 ? 'entry' : 'entries'}.`;
    }
    printSuccess(msg, false);
    if (orbitAttachError) {
      console.error(`Warning: orbit attach failed — ${orbitAttachError}`);
    }
    for (const failure of logFailures) {
      console.error(
        `Warning: work log entry ${failure.index} (${failure.type}) failed — ${failure.error}`,
      );
    }
    if (partialFailure) process.exitCode = 1;
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/**
 * `PATCH /intents/{id}` — fields, and (repeatable `--log`) the work log entries that travel
 * with them.
 *
 * A status change and its entries are ONE request, written in one transaction: the API
 * rejects a transition that carries no entry (422) and writes nothing at all when it does.
 * The CLI does not pre-empt that check — it cannot know whether `--status` actually changes
 * anything without an extra round trip, and re-implementing a server rule is exactly what
 * the cloud adapter must not do. It only makes the rejection actionable (see
 * `describeWorkLogRequirement`).
 */
export async function intentUpdateCommand(
  idOrNumber: string,
  options: {
    json: boolean;
    area?: string;
    title?: string;
    outcome?: string;
    design?: string;
    plan?: string;
    status?: string;
    /**
     * `--roadmap-priority <lane>` — where the intent sits on the roadmap board
     * (API 10.14.0): `parking lot`, `candidate`, `roadmap`, `mission` or `done`.
     */
    roadmapPriority?: string;
    /**
     * `--areas a,b` — comma-separated slugs or UUIDs, DECLARING the intent's areas
     * (API 10.0.0 `area_ids[]`, replacing the declared set). Not to be confused with
     * the global `--area` context flag.
     */
    areas?: string;
    log?: string[];
    /**
     * `--close-with-open-items relocate|cancel|force` — the answer to the server's
     * INTENT_CLOSE_OPEN_ITEMS refusal (API 10.8.0): retry the close carrying what
     * should happen to still-open child items. Validated client-side for a friendly
     * error; meaningful only together with `--status done|cancelled`.
     */
    closeWithOpenItems?: string;
  },
): Promise<void> {
  let logs: WorkLogEntry[];
  try {
    logs = parseLogFlags(options.log);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
    return;
  }

  const areaIds =
    options.areas === undefined
      ? undefined
      : options.areas
          .split(',')
          .map((ref) => ref.trim())
          .filter((ref) => ref.length > 0);

  if (areaIds !== undefined && areaIds.length === 0) {
    printValidationError(
      '--areas needs at least one area slug or UUID (comma-separated).',
      options.json,
    );
    return;
  }

  if (
    options.title === undefined &&
    options.outcome === undefined &&
    options.design === undefined &&
    options.plan === undefined &&
    options.status === undefined &&
    options.roadmapPriority === undefined &&
    areaIds === undefined &&
    logs.length === 0
  ) {
    printValidationError(
      'Provide at least one of --title, --outcome, --design, --plan, --status, ' +
        '--roadmap-priority, --areas, --log.',
      options.json,
    );
    return;
  }

  if (
    options.roadmapPriority !== undefined &&
    !(INTENT_ROADMAP_PRIORITIES as readonly string[]).includes(options.roadmapPriority)
  ) {
    printValidationError(
      `Invalid roadmap priority "${options.roadmapPriority}". Valid: ` +
        `${INTENT_ROADMAP_PRIORITIES.join(', ')}.`,
      options.json,
    );
    return;
  }

  if (options.status && !VALID_INTENT_STATUSES.includes(options.status)) {
    printValidationError(
      `Invalid status "${options.status}". Valid: ${VALID_INTENT_STATUSES.join(', ')}`,
      options.json,
    );
    return;
  }

  if (
    options.closeWithOpenItems !== undefined &&
    !['relocate', 'cancel', 'force'].includes(options.closeWithOpenItems)
  ) {
    printValidationError(
      `Invalid --close-with-open-items "${options.closeWithOpenItems}". Valid: relocate, cancel, force.`,
      options.json,
    );
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = (await client.updateIntent(idOrNumber, {
      name: options.title,
      outcome: options.outcome,
      design: options.design,
      plan: options.plan,
      status: options.status,
      roadmap_priority: options.roadmapPriority,
      close_with_open_items: options.closeWithOpenItems as
        | 'relocate'
        | 'cancel'
        | 'force'
        | undefined,
      area_ids: areaIds,
      // Omitted entirely when empty: a plain field update sends no `logs` key at all.
      logs: logs.length > 0 ? logs : undefined,
    })) as IntentResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const d = response.data;
    // One line: a name must not be able to start a line of its own in this output.
    let msg = `Intent updated: ${String(d.name).replace(/\s+/g, ' ')} [${d.display_number}] (${d.status})`;
    msg += `\n${formatOutcomesLine(d.outcomes_summary)}`;
    if (options.roadmapPriority !== undefined) {
      // Read back from the server answer, not from the flag: the lane the intent ACTUALLY
      // carries is the one the write produced.
      msg += `\nRoadmap priority: ${d.roadmap_priority ?? options.roadmapPriority}`;
    }
    if (areaIds !== undefined) {
      msg += `\nDeclared areas: ${(d.area_ids ?? areaIds).join(', ')}`;
    }
    if (logs.length > 0) {
      msg += `\nLogged ${logs.length} work log ${logs.length === 1 ? 'entry' : 'entries'}.`;
    }
    // The Instructions section, when the server sent one: a blank line, then the
    // server's text byte-for-byte. The `Instructions (` header at column 0 is the
    // marker the emit-instructions hook greps for — never re-wrap or re-word it.
    if (response.instructions) {
      msg += `\n\n${response.instructions.text}`;
    }
    printSuccess(msg, false);
    // Hook health: remember that this output carried a block the relay hook
    // should have picked up, so `context` can compare it with the hook's heartbeat.
    if (response.instructions && extractInstructionsBlock(response.instructions.text) !== null) {
      await recordIntentUpdateWithInstructions();
    }
  } catch (error) {
    printError(
      describeWorkLogRequirement(error, {
        entity: 'intent',
        statusChanged: options.status !== undefined,
        logCount: logs.length,
      }),
      options.json,
    );
    process.exitCode = 1;
  }
}

/**
 * `last_intent_update = { at, caller }` in the CLI state — written only when the text
 * output of `intent update` carried an `Instructions (…)` block, the exact case the relay
 * hook exists for. Never fails the command: losing it only skips one hook check.
 */
async function recordIntentUpdateWithInstructions(now: Date = new Date()): Promise<void> {
  try {
    await patchState({ last_intent_update: { at: now.toISOString(), caller: detectCaller() } });
  } catch {
    // Bookkeeping only.
  }
}

export async function intentLinkCommand(
  idOrNumber: string,
  options: { json: boolean; area?: string; type: string; id: string },
): Promise<void> {
  if (!VALID_ITEM_TYPES.includes(options.type)) {
    printValidationError(
      `Invalid type "${options.type}". Valid: ${VALID_ITEM_TYPES.join(', ')}`,
      options.json,
    );
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = await client.linkIntentItem(idOrNumber, {
      item_type: options.type,
      item_id: options.id,
    });

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Linked ${options.type} ${options.id} to intent ${idOrNumber}.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function intentUnlinkCommand(
  idOrNumber: string,
  options: { json: boolean; area?: string; type: string; id: string },
): Promise<void> {
  if (!VALID_ITEM_TYPES.includes(options.type)) {
    printValidationError(
      `Invalid type "${options.type}". Valid: ${VALID_ITEM_TYPES.join(', ')}`,
      options.json,
    );
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = await client.unlinkIntentItem(idOrNumber, {
      item_type: options.type,
      item_id: options.id,
    });

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Unlinked ${options.type} ${options.id} from intent ${idOrNumber}.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function intentOrbitCommand(
  idOrNumber: string,
  orbitId: string | undefined,
  options: { json: boolean; area?: string; clear?: boolean },
): Promise<void> {
  if (!orbitId && !options.clear) {
    printValidationError('Provide an orbit ID or use --clear to detach.', options.json);
    return;
  }

  if (orbitId && options.clear) {
    printValidationError('Cannot combine an orbit ID with --clear.', options.json);
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = await client.setIntentOrbit(idOrNumber, orbitId ?? null);

    if (options.json) {
      console.log(formatOutput(response ?? { data: { cleared: true } }, true));
      return;
    }

    if (options.clear) {
      printSuccess(`Orbit cleared from intent ${idOrNumber}.`, false);
    } else {
      printSuccess(`Intent ${idOrNumber} set to orbit ${orbitId}.`, false);
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
