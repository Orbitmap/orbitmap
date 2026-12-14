import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, formatTable } from '../output.js';

interface MembersResponse {
  data: {
    agents: Array<{
      id: string;
      name: string;
      slug: string;
      role: string;
    }>;
    users: Array<{
      id: number;
      name: string;
      email: string;
      role: string;
    }>;
  };
  meta: { agents_count: number; users_count: number };
}

interface AreaItem {
  id: string;
  name: string;
  slug: string;
}

interface AreasResponse {
  data: AreaItem[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveAreaIdFromSlug(
  client: { getAreas(): Promise<unknown> },
  idOrSlug: string,
): Promise<string> {
  if (UUID_RE.test(idOrSlug)) return idOrSlug;
  const areas = (await client.getAreas()) as AreasResponse;
  const found = areas.data.find((a) => a.slug === idOrSlug);
  if (!found) {
    throw new Error(`Area with slug "${idOrSlug}" not found.`);
  }
  return found.id;
}

export async function membersCommand(
  areaId: string,
  options: { json: boolean },
): Promise<void> {
  try {
    const client = await createAdapter();
    const resolvedId = await resolveAreaIdFromSlug(client, areaId);
    const response = (await client.getAreaMembers(resolvedId)) as MembersResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const { agents, users } = response.data;

    if (agents.length === 0 && users.length === 0) {
      console.log('No members found in this area.');
      return;
    }

    if (agents.length > 0) {
      console.log('Agents:');
      console.log(
        formatTable(
          ['Name', 'Slug', 'Role', 'ID'],
          agents.map((a) => [a.name, a.slug, a.role, a.id]),
        ),
      );
    }

    if (users.length > 0) {
      if (agents.length > 0) console.log();
      console.log('Users:');
      console.log(
        formatTable(
          ['Name', 'Email', 'Role', 'ID'],
          users.map((u) => [u.name, u.email, u.role, String(u.id)]),
        ),
      );
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
