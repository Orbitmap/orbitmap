import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printError, printSuccess, printValidationError } from '../output.js';

export const VALID_STATUSES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'review_changes',
  'done',
  'blocked',
  'cancelled',
];

const VALID_DELIVERY_STATUSES = ['on_branch', 'merged', 'released'];

interface StatusResponse {
  data: {
    task_id: string;
    status: string;
    delivery_status: string | null;
    updated: boolean;
  };
  /**
   * Server-composed agent instructions (API 10.8.0), a top-level sibling of `data` —
   * present only when the server has something to say (today: a task moving into
   * `in_review`/`done` with close-out gaps, rule `task_close_check`). `text` arrives
   * fully rendered — `Instructions (…):` header at column 0, body indented two spaces
   * — and must be emitted verbatim: the PostToolUse hook lifts those exact bytes from
   * stdout, so the CLI never rewords or re-indents them.
   */
  instructions?: { rule: string; text: string };
}

export async function statusCommand(
  taskId: string,
  status: string,
  options: { json: boolean; area?: string; yes?: boolean; delivery?: string; force?: boolean },
): Promise<void> {
  if (!VALID_STATUSES.includes(status)) {
    const msg = `Invalid status "${status}". Valid: ${VALID_STATUSES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  if (options.delivery && !VALID_DELIVERY_STATUSES.includes(options.delivery)) {
    const msg = `Invalid delivery status "${options.delivery}". Valid: ${VALID_DELIVERY_STATUSES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('update task status', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.updateTaskStatus(
      taskId,
      status,
      options.delivery,
      options.force,
    )) as StatusResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    let msg = `Status updated to "${response.data.status}".`;
    if (response.data.delivery_status) {
      msg += ` Delivery: ${response.data.delivery_status}.`;
    }
    // The Instructions section, when the server sent one: a blank line, then the
    // server's text byte-for-byte. The `Instructions (` header at column 0 is the
    // marker the emit-instructions hook greps for — never re-wrap or re-word it.
    if (response.instructions) {
      msg += `\n\n${response.instructions.text}`;
    }
    printSuccess(msg, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
