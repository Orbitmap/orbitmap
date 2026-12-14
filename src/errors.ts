export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    status: number;
    /**
     * Validation errors carry `field => string[]`; other errors carry scalar payloads
     * (e.g. `CLI_UPGRADE_REQUIRED`: `minimum_version` / `current_version` / `update_command`
     * as strings), so the value type is deliberately open.
     */
    details?: Record<string, unknown>;
  };
  /**
   * Server-composed agent instructions (API 10.8.0), a top-level sibling of `error` —
   * the refusal carrier: a rejection the agent should retry after acting on (e.g.
   * `intent_close_blocked` on `INTENT_CLOSE_OPEN_ITEMS`). Same shape and rendering
   * contract as the success-path `instructions` sibling of `data` (see `intent.ts`):
   * `text` arrives fully rendered and must be emitted verbatim.
   */
  instructions?: { rule: string; text: string };
}

/**
 * Flat error shape used by billing/usage-limit rejections (402, 429):
 * `error` is a string instead of an object.
 */
export interface FlatApiErrorBody {
  error: string;
  message?: string;
  [key: string]: unknown;
}

/** No local workspace directory could be resolved (see workspace-resolve.ts). */
export const WORKSPACE_NOT_FOUND = 'WORKSPACE_NOT_FOUND';

/**
 * Code every *client-side* argument rejection carries — the same code and status the API
 * uses for a validation failure, so a `--json` consumer can branch on `error.code` without
 * caring whether the CLI or the server rejected the call.
 */
export const VALIDATION_ERROR = 'VALIDATION_ERROR';

/** HTTP status the API uses for validation failures. */
export const VALIDATION_STATUS = 422;

/** The command needs an area but none could be resolved (same code the API uses). */
export const AREA_CONTEXT_REQUIRED = 'AREA_CONTEXT_REQUIRED';

/**
 * The API could not resolve a workspace: no `X-Orbitmap-Workspace`, no area to derive one
 * from, and no unique workspace to auto-detect. Raised server-side only.
 */
export const WORKSPACE_CONTEXT_REQUIRED = 'WORKSPACE_CONTEXT_REQUIRED';

/**
 * `X-Orbitmap-Workspace` and `X-Orbitmap-Area` named different workspaces (422).
 *
 * @deprecated UNREACHABLE from Agent API 9.0.0 on: the workspace ceiling refuses a foreign
 * `X-Orbitmap-Workspace` with 403 `ACCESS_DENIED` before the area and the workspace are ever
 * compared, so the server does not emit this. Nothing in the CLI dispatches on it; the
 * constant stays only because the vendored contract fixtures are pinned to 8.5.0 and one
 * of them is this error body. Delete it when the fixtures move to 9.0.0.
 */
export const AREA_WORKSPACE_MISMATCH = 'AREA_WORKSPACE_MISMATCH';

/**
 * 409 from `POST /tasks/start`: the next task exists but belongs to another agent, so
 * auto-pick refuses to take it. The error carries `task_id`, `task_number`, `task_title`,
 * `current_owner` and a `suggestion`; the CLI puts the question to the user and only then
 * retries with `confirm_reassign=true` (see `src/commands/start.ts`).
 */
export const REASSIGN_CONFIRMATION_REQUIRED = 'REASSIGN_CONFIRMATION_REQUIRED';

/**
 * 426 from any Agent API request: the server's minimum supported CLI version is newer than
 * the `X-Orbitmap-Cli-Version` this CLI sent. `details` carries `minimum_version`,
 * `current_version` and `update_command` (all strings). `printError` renders the update
 * command instead of the generic details dump.
 */
export const CLI_UPGRADE_REQUIRED = 'CLI_UPGRADE_REQUIRED';

/** The caller's agent has no access to the area (same code the API uses). */
export const NO_AREA_ACCESS = 'NO_AREA_ACCESS';

/** The caller's role in the area is too low for the operation (same code the API uses). */
export const INSUFFICIENT_AREA_ROLE = 'INSUFFICIENT_AREA_ROLE';

/** The agent's owner is not a member of the area (403). Raised server-side only. */
export const OWNER_NO_AREA_ACCESS = 'OWNER_NO_AREA_ACCESS';

/** A referenced agent is not assigned to the area (422). Raised server-side only. */
export const AGENT_NOT_IN_AREA = 'AGENT_NOT_IN_AREA';

/** A referenced user is not a member of the area (422). Raised server-side only. */
export const USER_NOT_IN_AREA = 'USER_NOT_IN_AREA';

/**
 * Legacy → canonical error-code aliases, in ONE place.
 *
 * The API is renaming its `PROJECT_*` codes to `AREA_*`. Both spellings mean exactly the
 * same thing, and a client that understands only one of them breaks the moment the server
 * flips: an old CLI would stop recognising the new codes, a new CLI would stop recognising
 * the ones still in flight. Every site that *dispatches* on an error code must therefore
 * compare against {@link OrbitMapAPIError.canonicalCode} (or use {@link isErrorCode}), never
 * against the raw wire code.
 *
 * This map is read-only in one direction on purpose — `AREA_*` is canonical; the `PROJECT_*`
 * spellings are accepted, never produced. The wire code itself is preserved verbatim on the
 * error (and in `--json` output), so user-facing messages and exit codes do not change for
 * either spelling.
 */
export const ERROR_CODE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  PROJECT_CONTEXT_REQUIRED: AREA_CONTEXT_REQUIRED,
  NO_PROJECT_ACCESS: NO_AREA_ACCESS,
  INSUFFICIENT_PROJECT_ROLE: INSUFFICIENT_AREA_ROLE,
  PROJECT_WORKSPACE_MISMATCH: AREA_WORKSPACE_MISMATCH,
  OWNER_NO_PROJECT_ACCESS: OWNER_NO_AREA_ACCESS,
  AGENT_NOT_IN_PROJECT: AGENT_NOT_IN_AREA,
  USER_NOT_IN_PROJECT: USER_NOT_IN_AREA,
});

