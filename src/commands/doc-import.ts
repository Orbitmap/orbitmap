import { readFileSync, statSync } from 'node:fs';
import { createAdapter } from '../adapters/factory.js';
import type { DocumentImportStatus, DocumentScope } from '../adapters/types.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printSuccess, printValidationError } from '../output.js';
import { DOCUMENT_TYPES } from '../enums.js';
import { printDocumentError, writeNotAcknowledged } from './doc-errors.js';

interface ImportResponse {
  data: {
    document_id: string;
    slug: string;
    imported: boolean;
    /** The status the document was created with; older servers do not send it. */
    status?: string;
  };
}

/** The two spellings `--scope` accepts — the server's own enum (`workspace` | `area`). */
export const DOCUMENT_SCOPES: readonly DocumentScope[] = ['workspace', 'area'];

/**
 * The two statuses `--status` accepts. `archived` is a real document status but not a
 * creation one — the server answers 422 — so it is refused here, before any request,
 * with a message that says why rather than a flat "invalid".
 */
export const DOCUMENT_IMPORT_STATUSES: readonly DocumentImportStatus[] = ['draft', 'published'];

/**
 * The status the SERVER says the document was created with — read off the ack, never
 * echoed from the flag, so the confirmation cannot promise a draft that landed published.
 * Empty on servers that predate the field.
 */
function describeStatus(status: string | undefined): string {
  return status ? `, status: ${status}` : '';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function docImportCommand(
  title: string,
  options: {
    json: boolean;
    area?: string;
    yes?: boolean;
    type: string;
    file: string;
    sourcePath?: string;
    context?: string;
    workspaceId?: string;
    /**
     * `--scope workspace|area`. Where the document LANDS. Separate from `workspaceId`,
     * which only says WHICH workspace — folded into one flag, a caller who meant
     * "workspace level" would get an area document whenever the presigned path is taken.
     */
    scope?: string;
    /** `--status draft|published`. Omitted → the server default (`published`). */
    status?: string;
  },
): Promise<void> {
  if (!(DOCUMENT_TYPES as readonly string[]).includes(options.type)) {
    const msg = `Invalid document type "${options.type}". Valid: ${DOCUMENT_TYPES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }

  if (
    options.scope !== undefined &&
    !(DOCUMENT_SCOPES as readonly string[]).includes(options.scope)
  ) {
    const msg =
      `Invalid --scope "${options.scope}". Valid: ${DOCUMENT_SCOPES.join(', ')} — ` +
      '`workspace` links the document to no area (reachable from every one), `area` links ' +
      'it to the area this invocation is scoped to.';
    printValidationError(msg, options.json);
    return;
  }
  const scope = options.scope as DocumentScope | undefined;

  if (
    options.status !== undefined &&
    !(DOCUMENT_IMPORT_STATUSES as readonly string[]).includes(options.status)
  ) {
    const msg =
      options.status === 'archived'
        ? 'A document cannot be imported as `archived` — archiving is a lifecycle step ' +
          `on an existing document. Valid --status: ${DOCUMENT_IMPORT_STATUSES.join(', ')}`
        : `Invalid --status "${options.status}". Valid: ${DOCUMENT_IMPORT_STATUSES.join(', ')}`;
    printValidationError(msg, options.json);
    return;
  }
  const status = options.status as DocumentImportStatus | undefined;

  // Verify file is readable before doing anything
  try {
    statSync(options.file);
  } catch (err) {
    const msg = `Cannot read file "${options.file}": ${err instanceof Error ? err.message : String(err)}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    // `--scope workspace` creates ABOVE every area, so the echo must name the workspace
    // rather than promise an area the document will not be linked to (see write-target.ts).
    const client = await createAdapter(options.area);
    // A storage without document→area links (a files workspace) makes every document
    // workspace-wide; elsewhere the import goes to the resolved area, and the echo says so.
    const workspaceWide = scope === 'workspace' || (await client.documentsAreWorkspaceWide?.()) === true;
    await confirmWriteTarget('import document', options, workspaceWide ? 'workspace' : 'new');

    // Try presigned URL upload first
    const presignedResult = await client.presignedImport(
      options.file,
      {
        title,
        type: options.type,
        source_path: options.sourcePath,
        context: options.context,
        workspace_id: options.workspaceId,
        scope,
        status,
      },
      options.json
        ? undefined
        : (uploaded, total) => {
            process.stderr.write(
              `\rUploading: ${formatBytes(uploaded)} / ${formatBytes(total)}`,
            );
          },
    );

    if (presignedResult) {
      if (!options.json) {
        process.stderr.write('\n');
      }
      // The server's own acknowledgement, not the fact that a 2xx came back: `imported:
      // false` means the document was NOT created, and printing a slug for it would send
      // the caller looking for something that does not exist.
      if (presignedResult.data.imported === false) {
        throw writeNotAcknowledged('imported', title, {
          document_id: presignedResult.data.document_id,
          slug: presignedResult.data.slug,
          upload_method: 'presigned',
        });
      }
      if (options.json) {
        console.log(
          formatOutput(
            { ...presignedResult, upload_method: 'presigned' },
            true,
          ),
        );
        return;
      }
      printSuccess(
        `Document imported: "${title}" (slug: ${presignedResult.data.slug}` +
          `${describeStatus(presignedResult.data.status)}) [presigned upload]`,
        false,
      );
      return;
    }

    // Fallback: read file into memory and send as JSON body
    const content = readFileSync(options.file, 'utf-8');
    const response = (await client.importDocument({
      title,
      type: options.type,
      content,
      source_path: options.sourcePath,
      context: options.context,
      workspace_id: options.workspaceId,
      scope,
      status,
    })) as ImportResponse;

    if (response.data.imported === false) {
      throw writeNotAcknowledged('imported', title, {
        document_id: response.data.document_id,
        slug: response.data.slug,
        upload_method: 'direct',
      });
    }

    if (options.json) {
      console.log(
        formatOutput({ ...response, upload_method: 'direct' }, true),
      );
      return;
    }

    printSuccess(
      `Document imported: "${title}" (slug: ${response.data.slug}` +
        `${describeStatus(response.data.status)})`,
      false,
    );
  } catch (error) {
    if (!options.json) {
      // Clear progress line if present
      process.stderr.write('\n');
    }
    printDocumentError(error, options.json);
    process.exitCode = 1;
  }
}
