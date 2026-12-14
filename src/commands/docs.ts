import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, formatTable, printValidationError } from '../output.js';
import { DOCUMENT_TYPES } from '../enums.js';
import { printAreaGroups, type RowArea } from '../area-grouping.js';
import {
  fetchAllPages,
  formatEmptyLine,
  printListMeta,
  type ListEnvelope,
} from '../list-meta.js';

interface DocItem {
  id: string;
  title: string;
  context: string | null;
  slug: string;
  type: string;
  version: number;
  status: string;
  updated_at: string;
  _shared: boolean;
  /**
   * Workspace-level (one copy, global to the workspace) vs area-level. `task.ts` reads it
   * too; without it the two kinds of document would be indistinguishable in the only
   * listing that shows them side by side.
   */
  _workspace?: boolean;
  sections_count?: number;
  /** The document's area in workspace-scoped listings, when served. */
  area?: RowArea | null;
}

type DocsResponse = ListEnvelope<DocItem>;

export async function docsCommand(options: {
  json: boolean;
  /** `--area a,b`: the `area_id` list filter, applied by the adapter. */
  area?: string;
  type?: string;
  search?: string;
  /** `--status a,b` or `all`; the server defaults to `published` when absent. */
  status?: string;
  limit?: string;
  /** `--all`: follow `next_cursor` to the end. */
  all?: boolean;
}): Promise<void> {
  // Same enum, same behaviour as `doc-import --type`: an unknown type sent to the server
  // would come back as an empty list — indistinguishable from "no documents".
  if (options.type && !(DOCUMENT_TYPES as readonly string[]).includes(options.type)) {
    printValidationError(
      `Invalid document type "${options.type}". Valid: ${DOCUMENT_TYPES.join(', ')}`,
      options.json,
    );
    return;
  }

  try {
    const client = await createAdapter(options.area);

    const page = (cursor?: string) =>
      client.getDocuments({
        type: options.type,
        search: options.search,
        status: options.status,
        limit: options.limit,
        ...(cursor !== undefined ? { cursor } : {}),
      }) as Promise<DocsResponse>;

    const response = options.all
      ? await fetchAllPages<DocItem>(page, (doc) => doc.area?.slug ?? null)
      : await page();

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const docs = response.data ?? [];

    if (docs.length === 0) {
      console.log(formatEmptyLine('documents', response.meta));
      return;
    }

    console.log(`Documents (${docs.length}):\n`);
    printAreaGroups(docs, renderDocTable);
    printListMeta(response.meta, docs.length);
    console.log(
      '\nSlug works for `doc <slug>`; doc-share, doc-unshare and doc-visibility need the ID.',
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

function renderDocTable(docs: DocItem[]): string {
  return formatTable(
    // ID first: doc-share, doc-unshare and doc-visibility take a UUID and nothing else (the
    // route is pinned to uuidPattern), so without this column the only way to get one is `--json`.
    // `Scope` distinguishes a workspace document from an area one; without `_workspace` they
    // would look identical here.
    ['ID', 'Title', 'Type', 'Slug', 'Scope', 'Ver', 'Sections', 'Shared', 'Context'],
    docs.map((d) => [
      d.id,
      d.title,
      d.type,
      d.slug,
      d._workspace ? 'workspace' : 'area',
      String(d.version),
      d.sections_count !== undefined ? String(d.sections_count) : '',
      d._shared ? 'yes' : '',
      d.context ? (d.context.length > 60 ? d.context.slice(0, 57) + '...' : d.context) : '',
    ]),
  );
}
