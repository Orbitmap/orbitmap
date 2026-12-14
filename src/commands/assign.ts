import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { objectPrefix } from '../id-resolve.js';
import { formatOutput, printError, printSuccess } from '../output.js';

const VALID_OBJECT_TYPES = ['task', 'issue', 'idea', 'intent'] as const;
type AssignObjectType = (typeof VALID_OBJECT_TYPES)[number];

// Prefixed display numbers reveal the object type without an explicit --type. Only the four
// assignable types appear here: `VB-`/`MS-` are recognised as prefixes by `objectPrefix` but
// have no assign endpoint, so they fall through to `null` and a clear error.
const PREFIX_TYPE_MAP: Record<string, AssignObjectType> = {
  TS: 'task',
  IS: 'issue',
  ID: 'idea',
  IN: 'intent',
};

interface AssignTaskResponse {
  data: {
    task_id: string;
    agent_id?: string;
    agent_name?: string;
    user_id?: number;
    user_name?: string;
    assigned: boolean;
  };
}

interface AssignItemResponse {
  data: {
    id: string;
    assigned_agent_id?: string | null;
    assigned_user_id?: number | null;
    assigned: boolean;
  };
}

function detectType(objectId: string, explicit?: string): AssignObjectType | null {
  if (explicit) {
    return VALID_OBJECT_TYPES.includes(explicit as AssignObjectType)
      ? (explicit as AssignObjectType)
      : null;
  }
  // The prefix is read here and deliberately NOT stripped: the adapter owns that, per object
  // type (tasks need a by-number lookup, the other three resolve server-side).
  const prefix = objectPrefix(objectId);
  if (prefix) {
    return PREFIX_TYPE_MAP[prefix] ?? null;
  }
  return 'task';
}

export async function assignCommand(
  objectId: string,
  agentId: string | undefined,
  options: {
    json: boolean;
    area?: string;
    yes?: boolean;
    userId?: string;
    type?: string;
    confirmReassign?: boolean;
  },
): Promise<void> {
  try {
    if (agentId && options.userId) {
      printError('Cannot specify both <agent-id> and --user-id. Use one or the other.', options.json);
      process.exitCode = 1;
      return;
    }

    if (!agentId && !options.userId) {
      printError('Must specify either <agent-id> or --user-id.', options.json);
      process.exitCode = 1;
      return;
    }

    const objectType = detectType(objectId, options.type);
    if (!objectType) {
      printError(
        `Invalid object type. Valid: ${VALID_OBJECT_TYPES.join(', ')}`,
        options.json,
      );
      process.exitCode = 1;
      return;
    }

    if (options.confirmReassign && objectType !== 'task') {
      printError('--confirm-reassign applies to tasks only.', options.json);
      process.exitCode = 1;
      return;
    }

    await confirmWriteTarget('assign', options, 'existing');
    const client = await createAdapter(options.area);

    let assignment: { agent_id: string } | { user_id: number };
    if (options.userId) {
      const userId = Number(options.userId);
      if (!Number.isInteger(userId) || userId <= 0) {
        printError('--user-id must be a positive integer.', options.json);
        process.exitCode = 1;
        return;
      }
      assignment = { user_id: userId };
    } else {
      assignment = { agent_id: agentId! };
    }

    const response = await client.assignItem(objectType, objectId, assignment, {
      confirmReassign: options.confirmReassign,
    });

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    if (objectType === 'task') {
      const d = (response as AssignTaskResponse).data;
      const who = d.user_name ?? d.agent_name ?? d.user_id ?? d.agent_id ?? '';
      printSuccess(`Task assigned to ${who}.`, false);
    } else {
      const d = (response as AssignItemResponse).data;
      const who = d.assigned_user_id ?? d.assigned_agent_id ?? '';
      printSuccess(
        `${objectType[0]!.toUpperCase()}${objectType.slice(1)} ${objectId} assigned to ${who}.`,
        false,
      );
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
