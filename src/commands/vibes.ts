import { createAdapter } from '../adapters/factory.js';
import { PromptStopped, reportStopped } from '../prompt-stopped.js';
import { askYesNo, canAskUser, confirmWriteTarget } from '../write-target.js';
import { formatOutput, printError, printSuccess, formatTable, printValidationError } from '../output.js';
import { printAreaGroups, type RowArea } from '../area-grouping.js';
import {
  fetchAllPages,
  formatEmptyLine,
  printListMeta,
  type ListEnvelope,
} from '../list-meta.js';

// ── Types ──

interface VibeItem {
  id: string;
  /**
   * `VB-xxxxxx` — what `vibe show` and `get` take. The API returns it (see the
   * `vibes-list` golden); without it `vibe list` would print no identifier of any kind
   * and `vibe show` would be unreachable from its own list.
   */
  display_number?: string;
  vibe_number?: string;
  type: string;
  title: string | null;
  content: string;
  author: VibeAuthor | string | null;
  created_at: string;
  /** The vibe's area in workspace-scoped listings, when served; see `area-grouping.ts`. */
  area?: RowArea | null;
}

type VibeListResponse = ListEnvelope<VibeItem>;

interface VibeAuthor {
  type: string;
  id: string | number;
  name: string;
}

interface VibeDetailResponse {
  data: {
    id: string;
    type: string;
    title: string | null;
    content: string;
    author: VibeAuthor | string | null;
    task_id: string | null;
    metadata: Record<string, unknown> | null;
    created_at: string;
    updated_at: string;
  };
}

interface VibeCreateResponse {
  data: {
    id: string;
    type: string;
    logged: boolean;
  };
}

interface VibeUpdateResponse {
  data: {
    id: string;
    type: string;
    updated: boolean;
  };
}

/** `DELETE /vibes/{id}` (API 10.14.0) — the `vibe-delete` golden. */
interface VibeDeleteResponse {
  data: {
    id: string;
    display_number: string;
    deleted: boolean;
  };
}

/**
 * Vibe types this command will log. The API's vibe type enum also allows `idea`, but ideas have their
 * own first-class command (`orbitmap idea add`) — logging one as a vibe buries it outside
 * the idea backlog. The full enum stays in
 * the contract layer (`adapters/local/rules.ts`), which mirrors the API.
 */
const VALID_VIBE_TYPES = ['note', 'code_change', 'decision', 'discovery', 'exploration', 'fix'];

/** Rejection message for a vibe type, redirecting `idea` to its own command. */
function vibeTypeError(type: string): string {
  return type === 'idea'
    ? 'Ideas are not tracked as vibes. Use `orbitmap idea add "…"` instead, or pick one of: ' +
        `${VALID_VIBE_TYPES.join(', ')}.`
    : `Invalid vibe type "${type}". Valid: ${VALID_VIBE_TYPES.join(', ')}`;
}

// ── Commands ──

