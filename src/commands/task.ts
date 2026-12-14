import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, formatTable } from '../output.js';
import { workLogWriter } from '../work-log.js';

interface DocEntry {
  id: string;
  title: string;
  slug: string;
  type: string;
  _shared: boolean;
  _workspace?: boolean;
  context?: string | null;
  sections_count?: number;
}

interface TaskDetailResponse {
  data: {
    task: {
      id: string;
      area_id: string;
      orbit_id?: string | null;
      orbit_name?: string | null;
      orbit_slug?: string | null;
      intent_id?: string | null;
      mission_id?: string | null;
      parent_task_id: string | null;
      agent_id: string | null;
      assigned_user_id?: number | null;
      title: string;
      description: string | null;
      status: string;
      priority: string;
      delivery_status: string | null;
      agent_instructions: string | null;
      branch_name: string | null;
      sort_order: number;
      estimated_effort: string | null;
      created_at: string;
      updated_at: string;
      task_number: string;
      display_number: string;
    };
    logs: Array<{
      id: string;
      type: string;
      content: string;
      metadata: Record<string, unknown>;
      created_at: string;
      author_name?: string | null;
      client?: string | null;
    }>;
    subtasks: Array<{
      id: string;
      title: string;
      status: string;
      priority: string;
      sort_order: number;
      /**
       * The provider selects only id/title/status/priority/sort_order for subtasks, so
       * these are absent today and the Number column falls back to the uuid — which every
       * task command accepts. Optional so it upgrades itself once they are served.
       */
      task_number?: string;
      display_number?: string;
    }>;
    area: {
      name: string;
      git_url: string | null;
      default_branch: string;
      agent_instructions_template: string | null;
      workspace?: {
        id: string;
        name: string;
        slug: string;
      } | null;
    };
    available_docs: DocEntry[];
    workspace_knowledge?: DocEntry[];
    orbit_docs?: DocEntry[];
  };
}

function formatDocLine(d: DocEntry): string {
  let line = `${d.title} (${d.type}`;
  if (d.sections_count !== undefined) line += `, ${d.sections_count} sections`;
  line += ')';
  if (d.context) line += ` — ${d.context}`;
  return line;
}

export function printTaskDetail(response: TaskDetailResponse): void {
  const { task, logs, subtasks, area, available_docs, workspace_knowledge, orbit_docs } = response.data;

  const displayNum = task.display_number ?? task.task_number;
  console.log(`Task: ${task.title} [${displayNum}]`);
  console.log(`Status: ${task.status}  Priority: ${task.priority}`);
  if (task.delivery_status) console.log(`Delivery: ${task.delivery_status}`);
  if (task.branch_name) console.log(`Branch: ${task.branch_name}`);
  if (task.estimated_effort) console.log(`Effort: ${task.estimated_effort}`);

  // Show area with optional workspace info
  if (area.workspace) {
    console.log(`Area: ${area.name} (workspace: ${area.workspace.name})`);
  } else {
    console.log(`Area: ${area.name}`);
  }
  if (task.orbit_name) console.log(`Orbit: ${task.orbit_name}`);

  if (task.description) {
    console.log(`\nDescription:\n${task.description}`);
  }

  if (task.agent_instructions) {
    console.log(`\nAgent Instructions:\n${task.agent_instructions}`);
  }

  if (subtasks.length > 0) {
    console.log(`\nSubtasks (${subtasks.length}):`);
    // Not an ordinal `1..n`, which no command accepts — a listed subtask could not be
    // started, logged against or closed without going to `--json` for its id.
    // A subtask IS a task, so its display number works everywhere `TS-` does.
    console.log(
      formatTable(
        ['Number', 'Title', 'Status', 'Priority'],
        subtasks.map((s) => [
          s.display_number ?? (s.task_number ? `TS-${s.task_number}` : s.id),
          s.title,
          s.status,
          s.priority,
        ]),
      ),
    );
  }

  if (logs.length > 0) {
    console.log(`\nLogs (${logs.length}):`);
    for (const log of logs) {
      const ts = log.created_at.replace('T', ' ').replace(/\+.*$/, '');
      console.log(`  [${log.type}] ${ts}${workLogWriter(log)} — ${log.content}`);
    }
  }

  if (available_docs.length > 0) {
    console.log(`\nArea Knowledge (${available_docs.length}):`);
    for (const d of available_docs) {
      console.log(`  - ${formatDocLine(d)}`);
    }
  }

  if (workspace_knowledge && workspace_knowledge.length > 0) {
    console.log(`\nWorkspace Knowledge (${workspace_knowledge.length}):`);
    for (const d of workspace_knowledge) {
      console.log(`  - ${formatDocLine(d)}`);
    }
  }

  if (orbit_docs && orbit_docs.length > 0) {
    console.log(`\nOrbit Docs (${orbit_docs.length}):`);
    for (const d of orbit_docs) {
      console.log(`  - ${formatDocLine(d)}`);
    }
  }
}

export async function taskCommand(
  idOrNumber: string,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    // `getTask` accepts a uuid, `TS-xxxxxx` or the bare code and routes a by-number reference
    // to the by-number endpoint itself — one request either way (see `id-resolve.ts`).
    const response = (await client.getTask(idOrNumber)) as TaskDetailResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printTaskDetail(response);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
