/**
 * `orbitmap start [task]`.
 *
 * With a task reference, that task is started. Without one the CLI does not take "the next
 * task in the queue" as the answer: what an agent should work on comes from the
 * *plan* — the active mission first, then the open intents, and only then raw priority
 * order. One `GET /context` (matching material since 10.0.0: `missions[]`/`intents[]`) plus the
 * task listing is enough to decide, and the choice is always explained, because a pick an
 * agent cannot justify is a pick it cannot argue with.
 */
import { createAdapter } from '../adapters/factory.js';
import type { WorkspaceAdapter } from '../adapters/types.js';
import { askYesNo, canAskUser, confirmWriteTarget } from '../write-target.js';
import { formatOutput, printError } from '../output.js';
import { isErrorCode, OrbitMapAPIError, REASSIGN_CONFIRMATION_REQUIRED } from '../errors.js';
import { fetchAllPages, type ListEnvelope } from '../list-meta.js';
import { printTaskDetail } from './task.js';
import { cleanupCache, resolveDocCache } from '../doc-cache.js';

interface StartResponse {
  data: {
    task: { title: string; task_number: string; [key: string]: unknown };
    available_docs?: Array<{ slug: string; [key: string]: unknown }>;
    workspace_knowledge?: Array<{ slug: string; [key: string]: unknown }>;
    [key: string]: unknown;
  } | null;
  meta?: { message?: string };
  /** Added by {@link selectWork}; absent when the caller named the task. */
  selection?: WorkSelection;
}

/** Why this task, in a shape an agent can branch on as well as print. */
export interface WorkSelection {
  basis: 'mission' | 'intent' | 'priority';
  reason: string;
  task: string;
  area?: string | null;
  mission?: { id?: string; number?: string; name: string } | null;
  intent?: { id?: string; number?: string; name: string } | null;
}

interface CandidateTask {
  title: string;
  task_number: string;
  display_number?: string;
  id?: string;
  status?: string;
  priority?: string;
  intent_id?: string | null;
  mission_id?: string | null;
  /** Who holds it — on every row since API 9.0.0, which is what makes the filter below possible. */
  agent_id?: string | null;
  assigned_user_id?: string | number | null;
  blocked_by?: unknown[];
  area?: { slug: string; name: string } | null;
}

interface ContextEnvelope {
  data?: {
    /** The calling agent — `id` is what tells its own tasks apart from a colleague's. */
    agent?: { id?: string; name?: string; slug?: string; user_id?: number } | null;
    areas?: Array<{ slug: string; name?: string }> | null;
    /** 10.0.0 matching material: the active mission is the one with status 'active'. */
    missions?: Array<{
      id?: string;
      number?: string;
      display_number?: string;
      name: string;
      status?: string;
    }> | null;
    /** 10.0.0 matching material: unfiltered handles — the ladder considers open statuses only. */
    intents?: Array<{
      id?: string;
      number?: string;
      display_number?: string;
      name: string;
      status?: string;
    }> | null;
  };
}

