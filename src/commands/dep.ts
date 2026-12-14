import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printError, printSuccess, printValidationError } from '../output.js';

// ── Types ──

interface DepAddResponse {
  data: {
    task_id: string;
    target_task_id: string;
    type: string;
    note: string | null;
    created: boolean;
  };
}

interface DepRemoveResponse {
  data: {
    task_id: string;
    target_task_id: string;
    type: string;
    removed: boolean;
  };
}

const VALID_DEP_TYPES = ['depends_on', 'related'];

// ── Commands ──

export async function depAddCommand(
  taskId: string,
  targetTaskId: string,
  options: {
    json: boolean;
    area?: string;
    type?: string;
    note?: string;
  },
): Promise<void> {
  const depType = options.type ?? 'depends_on';

  if (!VALID_DEP_TYPES.includes(depType)) {
    const msg = `Invalid dependency type "${depType}". Valid: ${VALID_DEP_TYPES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('add task dependency', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.addTaskDependency(taskId, {
      target_task_id: targetTaskId,
      type: depType,
      note: options.note,
    })) as DepAddResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(
      // The references as typed: the answer carries only UUIDs, which nobody can tell apart.
      `Added ${response.data.type} dependency: ${taskId} → ${targetTaskId}.`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function depRemoveCommand(
  taskId: string,
  targetTaskId: string,
  options: {
    json: boolean;
    area?: string;
    type?: string;
  },
): Promise<void> {
  try {
    await confirmWriteTarget('remove task dependency', options, 'existing');
    const client = await createAdapter(options.area);
    const response = await client.removeTaskDependency(
      taskId,
      targetTaskId,
      options.type,
    ) as DepRemoveResponse | undefined;

    if (options.json) {
      console.log(formatOutput(response ?? { data: { removed: true } }, true));
      return;
    }

    printSuccess(`Removed dependency: ${taskId} → ${targetTaskId}.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
