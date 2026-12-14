import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printError, printSuccess, printValidationError } from '../output.js';

interface CreateResponse {
  data: {
    task_id: string;
    area_id: string;
    title: string;
    status: string;
    priority: string;
    task_number: string;
    display_number: string;
    agent_id: string | null;
    created: boolean;
    /**
     * What the task actually landed under (contract 10.16.0). Read from the row the
     * server wrote, not from the flags we sent — `source` says which of the two it was.
     */
    linked?: {
      intent?: LinkedRef | null;
      mission?: LinkedRef | null;
      orbit?: LinkedRef | null;
    };
    source_issue_linked?: boolean;
    source_issue_number?: string | null;
    source_issue_warning?: string | null;
    _warnings?: string[];
  };
}

interface LinkedRef {
  id: string;
  /** Entity number for intents and missions; orbits carry `slug` instead. */
  number?: string | null;
  slug?: string | null;
  name?: string | null;
  /** `requested` | `inherited_from_intent` | `inherited_from_parent`. */
  source?: string | null;
}

export async function createCommand(
  title: string,
  options: {
    json: boolean;
    area?: string;
    yes?: boolean;
    desc?: string;
    priority?: string;
    status?: string;
    effort?: string;
    agentId?: string;
    branch?: string;
    instructions?: string;
    fromIssue?: string;
    intent?: string;
    mission?: string;
    orbit?: string;
  },
): Promise<void> {
  // Mutually exclusive by design: a task under an intent reaches its
  // mission THROUGH the intent, so the server rejects both together with a 422.
  // Rejecting here — before the write-target prompt and before any request — turns
  // that round trip into an immediate, actionable message.
  if (options.intent && options.mission) {
    printValidationError(
      '--intent and --mission are mutually exclusive — a task under an intent reaches ' +
        'the mission through the intent. Provide only one (or set the mission on the intent).',
      options.json,
    );
    return;
  }

  try {
    await confirmWriteTarget('create task', options);
    const client = await createAdapter(options.area);

    // Every object reference below — the issue, the intent, the mission, the orbit, the
    // agent — travels VERBATIM. `POST /tasks` validates `source_issue_id`, `intent_id`,
    // `mission_id`, `orbit_id` and `agent_id` by shape only and
    // resolves the uuid / display number / bare code / slug server-side,
    // answering 404 ISSUE_NOT_FOUND, INTENT_NOT_FOUND, MISSION_NOT_FOUND, ORBIT_NOT_FOUND
    // or AGENT_NOT_FOUND when the reference is unknown.
    // Resolving any of them here would duplicate server logic and cost an extra round trip
    // (for `--from-issue`, a `GET /issues/{id_or_number}`).
    const response = (await client.createTask({
      title,
      description: options.desc,
      priority: options.priority,
      status: options.status,
      estimated_effort: options.effort,
      agent_id: options.agentId,
      branch_name: options.branch,
      agent_instructions: options.instructions,
      source_issue_id: options.fromIssue,
      intent_id: options.intent,
      mission_id: options.mission,
      orbit_id: options.orbit,
    })) as CreateResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const d = response.data;
    let msg = `Task created: ${d.title} [${d.display_number ?? d.task_number}] (${d.status}, ${d.priority})`;
    // Whether the link happened is the server's answer, not an inference from the flag: when
    // `--from-issue` names an issue outside the target area the task is still created (201)
    // with `source_issue_linked: false` and a warning. Reporting "Linked to issue …" off the
    // flag alone would claim a link that does not exist.
    if (d.source_issue_linked) {
      msg += `\nLinked to issue ${d.source_issue_number ?? options.fromIssue} (now investigating)`;
    }
    // Same principle one step further (contract 10.16.0): report the links the server says
    // it made, not the ones we asked for. Inherited links matter most — an intent lends its
    // orbit and a parent lends all three, so a task can land under things the caller never
    // named. Saying where a link came from is what separates that from a link we requested.
    for (const [kind, ref] of Object.entries(d.linked ?? {})) {
      if (!ref) continue;
      const handle = ref.number ?? ref.slug ?? ref.id;
      const origin = ref.source && ref.source !== 'requested' ? ` — ${ref.source.replace(/_/g, ' ')}` : '';
      msg += `\nUnder ${kind} ${handle}${ref.name ? ` ${ref.name}` : ''}${origin}`;
    }
    if (d.source_issue_warning) {
      msg += `\nWarning: ${d.source_issue_warning}`;
    }
    if (d._warnings?.length) {
      for (const w of d._warnings) {
        msg += `\nWarning: ${w}`;
      }
    }
    printSuccess(msg, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
