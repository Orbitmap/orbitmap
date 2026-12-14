import { readFileSync, statSync } from 'node:fs';
import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printSuccess, printValidationError } from '../output.js';
import { printDocumentError, writeNotAcknowledged } from './doc-errors.js';

interface UpdateResponse {
  data: {
    document_id: string;
    version: number;
    updated: boolean;
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function docUpdateCommand(
  idOrSlug: string,
  options: {
    json: boolean;
    area?: string;
    file: string;
    changelog?: string;
    /**
     * `--context`: the when-is-this-relevant hint `orbitmap docs` lists. Passed through
     * only when the flag was given — `undefined` leaves the stored hint alone, which is
     * why it is not defaulted to `''` anywhere along the way.
     */
    context?: string;
  },
): Promise<void> {
  // Verify file is readable before doing anything
  try {
    statSync(options.file);
  } catch (err) {
    const msg = `Cannot read file "${options.file}": ${err instanceof Error ? err.message : String(err)}`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    await confirmWriteTarget('update document', options, 'existing');
    const client = await createAdapter(options.area);

    // Try presigned URL upload first
    const presignedResult = await client.presignedUpdate(
      idOrSlug,
      options.file,
      options.changelog,
      options.context,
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
      // The acknowledgement, not the version number: `updated: false` says the content did
      // NOT land, and reporting "updated to version N" off the bumped counter alone would
      // be a lie — the caller would walk away believing the write happened.
      if (presignedResult.data.updated === false) {
        throw writeNotAcknowledged('updated', idOrSlug, {
          document_id: presignedResult.data.document_id,
          version: presignedResult.data.version,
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
        `Document "${idOrSlug}" updated to version ${presignedResult.data.version}. [presigned upload]`,
        false,
      );
      return;
    }

    // Fallback: read file into memory and send as JSON body
    const content = readFileSync(options.file, 'utf-8');
    const response = (await client.updateDocument(
      idOrSlug,
      content,
      options.changelog,
      options.context,
    )) as UpdateResponse;

    if (response.data.updated === false) {
      throw writeNotAcknowledged('updated', idOrSlug, {
        document_id: response.data.document_id,
        version: response.data.version,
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
      `Document "${idOrSlug}" updated to version ${response.data.version}.`,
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
