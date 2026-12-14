import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, printSuccess, formatTable, printValidationError } from '../output.js';
import {
  describeWorkLogRequirement,
  formatWorkLogs,
  parseLogFlags,
  type WorkLogEntry,
  type WorkLogRecord,
} from '../work-log.js';
import {
  fetchAllPages,
  formatEmptyLine,
  printListMeta,
  type ListEnvelope,
} from '../list-meta.js';

export const VALID_LIFECYCLE_STATUSES = ['active', 'completed', 'cancelled'];
const VALID_ITEM_TYPES = ['task', 'issue', 'idea', 'intent'];

/** One linked work item of `mission show` (`data.items.*`). */
interface MissionItem {
  type: string;
  id: string;
  display_number: string;
  title: string;
  status: string;
  linked_via?: string;
}

/** The four link buckets `mission show` groups items into. */
interface MissionItems {
  intents?: MissionItem[];
  tasks?: MissionItem[];
  issues?: MissionItem[];
  ideas?: MissionItem[];
}

interface MissionData {
  id: string;
  mission_number: string;
  display_number: string;
  name: string;
  description: string | null;
  outcome: string | null;
  status: string;
  workspace_id: string;
  start_date: string | null;
  end_date: string | null;
  created_by: { type: string; id: string; name: string } | null;
  created_at: string;
  updated_at: string;
  /** Linked intents/tasks/issues/ideas; absent when the backend does not aggregate them. */
  items?: MissionItems;
  items_count?: number;
  /** Embedded by `GET /missions/{id}` only — absent from list responses. */
  work_logs?: WorkLogRecord[];
}

type MissionsResponse = ListEnvelope<MissionData>;

interface MissionResponse {
  data: MissionData;
}

function printMissionDetail(mission: MissionData): void {
  console.log(`Mission: ${mission.name} [${mission.display_number}]`);
  console.log(`Status: ${mission.status}`);
  if (mission.start_date) console.log(`Start: ${mission.start_date}`);
  if (mission.end_date) console.log(`End: ${mission.end_date}`);
  if (mission.created_by) console.log(`Created by: ${mission.created_by.name} (${mission.created_by.type})`);
  if (mission.description) console.log(`\nDescription:\n${mission.description}`);
  if (mission.outcome) console.log(`\nOutcome:\n${mission.outcome}`);
  printMissionItems(mission);
  // Embedded by the detail endpoint only. Printed last so the narrative of what
  // has happened reads after the mission's own framing and its linked items.
  const logs = formatWorkLogs(mission.work_logs);
  if (logs) console.log(logs);
}

/**
 * Render the linked items of `mission show`. The block is skipped entirely when the
 * response carries no `items` (the cloud envelope today), so backends that do not
 * aggregate print the header-only output.
 */
function printMissionItems(mission: MissionData): void {
  const groups = mission.items;
  if (!groups) return;

  const rows = [
    ...(groups.intents ?? []),
    ...(groups.tasks ?? []),
    ...(groups.issues ?? []),
    ...(groups.ideas ?? []),
  ];

  const count = mission.items_count ?? rows.length;

  if (rows.length === 0) {
    console.log(`\nItems (0): none linked yet.`);
    return;
  }

  console.log(`\nItems (${count}):\n`);
  console.log(
    formatTable(
      ['Type', 'Number', 'Title', 'Status', 'Linked via'],
      rows.map((item) => [
        item.type,
        item.display_number,
        item.title,
        item.status,
        item.linked_via ?? '',
      ]),
    ),
  );
}

