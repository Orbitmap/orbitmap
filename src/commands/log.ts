import { createAdapter } from '../adapters/factory.js';
import type { WorkspaceAdapter } from '../adapters/types.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printError, printSuccess, printValidationError } from '../output.js';
import { assertWorkLogType, resolveWorkLogTarget, type WorkLogTarget } from '../work-log.js';

/**
 * `POST /{tasks|intents|missions|issues}/{id}/logs`. The four responses differ only in which
 * target id they echo back; the command reads neither — only `type`, for the confirmation
 * line — so the id fields are optional here rather than four separate interfaces.
 */
interface LogResponse {
  data: {
    log_id: string;
    task_id?: string;
    intent_id?: string;
    mission_id?: string;
    issue_id?: string;
    type: string;
    logged: boolean;
  };
}

/**
 * Target → the adapter method that writes it. A lookup rather than a `switch` so the four
 * targets stay visibly parallel, and so adding a fifth is a one-line change here plus the
 * adapter method itself.
 */
const WRITERS: Record<
  WorkLogTarget,
  (
    client: WorkspaceAdapter,
    ref: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ) => Promise<unknown>
> = {
  task: (client, ref, type, content, metadata) => client.logWork(ref, type, content, metadata),
  intent: (client, ref, type, content, metadata) =>
    client.logIntentWork(ref, type, content, metadata),
  mission: (client, ref, type, content, metadata) =>
    client.logMissionWork(ref, type, content, metadata),
  issue: (client, ref, type, content, metadata) =>
    client.logIssueWork(ref, type, content, metadata),
};

/**
 * Write ONE work log entry against a task, an intent, a mission or an issue.
 *
 * The target follows from the reference itself (`TS-` / `IN-` / `MS-` / `IS-`), so an agent
 * holding a display number needs to know nothing else. A bare uuid or bare code still means
 * a **task** unless `--target` says otherwise; see
 * `work-log.ts` for the dispatch rules. The reference is never rewritten: `/intents`,
 * `/missions` and `/issues` resolve display numbers server-side, and `/tasks` resolution
 * stays inside the adapter.
 */
export async function logCommand(
  ref: string,
  message: string,
  options: {
    json: boolean;
    area?: string;
    yes?: boolean;
    /** Defaults to `note` — the same default Commander registers and the API applies. */
    type?: string;
    meta?: string;
    target?: string;
  },
): Promise<void> {
  const type = options.type ?? 'note';

  let target: WorkLogTarget;
  try {
    assertWorkLogType(type);
    target = resolveWorkLogTarget(ref, options.target);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
    return;
  }

  let metadata: Record<string, unknown> | undefined;
  if (options.meta) {
    try {
      metadata = JSON.parse(options.meta);
    } catch {
      const msg = 'Invalid JSON in --meta option';
      printValidationError(msg, options.json);
      return;
    }
  }

  try {
    await confirmWriteTarget('log work', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await WRITERS[target](
      client,
      ref,
      type,
      message,
      metadata,
    )) as LogResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Logged ${response.data.type} on ${target} ${ref}.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