/**
 * The canonical spelling of an error code: legacy `PROJECT_*` codes map to their `AREA_*`
 * equivalent, everything else is returned unchanged.
 */
export function normalizeErrorCode(code: string): string {
  return ERROR_CODE_ALIASES[code] ?? code;
}

/**
 * `true` when `code` is the given canonical code or any of its accepted aliases. Use this
 * instead of `error.code === SOME_CODE` at dispatch sites.
 */
export function isErrorCode(code: string, canonical: string): boolean {
  return normalizeErrorCode(code) === normalizeErrorCode(canonical);
}

const FLAT_ERROR_CODES: Record<number, string> = {
  402: 'PAYMENT_REQUIRED',
  429: 'RATE_LIMITED',
};

export class OrbitMapAPIError extends Error {
  /** The code exactly as it arrived on the wire — what gets printed and JSON-serialised. */
  readonly code: string;
  /**
   * {@link code} normalised through {@link ERROR_CODE_ALIASES}. Compare against this (never
   * against {@link code}) when branching on an error code, so the CLI keeps working across
   * the API's `PROJECT_*` → `AREA_*` rename.
   */
  readonly canonicalCode: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  /**
   * The refusal-carried instructions (see {@link ApiErrorBody.instructions}), when the
   * server sent one on this error. `printError` renders it on both the `--json` and text
   * branches — a refusal an agent should retry after acting on must not go unseen just
   * because it arrived on the error path instead of a success envelope.
   */
  readonly instructions?: { rule: string; text: string };
  /**
   * The correlation id of the request that failed (the response's `X-Request-Id`, else the id
   * this CLI sent). Stamped by the cloud adapter; `printError` prints it so a user-reported
   * error finds the whole path in the server logs. Not a secret.
   */
  requestId?: string;

  constructor(
    message: string,
    code: string,
    status: number,
    details?: Record<string, unknown>,
    instructions?: { rule: string; text: string },
  ) {
    super(message);
    this.name = 'OrbitMapAPIError';
    this.code = code;
    this.canonicalCode = normalizeErrorCode(code);
    this.status = status;
    this.details = details;
    this.instructions = instructions;
  }

  /**
   * Build the error from the standard `{error: {code, message, status, details?}}` envelope.
   *
   * Anything ELSE the `error` object carries is folded into `details` rather than dropped:
   * the rich errors put their payload at the top level of `error` — the 403s' `required_role`
   * / `current_role` / `suggestion`, and the 409 `REASSIGN_CONFIRMATION_REQUIRED`'s
   * `task_id` / `task_number` / `task_title` / `current_owner`. Dropping those would leave the CLI
   * unable to ask the very question the server asked it to ask.
   */
  static fromResponse(body: ApiErrorBody): OrbitMapAPIError {
    const { code, message, status, details } = body.error;

    const extras: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body.error as Record<string, unknown>)) {
      if (key === 'code' || key === 'message' || key === 'status' || key === 'details') continue;
      extras[key] = value;
    }

    const merged =
      Object.keys(extras).length > 0 ? { ...(details ?? {}), ...extras } : details;

    return new OrbitMapAPIError(message, code, status, merged, body.instructions);
  }

  static fromFlatResponse(
    body: FlatApiErrorBody,
    httpStatus: number,
  ): OrbitMapAPIError {
    const message = body.message || body.error;
    const code = FLAT_ERROR_CODES[httpStatus] ?? 'USAGE_LIMIT';
    const details: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (key !== 'error' && key !== 'message') details[key] = value;
    }
    return new OrbitMapAPIError(
      message,
      code,
      httpStatus,
      Object.keys(details).length > 0 ? details : undefined,
    );
  }

  static workspaceNotFound(message?: string): OrbitMapAPIError {
    return new OrbitMapAPIError(
      message ||
        'No OrbitMap workspace found. Run `orbitmap init` to create one, or point at an ' +
          'existing workspace with --workspace <path> or ORBITMAP_WORKSPACE.',
      WORKSPACE_NOT_FOUND,
      404,
    );
  }

  /**
   * A client-side argument rejection (bad enum value, missing required input, unparsable
   * JSON, …), shaped exactly like a server validation error so `--json` consumers see one
   * envelope with `code`/`status`/`details` no matter who rejected the call.
   */
  static validation(
    message: string,
    details?: Record<string, unknown>,
  ): OrbitMapAPIError {
    return new OrbitMapAPIError(message, VALIDATION_ERROR, VALIDATION_STATUS, details);
  }

  static areaContextRequired(
    message?: string,
    details?: Record<string, unknown>,
  ): OrbitMapAPIError {
    return new OrbitMapAPIError(
      message ||
        'Area context is required. Pass --area <slug>, set ORBITMAP_AREA, or set a default ' +
          'area with `orbitmap init`.',
      AREA_CONTEXT_REQUIRED,
      400,
      details,
    );
  }

  static isApiErrorBody(body: unknown): body is ApiErrorBody {
    return (
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof (body as ApiErrorBody).error === 'object' &&
      (body as ApiErrorBody).error !== null &&
      typeof (body as ApiErrorBody).error.code === 'string' &&
      typeof (body as ApiErrorBody).error.message === 'string' &&
      typeof (body as ApiErrorBody).error.status === 'number'
    );
  }

  static isFlatApiErrorBody(body: unknown): body is FlatApiErrorBody {
    return (
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof (body as FlatApiErrorBody).error === 'string'
    );
  }
}
