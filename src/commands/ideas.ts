import { createAdapter } from '../adapters/factory.js';
import type { IdeaScope } from '../adapters/types.js';
import { resolveWorkspaceContext } from '../workspace-resolve.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printError, printSuccess, formatTable, printValidationError } from '../output.js';
import { printAreaGroups, type RowArea } from '../area-grouping.js';
import {
  fetchAllPages,
  formatEmptyLine,
  printListMeta,
  type ListEnvelope,
} from '../list-meta.js';

// ── Types ──

interface IdeaItem {
  id: string;
  idea_number: string;
  display_number: string;
  title: string | null;
  content: string;
  status: string;
  priority: string | null;
  created_at: string;
  /** The idea's area in workspace-scoped listings; servers that omit it get the flat table. */
  area?: RowArea | null;
}

type IdeaListResponse = ListEnvelope<IdeaItem>;

interface IdeaDetailResponse {
  data: {
    id: string;
    idea_number: string;
    display_number: string;
    title: string | null;
    content: string;
    status: string;
    priority: string | null;
    created_by: { type: string; id: string; name: string } | null;
    metadata: Record<string, unknown> | null;
    created_at: string;
    updated_at: string;
  };
}

interface IdeaCreateResponse {
  data: {
    id: string;
    idea_number: string;
    display_number: string;
    status: string;
    priority: string | null;
    /**
     * Where the idea landed (API 10.6.0). `null` on both when it is workspace-level —
     * the create envelope is the only place that reports the resolved destination back,
     * so the success line repeats it instead of leaving the user to guess.
     */
    area_id?: string | null;
    area?: { id: string; slug: string; name: string } | null;
    workspace_id?: string;
  };
}

/** `PATCH /ideas/{id_or_number}/content` (API 10.14.0) — the `idea-edit-content` golden. */
interface IdeaContentResponse {
  data: {
    idea_id: string;
    display_number: string;
    title: string | null;
    content: string;
    priority: string | null;
    updated: boolean;
  };
}

interface IdeaStatusResponse {
  data: {
    id: string;
    idea_number: string;
    display_number: string;
    status: string;
    updated: boolean;
  };
}

const VALID_IDEA_STATUSES = ['pending', 'accepted', 'used', 'rejected'];
const VALID_PRIORITIES = ['critical', 'high', 'medium', 'low'];

// ── Commands ──

