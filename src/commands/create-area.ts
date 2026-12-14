import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, printSuccess } from '../output.js';

interface CreateAreaResponse {
  data: {
    id: string;
    name: string;
    slug: string;
    description: string | null;
    workspace_id?: string;
    default_branch?: string;
    created_by_type?: string;
    created_by_agent_id?: string;
    created_at: string;
    git_url?: string | null;
  };
}

export async function createAreaCommand(
  name: string,
  options: {
    json: boolean;
    area?: string;
    desc?: string;
    slug?: string;
    workspaceId?: string;
    /**
     * Repository remote for the area (`--git-url`).
     */
    gitUrl?: string;
  },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    const response = (await client.createArea({
      name,
      description: options.desc,
      slug: options.slug,
      workspace_id: options.workspaceId,
      git_url: options.gitUrl,
    })) as CreateAreaResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const d = response.data;
    let msg = `Area created: ${d.name} (${d.slug})`;
    msg += `\nID: ${d.id}`;
    if (d.description) {
      msg += `\nDescription: ${d.description}`;
    }
    printSuccess(msg, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
