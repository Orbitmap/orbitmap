/**
 * The document surface's refusal vocabulary, in ONE place.
 *
 * Every document command can be refused for a reason that is about *scope* rather than
 * about the reference the caller typed: the document exists, but it lives at a scope the
 * caller did not address, or in an area the caller cannot write to. Such a refusal must
 * name the real cause — a generic "wrong slug" makes the failure undiagnosable — so the
 * wire codes are translated once, here, instead of once per command file.
 *
 * The patch-only entries live in `doc-patch.ts` and are merged on top of these by
 * {@link printDocumentError}'s caller.
 */
import { OrbitMapAPIError } from '../errors.js';
import { printError } from '../output.js';

/**
 * A write the server acknowledged as NOT having happened (`updated: false` / `imported:
 * false` in an otherwise successful envelope).
 *
 * It is not a server error code: a server that knows a write failed answers
 * `STORAGE_WRITE_FAILED` 503. This code exists for the contract violation in between — a
 * 2xx whose own acknowledgement says the write did not land. Reporting success off the
 * version number alone is the one outcome that must not happen.
 */
export const WRITE_NOT_ACKNOWLEDGED = 'WRITE_NOT_ACKNOWLEDGED';

/**
 * A friendly text, or a function of the server's own message when that message carries
 * something the fixed text cannot know (the version numbers of a `VERSION_CONFLICT`).
 */
export type FriendlyError = string | ((serverMessage: string) => string);

/** Friendly text for the server codes the document commands can be refused with. */
export const DOCUMENT_FRIENDLY_ERRORS: Record<string, FriendlyError> = {
  DOCUMENT_NOT_REACHABLE:
    'The document exists, but none of the areas it is linked to are areas you reach — ' +
    'this is a scope refusal, not a wrong reference. Ask for access to one of its areas, ' +
    'or have it shared into an area you belong to (`orbitmap doc-share`).',
  DOCUMENT_NOT_WRITABLE:
    'The document exists and you can read it, but your role in its area(s) is too low to ' +
    'write to it. A workspace-level document (linked to no area) needs the matching ' +
    'workspace role.',
  LAST_AREA_DETACH:
    'This is the document\'s last area: detaching it makes the document workspace-level ' +
    'and drops the per-agent restrictions on that share. Re-run with ' +
    '--confirm-workspace-scope if that is what you want.',
  STORAGE_WRITE_FAILED:
    'The content could not be stored, so NOTHING was written — the version was not bumped ' +
    'and the previous content is intact. Try again; if it persists, the object storage is ' +
    'down.',
  CROSS_WORKSPACE:
    'That area belongs to a different workspace. A document lives in exactly one workspace ' +
    'and can only be linked to areas of that workspace.',
  NOT_SHARED:
    'The document is not shared with that area, so there was nothing to remove. Run ' +
    '`orbitmap doc <id-or-slug>` to see where it is linked.',
  // ── Lifecycle ──
  VERSION_CONFLICT: (serverMessage) =>
    `${serverMessage} Nothing was written. Re-read the document (\`orbitmap doc ` +
    '<id-or-slug>`) and retry with --base-version set to its current version — or drop ' +
    '--base-version to write without the optimistic lock.',
  DOCUMENT_ARCHIVED:
    'The document is archived, and an archived document refuses content writes. Nothing ' +
    'was written. Bring it back first with `orbitmap doc-status <id-or-slug> published`, ' +
    'then retry.',
  DOCUMENT_METADATA_EMPTY:
    'The metadata request carried none of title, type or context, so there was nothing ' +
    'to write. Provide at least one of --title, --type, --context.',
};

/**
 * Print an error, replacing the server's text with the friendly one when we have it.
 *
 * The lookup goes through the CANONICAL code (`ERROR_CODE_ALIASES` in `errors.ts`) while
 * the reported code stays the wire one, so nothing a user sees changes across the API's
 * `PROJECT_*` → `AREA_*` rename. Exit code is the caller's business — every command sets
 * `process.exitCode = 1` in its catch.
 *
 * @param extra Command-specific entries (e.g. `doc-patch`'s), merged over the shared map.
 */
export function printDocumentError(
  error: unknown,
  jsonMode: boolean,
  extra?: Record<string, FriendlyError>,
): void {
  if (error instanceof OrbitMapAPIError) {
    const friendly =
      extra?.[error.canonicalCode] ?? DOCUMENT_FRIENDLY_ERRORS[error.canonicalCode];
    if (friendly) {
      const message = typeof friendly === 'function' ? friendly(error.message) : friendly;
      // Re-wrap rather than hand-rolling the envelope: the `--json` consumer keeps the same
      // `code`/`status` as the wire error, and still gets `details` like every other error.
      printError(
        new OrbitMapAPIError(message, error.code, error.status, error.details),
        jsonMode,
      );
      return;
    }
  }
  printError(error, jsonMode);
}

/**
 * The error a command raises when the server's own acknowledgement says the write did not
 * land. `subject` is what the user typed (title or reference), so the message names the
 * thing that was NOT written.
 */
export function writeNotAcknowledged(
  operation: string,
  subject: string,
  details?: Record<string, unknown>,
): OrbitMapAPIError {
  return new OrbitMapAPIError(
    `The server accepted the request but reported that "${subject}" was NOT ${operation}. ` +
      'Nothing was written — do not treat this as a success. Re-read the document to see ' +
      'its current state before retrying.',
    WRITE_NOT_ACKNOWLEDGED,
    500,
    details,
  );
}
