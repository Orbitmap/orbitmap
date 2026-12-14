import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { ISSUE_STATUSES, ISSUE_STATUS_TRANSITIONS, formatIssueTransitions } from '../enums.js';
import { formatOutput, printError, printSuccess, formatTable, printValidationError } from '../output.js';
import { printAreaGroups, type RowArea } from '../area-grouping.js';
import { formatWorkLogs, type WorkLogRecord } from '../work-log.js';
import {
  fetchAllPages,
  formatEmptyLine,
  printListMeta,
  type ListEnvelope,
} from '../list-meta.js';

// ── Types ──

interface IssueItem {
  id: string;
  issue_number: string;
  display_number: string;
  title: string;
  severity: string;
  status: string;
  /** API 10.12.0 — on_branch/merged/released, only ever set alongside `resolved`. */
  delivery_status: string | null;
  created_at: string;
  /**
   * The issue's area in workspace-scoped listings. Optional because older servers omit it;
   * `area-grouping.ts` then falls back to the flat table.
   */
  area?: RowArea | null;
}

type IssueListResponse = ListEnvelope<IssueItem>;

interface IssueDetailResponse {
  data: {
    id: string;
    issue_number: string;
    display_number: string;
    title: string;
    description: string;
    severity: string;
    status: string;
    delivery_status: string | null;
    related_task_id: string | null;
    resolved_by_task_id: string | null;
    resolution: string | null;
    created_at: string;
    updated_at: string;
    /** Embedded by the detail endpoint (API 10.12.0), oldest-first. */
    work_logs?: WorkLogRecord[];
  };
}

interface IssueCreateResponse {
  data: {
    id: string;
    issue_number: string;
    display_number: string;
    status: string;
  };
}

interface IssueStatusResponse {
  data: {
    id: string;
    issue_number: string;
    display_number: string;
    status: string;
    delivery_status?: string | null;
    resolution?: string;
  };
}

interface IssueEditContentResponse {
  data: {
    issue_id: string;
    display_number: string;
    title: string;
    description: string;
    severity: string;
    updated: boolean;
  };
}

const VALID_SEVERITIES = ['critical', 'high', 'medium', 'low'];
const VALID_RESOLVE_STATUSES = ['resolved', 'wont_fix', 'duplicate'];
const VALID_ISSUE_STATUSES: readonly string[] = ISSUE_STATUSES;
const RESOLVE_TYPE_STATUSES = ['resolved', 'wont_fix', 'duplicate'];
const VALID_DELIVERY_STATUSES = ['on_branch', 'merged', 'released'];

/** `status` alone, or `status · delivery` once a delivery is set (API 10.12.0). */
function statusWithDelivery(status: string, delivery?: string | null): string {
  return delivery ? `${status} · ${delivery}` : status;
}

// ── Commands ──

