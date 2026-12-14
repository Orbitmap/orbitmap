import { readFileSync } from 'node:fs';
import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, printValidationError } from '../output.js';
import { downloadDocument, readManifest, resolveDocCache, writeManifest } from '../doc-cache.js';

interface DocResponse {
  data: {
    id: string;
    workspace_id: string | null;
    areas?: string[];
    title: string;
    slug: string;
    type: string;
    context: string | null;
    content?: string;
    download_url?: string;
    version: number;
    status: string;
    source_path: string | null;
    created_at: string;
    updated_at: string;
    _shared: boolean;
    table_of_contents?: Array<{ heading: string; level: number }>;
    sections_count?: number;
  };
}

export async function docCommand(
  idOrSlug: string,
  options: { json: boolean; area?: string; full?: boolean; section?: string },
): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    // Determine fetch mode based on flags
    const wantsFull = options.full === true;
    const wantsSection = options.section !== undefined;

    if (wantsFull && wantsSection) {
      const msg = 'Cannot use --full and --section together. Use one or the other.';
      printValidationError(msg, options.json);
      return;
    }

    if (wantsFull) {
      // Full content mode
      const response = (await client.getDocument(idOrSlug, 'file', { full: true })) as DocResponse;
      const doc = response.data;

      let content: string;
      let fromCache = false;

      const cache = await resolveDocCache({ area: options.area });

      if (doc.download_url) {
        const result = await downloadDocument(client, idOrSlug, cache);
        content = readFileSync(result.filePath, 'utf-8');
        fromCache = result.cached;
      } else if (doc.content !== undefined) {
        content = doc.content;
      } else {
        throw new Error(`API returned neither download_url nor content for ${idOrSlug}`);
      }

      // Update last_accessed in manifest
      const manifest = readManifest(cache);
      if (manifest[doc.slug]) {
        manifest[doc.slug].last_accessed = new Date().toISOString();
        writeManifest(cache, manifest);
      }

      if (options.json) {
        console.log(formatOutput({ data: { ...doc, content } }, true));
        return;
      }

      console.log(`Title: ${doc.title}`);
      console.log(`Type: ${doc.type}  Version: ${doc.version}  Slug: ${doc.slug}`);
      if (doc.context) console.log(`Context: ${doc.context}`);
      if (doc.source_path) console.log(`Source: ${doc.source_path}`);
      if (doc._shared) console.log(`Shared: yes`);
      if (fromCache) console.log(`Cache: hit`);
      console.log(`Updated: ${doc.updated_at}`);
      console.log(`\n${content}`);
    } else if (wantsSection) {
      // Section mode — fetch specific section content
      const response = (await client.getDocument(idOrSlug, undefined, { section: options.section })) as DocResponse;
      const doc = response.data;

      if (options.json) {
        console.log(formatOutput(response, true));
        return;
      }

      console.log(`Title: ${doc.title}`);
      console.log(`Type: ${doc.type}  Version: ${doc.version}  Slug: ${doc.slug}`);
      console.log(`Section: ${options.section}`);
      if (doc.content !== undefined) {
        console.log(`\n${doc.content}`);
      }
    } else {
      // Default mode — TOC view (context + table of contents)
      const response = (await client.getDocument(idOrSlug)) as DocResponse;
      const doc = response.data;

      if (options.json) {
        console.log(formatOutput(response, true));
        return;
      }

      console.log(`${doc.title} (${doc.slug}) v${doc.version}`);
      if (doc.context) console.log(`Context: ${doc.context}`);
      if (doc._shared) console.log(`Shared: yes`);

      const toc = doc.table_of_contents;
      if (toc && toc.length > 0) {
        console.log(`\nTable of Contents:`);
        for (const entry of toc) {
          const indent = '  '.repeat(entry.level - 1);
          console.log(`  ${indent}${entry.heading}`);
        }
      } else if (doc.sections_count !== undefined) {
        console.log(`\nSections: ${doc.sections_count}`);
      }

      console.log(`\nUse --full to see full content, or --section "## Heading" for a specific section.`);
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
