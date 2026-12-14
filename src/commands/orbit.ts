import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, printSuccess, formatTable, printValidationError } from '../output.js';

// ── Types ──

const VALID_OBJECT_TYPES = ['task', 'issue', 'vibe', 'idea', 'document'];
export const VALID_ORBIT_STATUSES = ['active', 'completed', 'archived'];

interface OrbitListItem {
  id: string;
  name: string;
  description: string | null;
  slug: string;
  status: string;
  color: string | null;
  workspace_id: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface OrbitsResponse {
  data: OrbitListItem[];
  meta: { count: number };
}

interface OrbitShowResponse {
  data: OrbitListItem & {
    areas: Array<{ id: string; name: string; slug: string }>;
    task_counts: Record<string, number> | unknown[];
    resources: unknown[];
  };
}

interface OrbitCreateResponse {
  data: {
    id: string;
    name: string;
    description: string | null;
    slug: string;
    status: string;
    color: string | null;
    workspace_id: string;
    created_at: string;
  };
}

interface OrbitUpdateResponse {
  data: {
    id: string;
    name: string;
    description: string | null;
    slug: string;
    status: string;
    color: string | null;
    workspace_id: string;
    updated_at: string;
  };
}

interface OrbitItemsResponse {
  data: {
    orbit: {
      id: string;
      name: string;
      slug: string;
      status: string;
    };
    tasks: Array<Record<string, unknown>>;
    issues: Array<Record<string, unknown>>;
    vibes: Array<Record<string, unknown>>;
    ideas: Array<Record<string, unknown>>;
    documents: Array<Record<string, unknown>>;
  };
}

interface LinkedResponse {
  data: { linked: boolean };
}

function printInvalidType(type: string, json: boolean): void {
  const msg = `Invalid type "${type}". Valid: ${VALID_OBJECT_TYPES.join(', ')}`;
  printValidationError(msg, json);
}

// ── Commands ──

export async function orbitListCommand(options: {
  json: boolean;
  area?: string;
  /**
   * `--workspace-id` — the workspace to filter by. Named after the global flag on purpose:
   * it is not spelled `--workspace`, which at program level means a local *directory*
   * (and forces local mode), so `orbit list --workspace X` and `orbitmap --workspace X orbit
   * list` would do entirely different things.
   */
  workspaceId?: string;
}): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const response = (await client.listOrbits({
      areaId: options.area,
      workspaceId: options.workspaceId,
    })) as OrbitsResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const orbits = response.data;

    if (orbits.length === 0) {
      console.log('No orbits found.');
      return;
    }