export async function missionListCommand(options: {
  json: boolean;
  area?: string;
  status?: string;
  limit?: string;
  /** `--all`: follow `next_cursor` to the end. */
  all?: boolean;
}): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    const page = (cursor?: string) =>
      client.listMissions({
        status: options.status,
        limit: options.limit,
        ...(cursor !== undefined ? { cursor } : {}),
      }) as Promise<MissionsResponse>;

    const response = options.all ? await fetchAllPages<MissionData>(page) : await page();

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const missions = response.data ?? [];

    if (missions.length === 0) {
      console.log(formatEmptyLine('missions', response.meta));
      return;
    }

    console.log(`Missions (${missions.length}):\n`);
    console.log(
      formatTable(
        ['Number', 'Name', 'Status', 'Start', 'End'],
        missions.map((m) => [
          m.display_number,
          m.name,
          m.status,
          m.start_date ?? '',
          m.end_date ?? '',
        ]),
      ),
    );
    printListMeta(response.meta, missions.length);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function missionShowCommand(
  idOrNumber: string,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const response = (await client.getMission(idOrNumber)) as MissionResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printMissionDetail(response.data);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function missionCreateCommand(
  title: string,
  options: {
    json: boolean;
    area?: string;
    desc?: string;
    outcome?: string;
    endDate?: string;
  },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const response = (await client.createMission({
      name: title,
      description: options.desc,
      outcome: options.outcome,
      end_date: options.endDate,
    })) as MissionResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const d = response.data;
    printSuccess(`Mission created: ${d.name} [${d.display_number}] (${d.status})`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/** `PATCH /missions/{id}` — fields, plus any work log entries given with repeatable `--log`. */
export async function missionUpdateCommand(
  idOrNumber: string,
  options: {
    json: boolean;
    area?: string;
    title?: string;
    desc?: string;
    outcome?: string;
    endDate?: string;
    log?: string[];
  },
): Promise<void> {
  let logs: WorkLogEntry[];
  try {
    logs = parseLogFlags(options.log);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
    return;
  }

  if (
    options.title === undefined &&
    options.desc === undefined &&
    options.outcome === undefined &&
    options.endDate === undefined &&
    logs.length === 0
  ) {
    printValidationError(
      'Provide at least one of --title, --desc, --outcome, --end-date, --log.',
      options.json,
    );
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = (await client.updateMission(idOrNumber, {
      name: options.title,
      description: options.desc,
      outcome: options.outcome,
      end_date: options.endDate,
      logs: logs.length > 0 ? logs : undefined,
    })) as MissionResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const d = response.data;
    let msg = `Mission updated: ${d.name} [${d.display_number}] (${d.status})`;
    if (logs.length > 0) {
      msg += `\nLogged ${logs.length} work log ${logs.length === 1 ? 'entry' : 'entries'}.`;
    }
    printSuccess(msg, false);
  } catch (error) {
    printError(
      describeWorkLogRequirement(error, {
        entity: 'mission',
        statusChanged: false,
        logCount: logs.length,
      }),
      options.json,
    );
    process.exitCode = 1;
  }
}

/**
 * `PATCH /missions/{id}/status` — the mission's gate, and therefore the route the
 * "a transition carries at least one work log entry" rule (422) actually guards: a mission's
 * status does not travel on `PATCH /missions/{id}` at all, it has its own endpoint.
 */
export async function missionStatusCommand(
  idOrNumber: string,
  status: string,
  options: { json: boolean; area?: string; moveTo?: string; log?: string[] },
): Promise<void> {
  let logs: WorkLogEntry[];
  try {
    logs = parseLogFlags(options.log);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
    return;
  }

  if (!VALID_LIFECYCLE_STATUSES.includes(status)) {
    printValidationError(
      `Invalid status "${status}". Valid: ${VALID_LIFECYCLE_STATUSES.join(', ')}`,
      options.json,
    );
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = (await client.setMissionStatus(idOrNumber, {
      status,
      move_target_mission_id: options.moveTo,
      logs: logs.length > 0 ? logs : undefined,
    })) as MissionResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const d = response.data;
    let msg = `Mission ${d.display_number ?? idOrNumber} status set to ${status}.`;
    if (logs.length > 0) {
      msg += `\nLogged ${logs.length} work log ${logs.length === 1 ? 'entry' : 'entries'}.`;
    }
    printSuccess(msg, false);
  } catch (error) {
    printError(
      describeWorkLogRequirement(error, {
        entity: 'mission',
        statusChanged: true,
        logCount: logs.length,
      }),
      options.json,
    );
    process.exitCode = 1;
  }
}

export async function missionLinkCommand(
  idOrNumber: string,
  options: { json: boolean; area?: string; type: string; id: string },
): Promise<void> {
  if (!VALID_ITEM_TYPES.includes(options.type)) {
    printValidationError(
      `Invalid type "${options.type}". Valid: ${VALID_ITEM_TYPES.join(', ')}`,
      options.json,
    );
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = await client.linkMissionItem(idOrNumber, {
      item_type: options.type,
      item_id: options.id,
    });

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Linked ${options.type} ${options.id} to mission ${idOrNumber}.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function missionUnlinkCommand(
  idOrNumber: string,
  options: { json: boolean; area?: string; type: string; id: string },
): Promise<void> {
  if (!VALID_ITEM_TYPES.includes(options.type)) {
    printValidationError(
      `Invalid type "${options.type}". Valid: ${VALID_ITEM_TYPES.join(', ')}`,
      options.json,
    );
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = await client.unlinkMissionItem(idOrNumber, {
      item_type: options.type,
      item_id: options.id,
    });

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Unlinked ${options.type} ${options.id} from mission ${idOrNumber}.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
