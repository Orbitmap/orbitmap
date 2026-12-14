/**
 * `orbitmap doc-meta <id-or-slug>` — a document's title, type and context (API 10.14.0).
 *
 * The metadata route is deliberately NOT the content one: `doc-update` writes the body to
 * storage, bumps `version` and regenerates the table of contents, so a title change riding
 * on it would force the caller to resend the whole document and make the version number
 * stop meaning "the content changed". This command writes columns only — no upload, no
 * version bump, no TOC.
 *
 * The SLUG is not editable and is never re-derived from a new title. Documents are
 * addressed by slug from skills, agent memory and other records, and an agent renaming one
 * cannot see who points at it.
 *
 * `--base-version` / `--changelog` ride along as an optimistic lock and a
 * history note; neither turns this into a content write.
 *
 * Local mode rewrites the frontmatter keys and keeps NO history: `--changelog` is accepted
 * and dropped, and the only trail of the change is the edited Markdown file and the git
 * history around it. `--base-version` is still checked against the frontmatter `version`.
 */
import { createAdapter } from '../adapters/factory.js';
import { DOCUMENT_TYPES } from '../enums.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printSuccess, printValidationError } from '../output.js';
import { printDocumentError, writeNotAcknowledged } from './doc-errors.js';

/**
 * Parse an optional `--base-version` flag: `undefined` when absent (no optimistic lock),
 * the integer when valid, `false` after a validation refusal has already been printed.
 *
 * Shared with `doc-status` — both lifecycle routes take the same optional lock, and the
 * rule (`doc-patch`'s: a positive integer) must not drift between them.
 */
export function parseBaseVersion(raw: string | undefined, jsonMode: boolean): number | undefined | false {
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    printValidationError('--base-version must be a positive integer', jsonMode);
    return false;
  }
  return parsed;
}

/** `PATCH /documents/{id_or_slug}/metadata` — the `document-metadata` golden. */
interface MetadataResponse {
  data: {
    document_id: string;
    title: string;
    type: string;
    context: string | null;
    slug: string;
    version: number;
    updated: boolean;
  };
}

export async function docMetaCommand(
  idOrSlug: string,
  options: {
    json: boolean;
    area?: string;
    title?: string;
    type?: string;
    /**
     * `--context`: the when-is-this-relevant hint `orbitmap docs` lists. Passed through
     * only when the flag was given — `undefined` leaves the stored hint alone, `''` clears
     * it, exactly as on `doc-update`.
     */
    context?: string;
    /**
     * `--base-version <n>` — optimistic lock on the content version the caller last saw
     * Omitted → no lock. The server answers `VERSION_CONFLICT` when the
     * document has moved past it.
     */
    baseVersion?: string;
    /** `--changelog <text>` — stored on the history row; the version does not move. */
    changelog?: string;
  },
): Promise<void> {
  if (
    options.title === undefined &&
    options.type === undefined &&
    options.context === undefined
  ) {
    printValidationError(
      'Provide at least one of --title, --type, --context.',
      options.json,
    );
    return;
  }

  if (options.type !== undefined && !(DOCUMENT_TYPES as readonly string[]).includes(options.type)) {
    printValidationError(
      `Invalid document type "${options.type}". Valid: ${DOCUMENT_TYPES.join(', ')}`,
      options.json,
    );
    return;
  }

  const baseVersion = parseBaseVersion(options.baseVersion, options.json);
  if (baseVersion === false) {
    return;
  }

  try {
    await confirmWriteTarget('update document metadata', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.updateDocumentMetadata(idOrSlug, {
      title: options.title,
      type: options.type,
      context: options.context,
      base_version: baseVersion,
      changelog: options.changelog,
    })) as MetadataResponse;

    // The acknowledgement, not the echoed fields: a 2xx whose own `updated` says the write
    // did not land must not be reported as a success (same rule as `doc-update`).
    if (response.data.updated === false) {
      throw writeNotAcknowledged('updated', idOrSlug, {
        document_id: response.data.document_id,
        slug: response.data.slug,
        version: response.data.version,
      });
    }

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const changed = [
      options.title !== undefined ? `title "${response.data.title}"` : undefined,
      options.type !== undefined ? `type ${response.data.type}` : undefined,
      options.context !== undefined ? 'context' : undefined,
    ].filter((field): field is string => field !== undefined);

    printSuccess(
      `Document "${response.data.slug}" metadata updated: ${changed.join(', ')}. ` +
        `Content and version (${response.data.version}) untouched.`,
      false,
    );
  } catch (error) {
    printDocumentError(error, options.json);
    process.exitCode = 1;
  }
}