export async function ideaListCommand(
  options: {
    json: boolean;
    /** `--area a,b`: the `area_id` list filter, applied by the adapter. */
    area?: string;
    status?: string;
    priority?: string;
    limit?: string;
    /** `--all`: follow `next_cursor` to the end. */
    all?: boolean;
  },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    const page = (cursor?: string) =>
      client.listIdeas({
        status: options.status,
        priority: options.priority,
        limit: options.limit,
        ...(cursor !== undefined ? { cursor } : {}),
      }) as Promise<IdeaListResponse>;

    const response = options.all
      ? await fetchAllPages<IdeaItem>(page, (idea) => idea.area?.slug ?? null)
      : await page();

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const ideas = response.data ?? [];

    if (ideas.length === 0) {
      console.log(formatEmptyLine('ideas', response.meta));
      return;
    }

    console.log(`Ideas (${ideas.length}):\n`);
    const grouped = printAreaGroups(ideas, renderIdeaTable);
    printListMeta(response.meta, ideas.length);
    if (grouped && !response.meta?.applied_filters) {
      console.log('\nNarrow this down with --area <slug>.');
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

function renderIdeaTable(ideas: IdeaItem[]): string {
  return formatTable(
    ['Number', 'Title / Content', 'Priority', 'Status', 'Created'],
    ideas.map((i) => [
      i.display_number ?? `ID-${i.idea_number}`,
      i.title ?? i.content.slice(0, 60) + (i.content.length > 60 ? '...' : ''),
      i.priority ?? '-',
      i.status,
      i.created_at.replace('T', ' ').replace(/\+.*$/, ''),
    ]),
  );
}

export async function ideaShowCommand(
  idOrNumber: string,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    // `/ideas/{id_or_number}` takes a uuid, `ID-xxxxxx` or the bare code; the server
    // resolves the display number. There is no `by-number` route.
    const response = (await client.getIdea(idOrNumber)) as IdeaDetailResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const idea = response.data;
    const displayNum = idea.display_number ?? `ID-${idea.idea_number}`;
    const titleLine = idea.title
      ? `Idea: ${idea.title} [${displayNum}]`
      : `Idea: ${displayNum}`;
    console.log(titleLine);
    console.log(`Priority: ${idea.priority ?? '-'}  Status: ${idea.status}`);
    if (idea.created_by) console.log(`Author: ${idea.created_by.name}`);
    console.log(`\nContent:\n${idea.content}`);
    if (idea.metadata && Object.keys(idea.metadata).length > 0) {
      console.log(`\nMetadata: ${JSON.stringify(idea.metadata)}`);
    }
    console.log(`\nCreated: ${idea.created_at.replace('T', ' ').replace(/\+.*$/, '')}`);
    console.log(`Updated: ${idea.updated_at.replace('T', ' ').replace(/\+.*$/, '')}`);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/**
 * `orbitmap idea add` — **the directory decides where the idea lands.**
 *
 * From an area directory the idea belongs to that area; from the workspace root it belongs
 * to the workspace and to no area. Both are legitimate destinations, so neither may be
 * guessed: the command resolves the context itself and sends `scope` explicitly, rather
 * than letting the server infer one from whatever `X-Orbitmap-Area` happens to be set.
 *
 * Two explicit overrides, and they contradict each other: `--area <slug>` names the area,
 * `--workspace` forces workspace level from inside an area directory. `--workspace` does not
 * strip the area header — it does not have to, because `scope: 'workspace'` outranks the
 * header server-side, and that header is also how the server finds *which workspace*.
 */
export async function ideaAddCommand(
  options: {
    json: boolean;
    area?: string;
    yes?: boolean;
    /** The positional content. */
    content?: string;
    title?: string;
    priority?: string;
    /** `--workspace`: file the idea at workspace level, whatever this directory maps to. */
    workspace?: boolean;
    /** Resolution start directory; defaults to `process.cwd()`. Tests pass this. */
    cwd?: string;
  },
): Promise<void> {
  if (!options.content) {
    printValidationError(
      'Idea content is required: `orbitmap idea add "<content>"`.',
      options.json,
    );
    return;
  }

  if (options.priority && !VALID_PRIORITIES.includes(options.priority)) {
    const msg = `Invalid priority "${options.priority}". Valid: ${VALID_PRIORITIES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  if (options.workspace && options.area) {
    printValidationError(
      '--workspace and --area contradict each other: --workspace files the idea at ' +
        'workspace level (no area), --area names the area to file it in. Pass one.',
      options.json,
    );
    return;
  }

  try {
    // Same inputs as `confirmWriteTarget` and `createAdapter`, so all three agree on the
    // destination; `--workspace` short-circuits the ladder because it *is* the answer.
    const scope: IdeaScope = options.workspace
      ? 'workspace'
      : (
          await resolveWorkspaceContext({
            ...(options.area !== undefined ? { area: options.area } : {}),
            ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
          })
        ).scope;

    await confirmWriteTarget('add idea', options, scope === 'workspace' ? 'workspace' : 'new');
    const client = await createAdapter(options.area);
    const response = (await client.createIdea({
      content: options.content,
      title: options.title,
      priority: options.priority,
      scope,
    })) as IdeaCreateResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const landed = response.data.area
      ? ` in area ${response.data.area.slug}`
      : response.data.area === null
        ? ' at workspace level'
        : '';
    printSuccess(
      `Created idea ${response.data.display_number ?? `ID-${response.data.idea_number}`} (${response.data.status})${landed}.`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/**
 * `orbitmap idea update <id-or-number>` — correct an idea after filing it.
 *
 * Title, text and priority: the idea's editable content fields. The
 * idea's STATUS is deliberately not among them: it keeps `orbitmap idea status`, exactly
 * as the provider keeps it on its own endpoint.
 *
 * The reference travels verbatim — uuid, `ID-xxxxxx` or the bare code all land on the same
 * `{id_or_number}` route and the server resolves them.
 */
export async function ideaUpdateCommand(
  idOrNumber: string,
  options: {
    json: boolean;
    area?: string;
    title?: string;
    content?: string;
    priority?: string;
  },
): Promise<void> {
  if (
    options.title === undefined &&
    options.content === undefined &&
    options.priority === undefined
  ) {
    printValidationError(
      'Provide at least one of --title, --content, --priority.',
      options.json,
    );
    return;
  }

  if (options.priority && !VALID_PRIORITIES.includes(options.priority)) {
    const msg = `Invalid priority "${options.priority}". Valid: ${VALID_PRIORITIES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('update idea', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.editIdeaContent(idOrNumber, {
      title: options.title,
      content: options.content,
      priority: options.priority,
    })) as IdeaContentResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const changed = [
      options.title !== undefined ? 'title' : undefined,
      options.content !== undefined ? 'content' : undefined,
      options.priority !== undefined ? 'priority' : undefined,
    ].filter((field): field is string => field !== undefined);

    printSuccess(
      `Idea ${response.data.display_number ?? idOrNumber} updated (${changed.join(', ')}).`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function ideaStatusCommand(
  idOrNumber: string,
  options: {
    json: boolean;
    area?: string;
    status: string;
  },
): Promise<void> {
  if (!VALID_IDEA_STATUSES.includes(options.status)) {
    const msg = `Invalid idea status "${options.status}". Valid: ${VALID_IDEA_STATUSES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('update idea status', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.updateIdeaStatus(idOrNumber, {
      status: options.status,
    })) as IdeaStatusResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(
      `Idea ${response.data.display_number ?? `ID-${response.data.idea_number}`} marked as ${response.data.status}.`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
