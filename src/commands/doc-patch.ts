import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printSuccess, printValidationError } from '../output.js';
import { printDocumentError } from './doc-errors.js';

/** One entry of the `operations` array a `dry_run` patch reports back (API 10.9.0). */
interface PatchOperationReport {
  index: number;
  op: string;
  heading: string | null;
  /** `false` when the heading matched nothing — bounds are then `null` and no 422 is raised. */
  matched: boolean;
  line_start: number | null;
  line_end: number | null;
  lines_delta: number;
}

interface PatchResponse {
  data: {
    document_id: string;
    version: number;
    updated: boolean;
    lines_before?: number;
    lines_after?: number;
    warnings?: string[];
    /** Present and `true` only on a dry run; `version` is then the CURRENT, unchanged one. */
    dry_run?: boolean;
    operations?: PatchOperationReport[];
  };
}

/**
 * The refusals only a PATCH can raise. Everything a document write can be refused with in
 * general — the scope and storage codes — lives in `doc-errors.ts` and is merged under
 * these by {@link printDocumentError}.
 */
const FRIENDLY_ERRORS: Record<string, string> = {
  CONTENT_UNAVAILABLE: 'Storage unavailable — patch aborted to prevent data loss. Try again later.',
  PATCH_RESULT_EMPTY: 'Patch would result in an empty document — aborted.',
  DOCUMENT_FENCES_IMBALANCED:
    'Document has an unclosed code fence — patch refused. Repair it with a full doc-update.',
  PATCH_RESULT_MALFORMED: 'The patch would leave an unclosed code fence — refused.',
};

/** `240–297`, or `—` when the operation matched nothing and the server sent null bounds. */
function formatRange(start: number | null, end: number | null): string {
  if (start === null || end === null) {
    return '—';
  }
  return `${start}–${end}`;
}

/** Signed so a reader can tell growth from shrinkage at a glance: `+18`, `-4`, `0`. */
function formatDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : String(delta);
}

/**
 * Render a dry run: one line per operation, then the warnings the real patch would emit,
 * then the fact that nothing was written.
 *
 * The "nothing was written" line comes LAST on purpose — it is the sentence that must
 * survive a truncated read of the output, and an unmatched operation must be impossible
 * to mistake for a matched one, hence the explicit `NOT MATCHED` marker.
 */
function printDryRun(idOrSlug: string, d: PatchResponse['data']): void {
  let header = `Dry run for document "${idOrSlug}" (version ${d.version}, unchanged).`;
  if (d.lines_before !== undefined && d.lines_after !== undefined) {
    header += ` ${d.lines_before} → ${d.lines_after} lines if applied.`;
  }
  printSuccess(header, false);

  const operations = d.operations ?? [];
  if (operations.length === 0) {
    console.log('  No operations.');
  }
  for (const op of operations) {
    const heading = op.heading === null ? '' : ` "${op.heading}"`;
    if (op.matched) {
      console.log(
        `  [${op.index}] ${op.op}${heading} lines ${formatRange(op.line_start, op.line_end)} (${formatDelta(op.lines_delta)} lines)`,
      );
    } else {
      console.log(`  [${op.index}] ${op.op}${heading} NOT MATCHED — heading not found`);
    }
  }

  if (d.warnings && d.warnings.length > 0) {
    for (const warning of d.warnings) {
      console.log(`  Warning: ${warning}`);
    }
  }

  console.log('Nothing was written — re-run without --dry-run to apply.');
}

export async function docPatchCommand(
  idOrSlug: string,
  options: {
    json: boolean;
    area?: string;
    operations?: string;
    baseVersion: string;
    changelog?: string;
    replaceSection?: string;
    insertSection?: boolean;
    deleteSection?: string;
    append?: boolean;
    after?: string;
    content?: string;
    dryRun?: boolean;
    /**
     * `--context`: the when-is-this-relevant hint `orbitmap docs` lists, updatable in the
     * same call that edits the sections. Sent only when the flag was given; a `--dry-run`
     * sends it too and the server, which writes nothing on a dry run, ignores it.
     */
    context?: string;
  },
): Promise<void> {
  let operations: Array<Record<string, unknown>>;

  if (options.operations) {
    // Raw JSON operations mode
    try {
      operations = JSON.parse(options.operations);
      if (!Array.isArray(operations)) {
        throw new Error('Operations must be a JSON array');
      }
    } catch (err) {
      const msg = `Invalid --operations JSON: ${err instanceof Error ? err.message : String(err)}`;
      printValidationError(msg, options.json);
      return;
    }
  } else if (options.replaceSection) {
    if (!options.content) {
      const msg = '--replace-section requires --content with the new section body';
      printValidationError(msg, options.json);
      return;
    }
    operations = [{ op: 'replace_section', heading: options.replaceSection, content: options.content }];
  } else if (options.insertSection) {
    if (!options.content) {
      const msg = '--insert-section requires --content with the section to insert';
      printValidationError(msg, options.json);
      return;
    }
    operations = [{ op: 'insert_section', after_heading: options.after, content: options.content }];
  } else if (options.deleteSection) {
    operations = [{ op: 'delete_section', heading: options.deleteSection }];
  } else if (options.append) {
    if (!options.content) {
      const msg = '--append requires --content with the text to append';
      printValidationError(msg, options.json);
      return;
    }
    operations = [{ op: 'append', content: options.content }];
  } else {
    const msg = 'Provide --operations JSON, or use --replace-section, --insert-section, --delete-section, or --append';
    printValidationError(msg, options.json);
    return;
  }

  const baseVersion = parseInt(options.baseVersion, 10);
  if (isNaN(baseVersion) || baseVersion < 1) {
    const msg = '--base-version must be a positive integer';
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('patch document', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.patchDocument(
      idOrSlug,
      operations,
      baseVersion,
      options.changelog,
      options.dryRun,
      options.context,
    )) as PatchResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const d = response.data;
    // Trust the server's own marker rather than the requested flag: if the server ignored
    // `dry_run` (older API), `updated` is true and the write already happened — reporting
    // "nothing was written" then would be a lie.
    if (d.dry_run) {
      printDryRun(idOrSlug, d);
      return;
    }

    let msg = `Document "${idOrSlug}" patched to version ${d.version}.`;
    if (d.lines_before !== undefined && d.lines_after !== undefined) {
      msg += ` ${d.lines_before} → ${d.lines_after} lines.`;
    }
    printSuccess(msg, false);

    if (d.warnings && d.warnings.length > 0) {
      for (const warning of d.warnings) {
        console.log(`  Warning: ${warning}`);
      }
    }
  } catch (error) {
    printDocumentError(error, options.json, FRIENDLY_ERRORS);
    process.exitCode = 1;
  }
}