    console.log(`Orbits (${response.meta?.count ?? orbits.length}):\n`);
    // The ID column is not decoration: `orbit attach/detach --id`, `orbit dep`,
    // `intent create --orbit` and `intent orbit` all name an orbit by UUID and by nothing
    // else, so without it the only way to act on a listed orbit would be `--json`.
    // Slug stays too — `orbit show`, `orbit items`, `orbit update` and `create --orbit` do
    // take it, and it is what a human recognises.
    console.log(
      formatTable(
        ['ID', 'Name', 'Slug', 'Status', 'Color'],
        orbits.map((o) => [o.id, o.name, o.slug, o.status, o.color ?? '']),
      ),
    );
    console.log(
      '\nSlug works for orbit show/items/update and `create --orbit`; ' +
        'orbit attach/detach --id, orbit dep and intent orbit need the ID.',
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function orbitShowCommand(
  orbitIdOrSlug: string,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const response = (await client.getOrbit(orbitIdOrSlug)) as OrbitShowResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const o = response.data;
    console.log(`Orbit: ${o.name} (${o.slug})`);
    console.log(`ID:     ${o.id}`);
    console.log(`Status: ${o.status}`);
    if (o.color) console.log(`Color:  ${o.color}`);
    if (o.description) console.log(`\nDescription:\n${o.description}`);

    if (o.areas && o.areas.length > 0) {
      console.log(`\nAreas (${o.areas.length}):`);
      console.log(
        formatTable(
          ['Name', 'Slug', 'ID'],
          o.areas.map((a) => [a.name, a.slug, a.id]),
        ),
      );
    }

    if (o.task_counts && !Array.isArray(o.task_counts)) {
      const entries = Object.entries(o.task_counts as Record<string, number>);
      if (entries.length > 0) {
        console.log('\nTask counts:');
        for (const [status, count] of entries) {
          console.log(`  ${status}: ${count}`);
        }
      }
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function orbitCreateCommand(
  name: string,
  options: {
    json: boolean;
    area?: string;
    desc?: string;
    color?: string;
    areas?: string;
  },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const areaIds = options.areas
      ? options.areas.split(',').map((s) => s.trim())
      : undefined;

    const response = (await client.createOrbit({
      name,
      description: options.desc,
      color: options.color,
      area_ids: areaIds,
    })) as OrbitCreateResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const d = response.data;
    let msg = `Orbit created: ${d.name} (${d.slug})`;
    msg += `\nID: ${d.id}`;
    msg += `\nStatus: ${d.status}`;
    printSuccess(msg, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function orbitUpdateCommand(
  orbitIdOrSlug: string,
  options: {
    json: boolean;
    area?: string;
    name?: string;
    desc?: string;
    status?: string;
    color?: string;
  },
): Promise<void> {
  if (
    options.name === undefined &&
    options.desc === undefined &&
    options.status === undefined &&
    options.color === undefined
  ) {
    const msg = 'Provide at least one of --name, --desc, --status, --color.';
    printValidationError(msg, options.json);
    return;
  }

  if (options.status && !VALID_ORBIT_STATUSES.includes(options.status)) {
    const msg = `Invalid status "${options.status}". Valid: ${VALID_ORBIT_STATUSES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = (await client.updateOrbit(orbitIdOrSlug, {
      name: options.name,
      description: options.desc,
      status: options.status,
      color: options.color,
    })) as OrbitUpdateResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const d = response.data;
    printSuccess(`Orbit updated: ${d.name} (${d.status})`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function orbitItemsCommand(
  orbitIdOrSlug: string,
  options: {
    json: boolean;
    area?: string;
    type?: string;
  },
): Promise<void> {
  if (options.type && !VALID_OBJECT_TYPES.includes(options.type)) {
    printInvalidType(options.type, options.json);
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = (await client.getOrbitItems(orbitIdOrSlug, {
      type: options.type,
    })) as OrbitItemsResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const { orbit, tasks, issues, vibes, ideas, documents } = response.data;

    const counts = [
      tasks?.length ? `${tasks.length} task${tasks.length !== 1 ? 's' : ''}` : '',
      issues?.length ? `${issues.length} issue${issues.length !== 1 ? 's' : ''}` : '',
      vibes?.length ? `${vibes.length} vibe${vibes.length !== 1 ? 's' : ''}` : '',
      ideas?.length ? `${ideas.length} idea${ideas.length !== 1 ? 's' : ''}` : '',
      documents?.length ? `${documents.length} document${documents.length !== 1 ? 's' : ''}` : '',
    ].filter(Boolean).join(', ');
    console.log(`Orbit: ${orbit.name} (${orbit.status})${counts ? ` — ${counts}` : ''}\n`);

    const total =
      (tasks?.length ?? 0) +
      (issues?.length ?? 0) +
      (vibes?.length ?? 0) +
      (ideas?.length ?? 0) +
      (documents?.length ?? 0);

    if (total === 0) {
      console.log('No items in this orbit.');
      return;
    }

    if (tasks && tasks.length > 0) {
      console.log(`Tasks (${tasks.length}):`);
      console.log(
        formatTable(
          ['ID', 'Number', 'Title', 'Status', 'Priority'],
          tasks.map((t) => [
            String(t.id ?? ''),
            String(t.display_number ?? t.task_number ?? ''),
            String(t.title ?? ''),
            String(t.status ?? ''),
            String(t.priority ?? ''),
          ]),
        ),
      );
      console.log();
    }

    if (issues && issues.length > 0) {
      console.log(`Issues (${issues.length}):`);
      console.log(
        formatTable(
          ['ID', 'Number', 'Title', 'Severity', 'Status'],
          issues.map((i) => [
            String(i.id ?? ''),
            String(i.display_number ?? i.issue_number ?? ''),
            String(i.title ?? ''),
            String(i.severity ?? ''),
            String(i.status ?? ''),
          ]),
        ),
      );
      console.log();
    }

    if (ideas && ideas.length > 0) {
      console.log(`Ideas (${ideas.length}):`);
      console.log(
        formatTable(
          ['ID', 'Number', 'Title', 'Status'],
          ideas.map((i) => [
            String(i.id ?? ''),
            String(i.display_number ?? i.idea_number ?? ''),
            String(i.title ?? ''),
            String(i.status ?? ''),
          ]),
        ),
      );
      console.log();
    }

    if (documents && documents.length > 0) {
      console.log(`Documents (${documents.length}):`);
      console.log(
        formatTable(
          ['ID', 'Slug', 'Title', 'Type'],
          documents.map((d) => [
            String(d.id ?? ''),
            String(d.slug ?? ''),
            String(d.title ?? ''),
            String(d.type ?? ''),
          ]),
        ),
      );
      console.log();
    }

    if (vibes && vibes.length > 0) {
      console.log(`Vibes (${vibes.length}):`);
      console.log(
        formatTable(
          ['ID', 'Type', 'Title', 'Created'],
          vibes.map((v) => [
            String(v.id ?? ''),
            String(v.type ?? ''),
            String(v.title ?? ''),
            String(v.created_at ?? '').replace('T', ' ').replace(/\+.*$/, ''),
          ]),
        ),
      );
      console.log();
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function orbitAttachCommand(
  orbitIdOrSlug: string,
  options: {
    json: boolean;
    area?: string;
    type: string;
    id: string;
    note?: string;
  },
): Promise<void> {
  if (!VALID_OBJECT_TYPES.includes(options.type)) {
    printInvalidType(options.type, options.json);
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = await client.orbitAttach(orbitIdOrSlug, {
      object_type: options.type,
      object_id: options.id,
      note: options.note,
    });

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(
      `Attached ${options.type} ${options.id} to orbit '${orbitIdOrSlug}'.`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function orbitDetachCommand(
  orbitIdOrSlug: string,
  options: {
    json: boolean;
    area?: string;
    type: string;
    id: string;
  },
): Promise<void> {
  if (!VALID_OBJECT_TYPES.includes(options.type)) {
    printInvalidType(options.type, options.json);
    return;
  }

  try {
    const client = await createAdapter(options.area);
    const response = await client.orbitDetach(orbitIdOrSlug, {
      object_type: options.type,
      object_id: options.id,
    });

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(
      `Detached ${options.type} ${options.id} from orbit '${orbitIdOrSlug}'.`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function orbitAreaLinkCommand(
  orbitIdOrSlug: string,
  areaId: string,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const response = (await client.addOrbitArea(orbitIdOrSlug, areaId)) as LinkedResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Area ${areaId} linked to orbit '${orbitIdOrSlug}'.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function orbitAreaUnlinkCommand(
  orbitIdOrSlug: string,
  areaId: string,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const response = await client.removeOrbitArea(orbitIdOrSlug, areaId);

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Area ${areaId} unlinked from orbit '${orbitIdOrSlug}'.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function orbitDepAddCommand(
  orbitIdOrSlug: string,
  targetOrbitId: string,
  options: { json: boolean; area?: string; note?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const response = (await client.addOrbitDependency(orbitIdOrSlug, {
      target_orbit_id: targetOrbitId,
      note: options.note,
    })) as LinkedResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(
      `Dependency added: orbit '${orbitIdOrSlug}' depends on '${targetOrbitId}'.`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
