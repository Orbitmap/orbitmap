import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, printSuccess, formatTable } from '../output.js';
import {
  readManifest,
  downloadDocument,
  cleanupCache,
  resolveDocCache,
  type DocCache,
} from '../doc-cache.js';

interface DocsListResponse {
  data: Array<{
    id: string;
    title: string;
    slug: string;
    type: string;
    version: number;
  }>;
  meta: { count: number };
}

export async function docsPullCommand(
  slug: string | undefined,
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const cache = await resolveDocCache({ area: options.area });

    if (slug) {
      const result = await downloadDocument(client, slug, cache);
      if (options.json) {
        console.log(formatOutput({ data: result }, true));
        return;
      }
      if (result.cached) {
        console.log(`${result.slug} v${result.version} — ${cachedLabel(cache)}`);
      } else {
        console.log(`${result.slug} v${result.version} — downloaded to ${result.filePath}`);
      }
      return;
    }

    // Pull all docs
    const response = (await client.getDocuments()) as DocsListResponse;
    const docs = response.data;

    if (docs.length === 0) {
      printSuccess('No documents to pull.', options.json);
      return;
    }

    const results = [];
    for (const doc of docs) {
      try {
        const result = await downloadDocument(client, doc.slug, cache);
        results.push(result);
        if (!options.json) {
          const status = result.cached ? cachedLabel(cache) : 'downloaded';
          console.log(`  ${result.slug} v${result.version} — ${status}`);
        }
      } catch (err) {
        if (!options.json) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`  ${doc.slug} — failed: ${msg}`);
        }
      }
    }

    if (options.json) {
      console.log(formatOutput({ data: results }, true));
      return;
    }

    const downloaded = results.filter((r) => !r.cached).length;
    const alreadyThere = results.filter((r) => r.cached).length;
    console.log(`\nDone: ${downloaded} downloaded, ${alreadyThere} ${cachedLabel(cache)}.`);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/**
 * "already cached" is only true of a cache the CLI owns. In local mode the file was never
 * downloaded — it is the workspace's own `docs/<slug>.md`, and saying "cached" would suggest
 * a second copy exists somewhere, which this layout does not have.
 */
function cachedLabel(cache: DocCache): string {
  return cache.managed ? 'already cached' : 'already in the workspace';
}

export async function docsListCacheCommand(
  options: { json: boolean },
): Promise<void> {
  try {
    const cache = await resolveDocCache();
    const manifest = readManifest(cache);
    const entries = Object.entries(manifest);

    if (options.json) {
      console.log(formatOutput({ data: manifest }, true));
      return;
    }

    if (entries.length === 0) {
      console.log(
        cache.managed
          ? 'No cached documents.'
          : `No document cache in local mode — documents live in ${cache.dir}.`,
      );
      return;
    }

    console.log(`Cached documents (${entries.length}):\n`);
    console.log(
      formatTable(
        ['Slug', 'Version', 'Size', 'Downloaded', 'Last Accessed'],
        entries.map(([slug, e]) => [
          slug,
          String(e.version),
          formatBytes(e.size_bytes),
          formatDate(e.downloaded_at),
          formatDate(e.last_accessed),
        ]),
      ),
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

export async function docsCleanCommand(
  options: { json: boolean; area?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const cache = await resolveDocCache({ area: options.area });
    const response = (await client.getDocuments()) as DocsListResponse;
    const availableSlugs = response.data.map((d) => d.slug);
    const { removed } = cleanupCache(availableSlugs, cache);

    if (options.json) {
      console.log(formatOutput({ data: { removed } }, true));
      return;
    }

    if (removed.length === 0) {
      console.log('No stale documents to remove.');
    } else {
      for (const slug of removed) {
        console.log(`  Removed: ${slug}`);
      }
      console.log(`\n${removed.length} stale document(s) removed.`);
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string): string {
  return iso.replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, '');
}
