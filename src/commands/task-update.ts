import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { PRIORITIES } from '../enums.js';
import { formatOutput, printError, printSuccess, printValidationError } from '../output.js';

/**
 * `orbitmap task update <ref>` — `PATCH /tasks/{ref}/content`.
 *
 * Carries all six editable fields (`priority`, `estimated_effort` and `branch_name` since
 * API 10.14.0), so an agent can correct a task after creating it without opening the app.
 *
 * The response is FLAT (golden `task-edit-content`): the six fields the provider echoes
 * back plus `updated`. There is no `updated_fields` list on the wire, so the summary line
 * names the fields this invocation SENT.
 */
interface TaskUpdateResponse {
  data?: {
    task_id?: string;
    title?: string | null;
    description?: string | null;
    agent_instructions?: string | null;
    priority?: string | null;
    estimated_effort?: string | null;
    branch_name?: string | null;
    updated?: boolean;
  };
}

export interface TaskUpdateOptions {
  json: boolean;
  area?: string;
  title?: string;
  description?: string;
  agentInstructions?: string;
  priority?: string;
  effort?: string;
  branch?: string;
}

/** Flag → wire field. `--effort` is `estimated_effort` and `--branch` is `branch_name`. */
const FIELDS: ReadonlyArray<{
  option: 'title' | 'description' | 'agentInstructions' | 'priority' | 'effort' | 'branch';
  field: 'title' | 'description' | 'agent_instructions' | 'priority' | 'estimated_effort' | 'branch_name';
  flag: string;
  label: string;
}> = [
  { option: 'title', field: 'title', flag: '--title', label: 'Title' },
  { option: 'description', field: 'description', flag: '--description', label: 'Description' },
  {
    option: 'agentInstructions',
    field: 'agent_instructions',
    flag: '--agent-instructions',
    label: 'Agent Instructions',
  },
  { option: 'priority', field: 'priority', flag: '--priority', label: 'Priority' },
  { option: 'effort', field: 'estimated_effort', flag: '--effort', label: 'Effort' },
  { option: 'branch', field: 'branch_name', flag: '--branch', label: 'Branch' },
];

export async function taskUpdateCommand(
  taskId: string,
  options: TaskUpdateOptions,
): Promise<void> {
  const body: Record<string, string> = {};
  for (const { option, field } of FIELDS) {
    const value = options[option];
    if (value) body[field] = value;
  }

  if (Object.keys(body).length === 0) {
    const flags = FIELDS.map((f) => f.flag);
    const msg = `At least one of ${flags.slice(0, -1).join(', ')} or ${flags.at(-1)} must be provided.`;
    printValidationError(msg, options.json);
    return;
  }

  // The one closed vocabulary in the set — `estimated_effort` and `branch_name` are free
  // text server-side. Values come from `src/enums.ts`; the API stays the authority.
  if (body['priority'] && !(PRIORITIES as readonly string[]).includes(body['priority'])) {
    const msg = `Invalid priority "${body['priority']}". Valid: ${PRIORITIES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('update task content', options, 'existing');
    const client = await createAdapter(options.area);

    // The task reference travels as given: `adapters/cloud.ts` resolves it through
    // `/tasks/by-number/{n}` only because the task PATH parameters need a uuid
    // (`id-resolve.ts`), and nothing here pre-validates or rewrites it.
    const response = (await client.editTaskContent(taskId, body)) as TaskUpdateResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const sent = FIELDS.filter((f) => body[f.field] !== undefined).map((f) => f.field);
    printSuccess(`Task updated (${sent.join(', ')}).`, false);

    const task = response.data;
    if (task) {
      for (const { field, label } of FIELDS) {
        const value = task[field];
        if (value !== undefined && value !== null && value !== '') {
          console.log(`${label}: ${String(value)}`);
        }
      }
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
