import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printError, printSuccess } from '../output.js';

interface SubtaskResponse {
  data: {
    parent_task_id: string;
    created_subtasks: Array<{
      id: string;
      title: string;
      status: string;
      agent_id: string;
      sort_order: number;
      /** Served since contract 10.13.0; older servers omit it. */
      task_number?: string;
      display_number?: string;
    }>;
  };
}

export async function subtaskCommand(
  parentId: string,
  title: string,
  options: {
    json: boolean;
    area?: string;
    yes?: boolean;
    desc?: string;
    priority?: string;
    effort?: string;
  },
): Promise<void> {
  try {
    await confirmWriteTarget('split task', options);
    const client = await createAdapter(options.area);
    const response = (await client.createSubtasks(parentId, [
      {
        title,
        description: options.desc,
        priority: options.priority,
        estimated_effort: options.effort,
      },
    ])) as SubtaskResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    // The title and the status alone would leave the thing just created unaddressable by
    // any command. `created_subtasks` carries no `display_number`
    // — neither provider-side nor in LocalAdapter — so this falls back to the uuid, which
    // every task command accepts. Prefer the display number the moment it is served.
    const sub = response.data.created_subtasks[0]!;
    const ref = sub.display_number ?? (sub.task_number ? `TS-${sub.task_number}` : sub.id);
    printSuccess(`Task created: ${sub.title} [${ref}] (${sub.status})`, false);
    console.log('  In the same intent as the task it was split from, which now waits for it.');
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