export async function startCommand(
  taskId: string | undefined,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    await confirmWriteTarget('start task', options, 'existing');
    const client = await createAdapter(options.area);

    let selection: WorkSelection | undefined;

    if (!taskId) {
      const outcome = await planWork(client);

      if (outcome.kind === 'selected') {
        selection = outcome.selection;
      } else if (!(await client.getDefaultArea())) {
        // No area resolved anywhere: `POST /tasks/start` is area-scoped, so handing the pick
        // back to the server here could only produce AREA_CONTEXT_REQUIRED — the very error
        // this command must not produce at the workspace root. Either we know
        // why nothing is startable and say so, or the lookup itself failed and that error is
        // the honest answer.
        if (outcome.kind === 'lookup-failed') throw outcome.error;
        reportNothingToStart(outcome, options.json);
        return;
      }
      // With an area in hand the server fallback applies: let the server auto-pick
      // (it knows about assignment and rule 8), including its own "nothing todo" message.
    }

    const response = (await startWithConfirmation(
      client,
      taskId ?? selection?.task,
      options.json,
    )) as StartResponse;
    if (selection) response.selection = selection;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    if (response.data === null) {
      console.log(response.meta?.message ?? 'No todo tasks available.');
      return;
    }

    if (selection) console.log(`Why this task: ${selection.reason}\n`);

    console.log('Task started!\n');
    printTaskDetail({ data: response.data } as unknown as Parameters<typeof printTaskDetail>[0]);

    // Auto-cleanup cached docs silently
    try {
      const slugs = [
        ...(response.data.available_docs ?? []).map((d) => d.slug),
        ...(response.data.workspace_knowledge ?? []).map((d) => d.slug),
      ];
      if (slugs.length > 0) {
        cleanupCache(slugs, await resolveDocCache({ area: options.area }));
      }
    } catch {
      // Don't block task start on cache errors
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/**
 * The tasks this agent may auto-pick: its own, or nobody's.
 *
 * Falls back to the whole list when the caller's identity is unknown (an older `/context`, a
 * stub adapter): narrowing on a guess would hide work, and the server refuses a foreign task
 * anyway.
 */
function ownWork(
  candidates: CandidateTask[],
  agentId: string | undefined,
  userId?: number,
): CandidateTask[] {
  if (!agentId) return candidates;

  // `== null` covers both "explicitly unassigned" and "this payload predates 9.0.0 and
  // carries no ownership fields at all" — the latter keeps every task eligible.
  // A person acting (`/context` agent block carries `user_id`, a Postgres workspace) also
  // owns the tasks assigned to them.
  return candidates.filter(
    (task) =>
      task.agent_id === agentId ||
      (userId !== undefined && Number(task.assigned_user_id) === userId) ||
      (task.agent_id == null && task.assigned_user_id == null),
  );
}

/**
 * Start the task, and if the API answers 409 `REASSIGN_CONFIRMATION_REQUIRED` (or 403
 * `TASK_NOT_OWNED` for a task named explicitly), put the question to the USER and only then
 * retry with `confirm_reassign=true`.
 *
 * The flag is never sent unprompted. The whole point of the server's 409 is that taking work
 * off a colleague is a decision a person makes — an agent that auto-confirms turns the rule
 * into theatre. With no terminal to ask in (`--json`, a pipeline, `ORBITMAP_YES` is
 * deliberately NOT honoured here) the error is re-thrown untouched, carrying the server's own
 * suggestion, so the caller can ask its own user and re-run.
 */
async function startWithConfirmation(
  client: WorkspaceAdapter,
  taskRef: string | undefined,
  jsonMode: boolean,
): Promise<unknown> {
  try {
    return await client.startTask(taskRef);
  } catch (error) {
    const takeover = reassignQuestion(error, taskRef);
    if (!takeover) throw error;

    if (jsonMode || !canAskUser()) throw error;

    console.error(`[orbitmap] ${takeover.question}`);
    const confirmed = await askYesNo('[orbitmap] Reassign it to you and start it? [y/N] ');
    if (!confirmed) throw error;

    return await client.startTask(takeover.taskRef, { confirmReassign: true });
  }
}

/** The owner block the 409 carries. */
interface CurrentOwner {
  name?: string;
  slug?: string;
  agent_id?: string;
}

/**
 * The question to ask about a refused start, or `undefined` when the error is something else.
 *
 * The 409 names the task, its title and its current owner precisely so a client can put the
 * question verbatim; `OrbitMapAPIError.fromResponse` keeps those top-level `error` fields in
 * `details`.
 */
export function reassignQuestion(
  error: unknown,
  taskRef: string | undefined,
): { question: string; taskRef: string } | undefined {
  if (!(error instanceof OrbitMapAPIError)) return undefined;

  const details = (error.details ?? {}) as Record<string, unknown>;

  if (isErrorCode(error.code, REASSIGN_CONFIRMATION_REQUIRED)) {
    const owner = (details['current_owner'] ?? {}) as CurrentOwner;
    const number = typeof details['task_number'] === 'string' ? details['task_number'] : taskRef;
    const title = typeof details['task_title'] === 'string' ? ` "${details['task_title']}"` : '';
    const held = owner.name ?? owner.slug ?? 'another agent';
    const ref = typeof number === 'string' ? number : undefined;
    if (!ref) return undefined;

    return {
      taskRef: ref,
      question: `The next task is ${ref}${title}, currently assigned to ${held}.`,
    };
  }

  // A task named explicitly on the command line: same decision, no owner in the payload.
  if (error.code === 'TASK_NOT_OWNED' && taskRef) {
    return {
      taskRef,
      question: `${taskRef} is held by someone else.`,
    };
  }

  return undefined;
}

/** What `orbitmap start` (with no argument) concluded before touching anything. */
export type WorkOutcome =
  | { kind: 'selected'; selection: WorkSelection }
  /** Nothing startable — with everything needed to say where we looked. */
  | {
      kind: 'nothing';
      workspace: string | null;
      areas: string[];
      scope: string;
      /** Startable work that exists but belongs to somebody else. */
      heldByOthers: number;
    }
  /** The lookups themselves failed; the caller decides whether that is fatal. */
  | { kind: 'lookup-failed'; error: unknown };

/**
 * Decide what to work on, plan first: active mission → open intent → priority order.
 *
 * Reads only (`GET /tasks` + `GET /context`), so a caller may discard the answer. Both calls
 * are made with whatever scope the adapter resolved — at the workspace root that is the
 * workspace-wide listing, which is exactly the pool this command should be choosing from.
 */
export async function planWork(client: WorkspaceAdapter): Promise<WorkOutcome> {
  let candidates: CandidateTask[];
  let context: NonNullable<ContextEnvelope['data']>;
  let workspace: string | null = null;

  try {
    const [tasks, ctx] = await Promise.all([
      // EVERY page, not the first one. Lists are paged since API 9.0.0 and ordered by AREA
      // first, so a single 30-row page would hide every task of a late-alphabet area — and
      // the whole point of this function is to compare candidates across the workspace. The
      // page size is the cap, so a normal workspace still costs one request.
      client.listStartCandidates
        ? (client.listStartCandidates() as Promise<ListEnvelope<CandidateTask>>)
        : fetchAllPages<CandidateTask>((cursor) =>
            client.getTasks({
              status: 'todo',
              limit: 100,
              ...(cursor !== undefined ? { cursor } : {}),
            }) as Promise<ListEnvelope<CandidateTask>>,
          ),
      client.getContext() as Promise<ContextEnvelope>,
    ]);
    candidates = tasks.data ?? [];
    context = ctx.data ?? {};
    workspace = tasks.meta?.workspace?.slug ?? null;
  } catch (error) {
    return { kind: 'lookup-failed', error };
  }

  // GET /tasks spans every assignee since API 9.0.0, so the listing this picks from
  // contains other agents' work. Auto-pick takes only what is UNASSIGNED or already this
  // agent's — the same rule POST /tasks/start applies server-side. Without it `orbitmap
  // start` would silently grab a colleague's task, or (more likely) pick one and then die on
  // 403 TASK_NOT_OWNED. When the ONLY remaining work is someone else's the server says so
  // with a 409 and the user is asked; see `askToTakeOver`.
  const mine = ownWork(candidates, context.agent?.id, context.agent?.user_id);

  // A task whose dependencies are unmet cannot be worked on — it would only get in front of
  // one that can. Kept as a fallback so a fully blocked backlog still yields a choice.
  const ready = mine.filter((task) => (task.blocked_by ?? []).length === 0);
  const pool = ready.length > 0 ? ready : mine;

  if (pool.length === 0) {
    const areas = [
      ...new Set([
        ...(context.areas ?? []).map((area) => area.slug),
        ...candidates.map((task) => task.area?.slug).filter((slug): slug is string => !!slug),
      ]),
    ];
    return {
      kind: 'nothing',
      workspace,
      areas,
      scope: workspace ? 'workspace' : 'area',
      heldByOthers: candidates.length - mine.length,
    };
  }

  // 10.0.0: the payload carries missions[] (active + closed + upcoming) and an
  // UNFILTERED intents[] union. The ladder's semantics are unchanged — active
  // mission first, then open intents — so filter here rather than trust shape.
  const mission = (context.missions ?? []).find((m) => m.status === 'active') ?? null;
  if (mission) {
    const number = mission.number ?? mission.display_number;
    const match = pool.find((task) => matches(task.mission_id, mission.id, number));
    if (match) {
      return selected(match, 'mission', {
        mission: { id: mission.id, number, name: mission.name },
      });
    }
  }

  // in_review intents stay open for auto-pick: review-fix tasks live under them.
  const OPEN_INTENT = new Set(['new', 'design', 'plan', 'build', 'in_review']);
  for (const intent of context.intents ?? []) {
    if (intent.status && !OPEN_INTENT.has(intent.status)) continue;
    const number = intent.number ?? intent.display_number;
    const match = pool.find((task) => matches(task.intent_id, intent.id, number));
    if (match) {
      return selected(match, 'intent', {
        intent: { id: intent.id, number, name: intent.name },
      });
    }
  }

  // Nothing planned matches: the listing is already in the server's priority order, so its
  // head *is* "the next task in the queue" — said out loud rather than implied.
  return selected(pool[0]!, 'priority', {});
}

function selected(
  task: CandidateTask,
  basis: WorkSelection['basis'],
  links: Pick<WorkSelection, 'mission' | 'intent'>,
): WorkOutcome {
  return { kind: 'selected', selection: describe(task, basis, links) };
}

/**
 * "Nothing to start", said where the search actually happened.
 *
 * Not the server's area-scoped "No todo tasks available", which at the workspace root
 * would name a scope the command had not even searched.
 */
function reportNothingToStart(
  outcome: Extract<WorkOutcome, { kind: 'nothing' }>,
  jsonMode: boolean,
): void {
  const where = outcome.workspace ? `workspace \`${outcome.workspace}\`` : 'this workspace';
  const areas =
    outcome.areas.length > 0
      ? ` Areas searched: ${outcome.areas.join(', ')}.`
      : '';
  // "Nothing to start" and "everything left is someone else's" are different answers, and
  // conflating them would hide work that exists but is not the caller's.
  const held =
    outcome.heldByOthers > 0
      ? ` ${outcome.heldByOthers} todo task(s) there are assigned to other agents — ` +
        '`orbitmap tasks` shows them, and `orbitmap start <TS-…>` will ask before taking one.'
      : '';
  const message =
    `No startable work in ${where}: no task with status \`todo\` is available to you ` +
    `across its areas.${areas}${held} Run \`orbitmap tasks\` to see everything, or name a ` +
    'task explicitly with `orbitmap start <TS-…>`.';

  if (jsonMode) {
    console.log(
      formatOutput(
        {
          data: null,
          meta: {
            message,
            scope: 'workspace',
            workspace: outcome.workspace,
            areas_searched: outcome.areas,
            held_by_others: outcome.heldByOthers,
          },
        },
        true,
      ),
    );
    return;
  }

  console.log(message);
}

function matches(
  value: string | null | undefined,
  ...accepted: Array<string | undefined>
): boolean {
  if (!value) return false;
  return accepted.some((candidate) => candidate !== undefined && candidate === value);
}

function describe(
  task: CandidateTask,
  basis: WorkSelection['basis'],
  links: Pick<WorkSelection, 'mission' | 'intent'>,
): WorkSelection {
  const ref = task.display_number ?? task.task_number;
  const where = task.area ? ` [${task.area.slug}]` : '';
  const label = `${ref}${where} "${task.title}"`;

  const reason =
    basis === 'mission'
      ? `${label} — it belongs to the active mission ${describeLink(links.mission)}.`
      : basis === 'intent'
        ? `${label} — it belongs to the open intent ${describeLink(links.intent)}; ` +
          'no task of the active mission was available.'
        : `${label} — no task of the active mission or of an open intent was available, ` +
          `so the next one in priority order was taken (priority: ${task.priority ?? 'n/a'}).`;

  return {
    basis,
    reason,
    task: ref,
    area: task.area?.slug ?? null,
    mission: links.mission ?? null,
    intent: links.intent ?? null,
  };
}

function describeLink(link?: { number?: string; name: string } | null): string {
  if (!link) return '(unknown)';
  return link.number ? `${link.number} "${link.name}"` : `"${link.name}"`;
}
