import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError } from '../output.js';

interface AreaItem {
  id: string;
  name: string;
  slug: string;
}

interface AreasResponse {
  data: AreaItem[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface OverviewResponse {
  data: {
    area: {
      id: string;
      name: string;
      description: string | null;
      git_url: string | null;
      default_branch: string;
    };
    task_stats: {
      backlog: number;
      todo: number;
      in_progress: number;
      in_review: number;
      review_changes: number;
      done: number;
      blocked: number;
      cancelled: number;
      total: number;
    };
  };
}

export async function overviewCommand(
  areaId: string | undefined,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    // Fall back to the adapter's resolved area (works in both modes: cloud mode
    // resolves it from auth/config, local mode from the workspace).
    const resolvedAreaId = areaId || options.area || (await client.getDefaultArea());

    if (!resolvedAreaId) {
      console.error('Error: Area ID is required. Use: orbitmap overview <area-id> or configure a default area.');
      process.exitCode = 1;
      return;
    }

    // Resolve slug to UUID if needed
    let areaUuid = resolvedAreaId;
    if (!UUID_RE.test(resolvedAreaId)) {
      const areas = (await client.getAreas()) as AreasResponse;
      const found = areas.data.find((a) => a.slug === resolvedAreaId);
      if (!found) {
        console.error(`Error: Area with slug "${resolvedAreaId}" not found.`);
        process.exitCode = 1;
        return;
      }
      areaUuid = found.id;
    }

    const response = (await client.getAreaOverview(areaUuid)) as OverviewResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const { area, task_stats: stats } = response.data;

    console.log(`Area:    ${area.name}`);
    if (area.description) console.log(`Desc:    ${area.description}`);
    if (area.git_url) console.log(`Git:     ${area.git_url}`);
    console.log(`Branch:  ${area.default_branch}`);

    console.log(`\nTask Statistics (${stats.total} total):`);
    console.log(`  Backlog:        ${stats.backlog}`);
    console.log(`  Todo:           ${stats.todo}`);
    console.log(`  In Progress:    ${stats.in_progress}`);
    console.log(`  In Review:      ${stats.in_review}`);
    console.log(`  Review Changes: ${stats.review_changes}`);
    console.log(`  Done:           ${stats.done}`);
    console.log(`  Blocked:        ${stats.blocked}`);
    console.log(`  Cancelled:      ${stats.cancelled ?? 0}`);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