export async function vibeLogCommand(
  options: {
    json: boolean;
    area?: string;
    yes?: boolean;
    /** The positional content. */
    content?: string;
    type: string;
    title?: string;
    task?: string;
  },
): Promise<void> {
  if (!options.content) {
    printValidationError(
      'Vibe content is required: `orbitmap vibe log "<content>" --type <type>`.',
      options.json,
    );
    return;
  }

  if (!VALID_VIBE_TYPES.includes(options.type)) {
    const msg = vibeTypeError(options.type);
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('log vibe', options);
    const client = await createAdapter(options.area);
    const response = (await client.logVibe({
      content: options.content,
      type: options.type,
      title: options.title,
      task_id: options.task,
    })) as VibeCreateResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Logged vibe (${response.data.type}) with ID ${response.data.id}.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function vibeListCommand(
  options: {
    json: boolean;
    /** `--area a,b`: the `area_id` list filter, applied by the adapter. */
    area?: string;
    type?: string;
    since?: string;
    limit?: string;
    /** `--all`: follow `next_cursor` to the end. */
    all?: boolean;
  },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    const page = (cursor?: string) =>
      client.listVibes({
        type: options.type,
        since: options.since,
        limit: options.limit,
        ...(cursor !== undefined ? { cursor } : {}),
      }) as Promise<VibeListResponse>;

    const response = options.all
      ? await fetchAllPages<VibeItem>(page, (vibe) => vibe.area?.slug ?? null)
      : await page();

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const vibes = response.data ?? [];

    if (vibes.length === 0) {
      console.log(formatEmptyLine('vibes', response.meta));
      return;
    }

    console.log(`Vibes (${vibes.length}):\n`);
    printAreaGroups(vibes, renderVibeTable);
    printListMeta(response.meta, vibes.length);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/** `Number` leads, the way it does in `issue list` and `idea list` — it is what you act on. */
function renderVibeTable(vibes: VibeItem[]): string {
  return formatTable(
    ['Number', 'Type', 'Title / Content', 'Author', 'Created'],
    vibes.map((v) => [
      // Fall back through the bare code to the uuid: `vibe show` accepts all three, so the
      // column is never empty even against an older API that omits `display_number`.
      v.display_number ?? (v.vibe_number ? `VB-${v.vibe_number}` : v.id),
      v.type,
      v.title ?? v.content.slice(0, 60) + (v.content.length > 60 ? '...' : ''),
      v.author ? (typeof v.author === 'object' ? v.author.name : v.author) : '',
      v.created_at.replace('T', ' ').replace(/\+.*$/, ''),
    ]),
  );
}

export async function vibeShowCommand(
  id: string,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const response = (await client.getVibe(id)) as VibeDetailResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const vibe = response.data;
    console.log(`Vibe: ${vibe.title ?? '(untitled)'} [${vibe.type}]`);
    if (vibe.author) {
      const authorName = typeof vibe.author === 'object' ? vibe.author.name : vibe.author;
      console.log(`Author: ${authorName}`);
    }
    if (vibe.task_id) console.log(`Task: ${vibe.task_id}`);
    console.log(`\nContent:\n${vibe.content}`);
    if (vibe.metadata && Object.keys(vibe.metadata).length > 0) {
      console.log(`\nMetadata:\n${JSON.stringify(vibe.metadata, null, 2)}`);
    }
    console.log(`\nCreated: ${vibe.created_at.replace('T', ' ').replace(/\+.*$/, '')}`);
    console.log(`Updated: ${vibe.updated_at.replace('T', ' ').replace(/\+.*$/, '')}`);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function vibeUpdateCommand(
  id: string,
  options: {
    json: boolean;
    area?: string;
    type?: string;
    title?: string;
    content?: string;
    metadata?: string;
  },
): Promise<void> {
  let metadata: Record<string, unknown> | undefined;
  if (options.metadata) {
    try {
      metadata = JSON.parse(options.metadata);
    } catch {
      const msg = 'Invalid JSON in --metadata option';
      printValidationError(msg, options.json);
      return;
    }
  }

  if (options.type && !VALID_VIBE_TYPES.includes(options.type)) {
    const msg = vibeTypeError(options.type);
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('update vibe', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.updateVibe(id, {
      type: options.type,
      title: options.title,
      content: options.content,
      metadata,
    })) as VibeUpdateResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Vibe ${response.data.id} updated.`, false);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/**
 * `orbitmap vibe delete <id-or-number>` — the one destructive verb on the vibe surface.
 *
 * The delete is HARD (the model has no soft deletes), it is irreversible, and it leaves
 * no work-log trace on the object it removed. So
 * the CLI asks first, and the rules are deliberately narrow:
 *
 * - `--yes` — the caller said so for THIS invocation. Proceed.
 * - `--json` — machine mode: there is no terminal to ask in and the caller is a program
 *   that asked for a delete and wants an envelope back. Proceed without prompting.
 * - a terminal — ask `y/N`; anything but yes aborts without a request going out.
 * - none of the above (a pipeline in text mode) — REFUSE, naming `--yes`. Deleting on the
 *   strength of "nobody was there to object" is exactly what a confirmation is for.
 *
 * `ORBITMAP_YES` is deliberately NOT honoured, for the same reason `start` ignores it on a
 * takeover: an ambient env var is not a person agreeing to lose a record.
 */
export async function vibeDeleteCommand(
  id: string,
  options: {
    json: boolean;
    area?: string;
    /** `--yes`: confirm the deletion non-interactively. */
    yes?: boolean;
  },
): Promise<void> {
  try {
    if (!options.yes && !options.json) {
      if (!canAskUser()) {
        printValidationError(
          `Refusing to delete vibe ${id} without a confirmation: this is a hard delete and ` +
            'cannot be undone. Re-run with --yes to confirm (or --json for machine use).',
          options.json,
        );
        return;
      }

      console.error(`[orbitmap] Deleting vibe ${id} is permanent — it cannot be undone.`);
      const confirmed = await askYesNo(`[orbitmap] Delete vibe ${id}? [y/N] `);
      if (!confirmed) {
        printValidationError(`Aborted: vibe ${id} was not deleted.`, options.json);
        return;
      }
    }

    await confirmWriteTarget('delete vibe', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.deleteVibe(id)) as VibeDeleteResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    printSuccess(`Vibe ${response.data.display_number ?? id} deleted.`, false);
  } catch (error) {
    if (error instanceof PromptStopped) {
      reportStopped();
      return;
    }
    printError(error, options.json);
    process.exitCode = 1;
  }
}
