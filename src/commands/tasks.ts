import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, formatTable } from '../output.js';
import { groupByArea } from '../area-grouping.js';
import {
  fetchAllPages,
  formatEmptyLine,
  printListMeta,
  type ListEnvelope,
  type ListMeta,
} from '../list-meta.js';

/** The `area` block every row carries since API 9.0.0 (workspace-level rows may be null). */
export interface TaskArea {
  id: string;
  slug: string;
  name: string;
}

export interface TaskItem {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  delivery_status: string | null;
  branch_name: string | null;
  sort_order: number;
  estimated_effort: string | null;
  created_at: string;
  task_number: string;
  display_number: string;
  /**
   * Who holds it. The list spans every assignee since API 9.0.0, so "mine, someone
   * else's, or free" has to be answerable from the row itself.
   */
  agent_id?: string | null;
  assigned_user_id?: string | null;
  intent_id?: string | null;
  mission_id?: string | null;
  /** Absent only in local mode's area-scoped listing — see {@link TaskArea}. */
  area?: TaskArea | null;
}

type TasksResponse = ListEnvelope<TaskItem>;

export interface TasksOptions {
  json: boolean;
  /** `--area a,b`: a LIST FILTER, resolved into `area_id` by the adapter (never the header). */
  area?: string;
  status?: string;
  priority?: string;
  orbit?: string;
  intent?: string;
  mission?: string;
  /** `--agent me|<slug>|<uuid>`. */
  agent?: string;
  unassigned?: boolean;
  limit?: string;
  /** `--all`: follow `next_cursor` to the end and print every row. */
  all?: boolean;
}

/** The API's largest page (`limit` is clamped to it). */
const MAX_PAGE_LIMIT = '100';

export async function tasksCommand(options: TasksOptions): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    const page = (cursor?: string) =>
      client.getTasks({
        status: options.status,
        priority: options.priority,
        orbit: options.orbit,
        intentId: options.intent,
        missionId: options.mission,
        agentId: options.agent,
        unassigned: options.unassigned,
        // `--all` reads to the end: ask for the biggest page, so a long list is a few requests,
        // not one per 30 rows (each request is a network round trip, or a database transaction).
        limit: options.limit ?? (options.all ? MAX_PAGE_LIMIT : undefined),
        ...(cursor !== undefined ? { cursor } : {}),
      }) as Promise<TasksResponse>;

    const response = options.all
      ? await fetchAllPages<TaskItem>(page, (task) => task.area?.slug ?? null)
      : await page();

    // Passed through verbatim, so the per-task `area`, the owner ids and the whole `meta`
    // survive into `--json` — agents group and filter on them.
    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const tasks = response.data ?? [];
    const meta: ListMeta | undefined = response.meta;

    if (tasks.length === 0) {
      // Never a bare "No tasks found.": an empty list must say what it filtered on,
      // or it is indistinguishable from a backlog that simply is not yours.
      console.log(formatEmptyLine('tasks', meta));
      return;
    }

    console.log(`${heading(tasks.length, meta)}\n`);

    const { grouped, groups } = groupByArea(tasks);
    if (!grouped) {
      console.log(renderTable(tasks));
    } else {
      groups.forEach((group, index) => {
        if (index > 0) console.log('');
        console.log(`── ${group.label} (${group.rows.length}) ──`);
        console.log(renderTable(group.rows));
      });
    }

    printListMeta(meta, tasks.length);

    // Local mode (and any API older than 9.0.0) sends no `applied_filters`, so nothing above
    // said how to narrow. There the directory-derived area still IS the narrowing, which is
    // why this line survives — and why it is not printed when the server told the truth
    // itself.
    if (!meta?.applied_filters && grouped) {
      console.log('\nNarrow this down with --area <slug>.');
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/** `Tasks (30 of 143) — workspace my-orbit:` — the count never overstates what is on screen. */
function heading(shown: number, meta: ListMeta | undefined): string {
  const total = meta?.total;
  const count = typeof total === 'number' && total > shown ? `${shown} of ${total}` : `${shown}`;
  const workspace = meta?.workspace?.slug ? ` — workspace ${meta.workspace.slug}` : '';
  return `Tasks (${count})${workspace}:`;
}

export interface TaskAreaGroup {
  label: string;
  slug: string | null;
  tasks: TaskItem[];
}

/**
 * Rows folded into one group per area, in arrival order; area-less rows land in one bucket.
 *
 * The fold itself lives in `area-grouping.ts`, shared with the issue/idea/vibe/document
 * listings that have the same need. This keeps the task-shaped result (`tasks`,
 * not `rows`) that callers and tests already use.
 */
export function groupTasksByArea(tasks: TaskItem[]): TaskAreaGroup[] {
  return groupByArea(tasks).groups.map((group) => ({
    label: group.label,
    slug: group.slug,
    tasks: group.rows,
  }));
}

function renderTable(tasks: TaskItem[]): string {
  const hasDelivery = tasks.some((t) => t.delivery_status);
  const headers = hasDelivery
    ? ['#', 'Title', 'Status', 'Delivery', 'Priority', 'Effort']
    : ['#', 'Title', 'Status', 'Priority', 'Effort'];
  const rows = tasks.map((t) =>
    hasDelivery
      ? [t.display_number ?? t.task_number, t.title, t.status, t.delivery_status ?? '', t.priority, t.estimated_effort ?? '']
      : [t.display_number ?? t.task_number, t.title, t.status, t.priority, t.estimated_effort ?? ''],
  );
  return formatTable(headers, rows);
}
