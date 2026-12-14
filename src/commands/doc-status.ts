/**
 * `orbitmap doc-status <id-or-slug> <draft|published|archived>` — the document lifecycle
 * flip.
 *
 * A column write, like `doc-meta`: nothing goes to storage, the TOC is not regenerated,
 * and the `version` in the acknowledgement is the CONTENT version, which a status change
 * never moves. `archived` is reachable only here — creation refuses it — and an archived
 * document refuses every content write with `DOCUMENT_ARCHIVED` until it is flipped back
 * to `published` through this same command.
 *
 * `--base-version` is an optimistic lock on the content version the caller last saw; the
 * server answers `VERSION_CONFLICT` when the document moved past it. `--changelog` lands
 * on the history row of the flip, not on a new version.
 *
 * Local mode flips the `status` key in the document's frontmatter and keeps NO history:
 * `--changelog` is accepted and dropped, and the only trail of the change is the edited
 * Markdown file and the git history around it. The lock still applies — `--base-version`
 * is checked against the frontmatter `version`.
 */
import { createAdapter } from '../adapters/factory.js';
import type { DocumentStatus } from '../adapters/types.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printSuccess, printValidationError } from '../output.js';
import { parseBaseVersion } from './doc-meta.js';
import { printDocumentError, writeNotAcknowledged } from './doc-errors.js';

/** The three statuses the route accepts, in lifecycle order. */
export const DOCUMENT_STATUSES: readonly DocumentStatus[] = ['draft', 'published', 'archived'];

/** `PATCH /documents/{id_or_slug}/status` — the `document-status` acknowledgement. */
interface StatusResponse {
  data: {
    document_id: string;
    slug: string;
    status: DocumentStatus;
    /** The CONTENT version — unchanged by the flip, echoed so a caller can re-lock on it. */
    version: number;
    updated: boolean;
  };
}

export async function docStatusCommand(
  idOrSlug: string,
  status: string,
  options: {
    json: boolean;
    area?: string;
    /** `--base-version <n>` — raw flag text; validated here, before any request. */
    baseVersion?: string;
    changelog?: string;
  },
): Promise<void> {
  if (!(DOCUMENT_STATUSES as readonly string[]).includes(status)) {
    printValidationError(
      `Invalid document status "${status}". Valid: ${DOCUMENT_STATUSES.join(', ')}`,
      options.json,
    );
    return;
  }

  const baseVersion = parseBaseVersion(options.baseVersion, options.json);
  if (baseVersion === false) {
    return;
  }

  try {
    await confirmWriteTarget('change document status', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.setDocumentStatus(idOrSlug, status as DocumentStatus, {
      base_version: baseVersion,
      changelog: options.changelog,
    })) as StatusResponse;

    // The acknowledgement, not the echoed status: a 2xx whose own `updated` says the write
    // did not land must not be reported as a success (same rule as `doc-meta`).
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

    let message =
      `Document "${response.data.slug}" is now ${response.data.status}. ` +
      `Content and version (${response.data.version}) untouched.`;
    if (response.data.status === 'archived') {
      message +=
        ' Content writes are refused while it is archived — ' +
        `\`orbitmap doc-status ${response.data.slug} published\` brings it back.`;
    }
    printSuccess(message, false);
  } catch (error) {
    printDocumentError(error, options.json);
    process.exitCode = 1;
  }
}