export async function issueRegisterCommand(
  options: {
    json: boolean;
    area?: string;
    yes?: boolean;
    /** The positional title. */
    title?: string;
    description: string;
    severity?: string;
    relatedTask?: string;
    intent?: string;
  },
): Promise<void> {
  if (!options.title) {
    printValidationError(
      'An issue title is required: `orbitmap issue register "<title>" --description "…"`.',
      options.json,
    );
    return;
  }

  if (options.severity && !VALID_SEVERITIES.includes(options.severity)) {
    const msg = `Invalid severity "${options.severity}". Valid: ${VALID_SEVERITIES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('register issue', options);
    const client = await createAdapter(options.area);
    const response = (await client.registerIssue({
      title: options.title,
      description: options.description,
      severity: options.severity,
      related_task_id: options.relatedTask,
      intent_id: options.intent,
    })) as IssueCreateResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(
      `Created issue ${response.data.display_number ?? `IS-${response.data.issue_number}`} (${response.data.status}).`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function issueListCommand(
  options: {
    json: boolean;
    /** `--area a,b`: the `area_id` list filter, applied by the adapter. */
    area?: string;
    status?: string;
    severity?: string;
    intent?: string;
    limit?: string;
    /** `--all`: follow `next_cursor` to the end. */
    all?: boolean;
  },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    const page = (cursor?: string) =>
      client.listIssues({
        status: options.status,
        severity: options.severity,
        intentId: options.intent,
        limit: options.limit,
        ...(cursor !== undefined ? { cursor } : {}),
      }) as Promise<IssueListResponse>;

    const response = options.all
      ? await fetchAllPages<IssueItem>(page, (issue) => issue.area?.slug ?? null)
      : await page();

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const issues = response.data ?? [];

    if (issues.length === 0) {
      console.log(formatEmptyLine('issues', response.meta));
      return;
    }

    console.log(`Issues (${issues.length}):\n`);
    const grouped = printAreaGroups(issues, renderIssueTable);
    printListMeta(response.meta, issues.length);
    if (grouped && !response.meta?.applied_filters) {
      console.log('\nNarrow this down with --area <slug>.');
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

function renderIssueTable(issues: IssueItem[]): string {
  return formatTable(
    ['Number', 'Title', 'Severity', 'Status', 'Created'],
    issues.map((i) => [
      i.display_number ?? `IS-${i.issue_number}`,
      i.title,
      i.severity,
      statusWithDelivery(i.status, i.delivery_status),
      i.created_at.replace('T', ' ').replace(/\+.*$/, ''),
    ]),
  );
}

export async function issueShowCommand(
  idOrNumber: string,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    // `/issues/{id_or_number}` takes every reference form — uuid, `IS-xxxxxx` or the bare
    // code — and the server resolves the display number workspace-scoped. No client-side
    // number→uuid translation, and no `by-number` route: that one never existed.
    const response = (await client.getIssue(idOrNumber)) as IssueDetailResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const issue = response.data;
    const displayNum = issue.display_number ?? `IS-${issue.issue_number}`;
    console.log(`Issue: ${issue.title} [${displayNum}]`);
    console.log(`Severity: ${issue.severity}  Status: ${statusWithDelivery(issue.status, issue.delivery_status)}`);
    if (issue.related_task_id) console.log(`Related Task: ${issue.related_task_id}`);
    if (issue.resolved_by_task_id) console.log(`Resolved By Task: ${issue.resolved_by_task_id}`);
    console.log(`\nDescription:\n${issue.description}`);
    if (issue.resolution) {
      console.log(`\nResolution:\n${issue.resolution}`);
    }
    console.log(`\nCreated: ${issue.created_at.replace('T', ' ').replace(/\+.*$/, '')}`);
    console.log(`Updated: ${issue.updated_at.replace('T', ' ').replace(/\+.*$/, '')}`);
    // Embedded by the detail endpoint (API 10.12.0), oldest-first — same renderer `intent
    // show` uses, so the two read as the same kind of narrative.
    const logs = formatWorkLogs(issue.work_logs);
    if (logs) console.log(logs);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/**
 * `issue edit <id-or-number>` → `PATCH /issues/{id_or_number}/content` (API 10.12.0),
 * mirroring `task-edit-content`. Refuses before any request when no field is given, exactly
 * like the task command.
 */
export async function issueEditCommand(
  idOrNumber: string,
  options: {
    json: boolean;
    area?: string;
    title?: string;
    description?: string;
    severity?: string;
  },
): Promise<void> {
  if (!options.title && !options.description && !options.severity) {
    const msg = 'At least one field (title, description, severity) must be provided.';
    printValidationError(msg, options.json);
    return;
  }

  if (options.severity && !VALID_SEVERITIES.includes(options.severity)) {
    const msg = `Invalid severity "${options.severity}". Valid: ${VALID_SEVERITIES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('edit issue content', options, 'existing');
    const client = await createAdapter(options.area);

    const body: { title?: string; description?: string; severity?: string } = {};
    if (options.title) body.title = options.title;
    if (options.description) body.description = options.description;
    if (options.severity) body.severity = options.severity;

    const response = (await client.editIssueContent(idOrNumber, body)) as IssueEditContentResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Issue ${response.data.display_number} content updated.`, false);
    console.log(`\nTitle: ${response.data.title}`);
    if (response.data.description) console.log(`Description: ${response.data.description}`);
    console.log(`Severity: ${response.data.severity}`);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function issueResolveCommand(
  idOrNumber: string,
  options: {
    json: boolean;
    area?: string;
    status: string;
    resolution?: string;
    resolvedTask?: string;
    delivery?: string;
  },
): Promise<void> {
  if (!VALID_RESOLVE_STATUSES.includes(options.status)) {
    const msg = `Invalid resolve status "${options.status}". Valid: ${VALID_RESOLVE_STATUSES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  if ((options.status === 'resolved' || options.status === 'wont_fix') && !options.resolution) {
    const msg = `--resolution is required when status is "${options.status}"`;
    printValidationError(msg, options.json);
    return;
  }

  if (options.delivery && !VALID_DELIVERY_STATUSES.includes(options.delivery)) {
    const msg = `Invalid delivery status "${options.delivery}". Valid: ${VALID_DELIVERY_STATUSES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('resolve issue', options, 'existing');
    const client = await createAdapter(options.area);
    // `resolve` is a thin front for the status route: the API has no `/issues/{id}/resolve`
    // (only `/status`, `/link` and `/assign`), so the payload is mapped onto the status
    // body — `resolved_by_task_id` there is `resolved_task_id` here.
    const statusData: {
      status: string;
      resolution?: string;
      resolved_task_id?: string;
      delivery_status?: string;
    } = { status: options.status };
    if (options.resolution) statusData.resolution = options.resolution;
    if (options.resolvedTask) statusData.resolved_task_id = options.resolvedTask;
    // `delivery_status` (API 10.12.0) is accepted only alongside a resulting status of
    // `resolved` — the server enforces that (422 "delivery_status requires status
    // resolved"), not this command.
    if (options.delivery) statusData.delivery_status = options.delivery;

    const response = (await client.updateIssueStatus(idOrNumber, statusData)) as IssueStatusResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(
      `Issue ${response.data.display_number ?? `IS-${response.data.issue_number}`} marked as ` +
        `${statusWithDelivery(response.data.status, response.data.delivery_status)}.`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function issueStatusCommand(
  idOrNumber: string,
  status: string,
  options: {
    json: boolean;
    area?: string;
    resolution?: string;
    resolvedTask?: string;
    delivery?: string;
  },
): Promise<void> {
  // Only the *value* is checked here. Whether the move is legal depends on the issue's
  // current status, which the server owns (its transition graph, answered as
  // INVALID_TRANSITION) — so instead of implying that any of the six statuses is reachable,
  // show the caller the actual graph and let the server decide.
  if (!VALID_ISSUE_STATUSES.includes(status)) {
    printValidationError(
      `Invalid status "${status}". Allowed transitions:\n${formatIssueTransitions()}`,
      options.json,
      { value: status, allowed_transitions: ISSUE_STATUS_TRANSITIONS },
    );
    return;
  }

  if (RESOLVE_TYPE_STATUSES.includes(status) && status !== 'duplicate' && !options.resolution) {
    const msg = `--resolution is required when status is "${status}"`;
    printValidationError(msg, options.json);
    return;
  }

  if (options.delivery && !VALID_DELIVERY_STATUSES.includes(options.delivery)) {
    const msg = `Invalid delivery status "${options.delivery}". Valid: ${VALID_DELIVERY_STATUSES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('update issue status', options, 'existing');
    const client = await createAdapter(options.area);
    const statusData: {
      status: string;
      resolution?: string;
      resolved_task_id?: string;
      delivery_status?: string;
    } = { status };
    if (options.resolution) statusData.resolution = options.resolution;
    if (options.resolvedTask) statusData.resolved_task_id = options.resolvedTask;
    if (options.delivery) statusData.delivery_status = options.delivery;

    const response = (await client.updateIssueStatus(idOrNumber, statusData)) as IssueStatusResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(
      `Issue ${response.data.display_number ?? `IS-${response.data.issue_number}`} status updated to ` +
        `"${statusWithDelivery(response.data.status, response.data.delivery_status)}".`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
