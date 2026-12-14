import { randomUUID } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { CLI_VERSION } from '../agent-instructions.js';
import {
  AREA_CONTEXT_REQUIRED,
  OrbitMapAPIError,
  WORKSPACE_CONTEXT_REQUIRED,
} from '../errors.js';
import { loadConfig, resolveAuth, DEFAULT_API_URL, type OrbitMapConfig } from '../config.js';
import {
  areaContextHint,
  ORBITMAP_DIR,
  resolveArea,
  resolveWorkspaceId,
} from '../workspace-resolve.js';
import { isObjectNumber, isUuid, resolveTaskRef, stripPrefix } from '../id-resolve.js';
import type { WorkLogEntry } from '../work-log.js';
import type {
  DocumentImportStatus,
  DocumentScope,
  DocumentStatus,
  DocumentWriteLock,
  IdeaScope,
  WorkspaceAdapter,
} from './types.js';

/**
 * One correlation id per command invocation (= per process): every Agent API request the
 * command makes carries it as `X-Request-Id`, so a user-reported error id finds the whole
 * path in the server logs.
 */
const INVOCATION_REQUEST_ID = randomUUID();

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The server's echoed id, when it is a UUID; otherwise the one this invocation sent.
 * The value is printed to the terminal, so anything else (e.g. control characters from
 * a misbehaving proxy) is never trusted.
 */
function echoedRequestId(header: string | null | undefined): string {
  return header && UUID_PATTERN.test(header) ? header : INVOCATION_REQUEST_ID;
}

/** The id this invocation sends as `X-Request-Id`. */
export function invocationRequestId(): string {
  return INVOCATION_REQUEST_ID;
}

interface RequestOptions {
  body?: unknown;
  params?: Record<string, string | undefined>;
  /** Abort after this many milliseconds instead of the default 30s. */
  timeoutMs?: number;
}

/** How far an agent reaches: every workspace of its account (including later ones), or a
 *  ticked list. Only an `all` agent's key is worth reusing for another project. */
export type AgentAccessMode = 'all' | 'selected';

/** One workspace the agent reaches, as `GET /me` lists it — empty workspaces included. */
export interface MeWorkspace {
  id: string;
  name: string;
  slug: string;
  area_count: number;
}

/** `GET /me` (API 10.22.0): who the key is, how far it reaches, what it may create. */
export interface MeResponse {
  data: {
    agent: { id: string; name: string; slug: string; access_mode: AgentAccessMode };
    can_create_workspaces: boolean;
    workspaces: MeWorkspace[];
  };
}

/** `POST /workspaces` (API 10.22.0), 201. */
export interface CreatedWorkspaceResponse {
  data: { id: string; name: string; slug: string };
}

/**
 * 404s that are ABOUT THE DOCUMENT, not about a missing route.
 *
 * `presignedImport` / `presignedUpdate` negotiate: they call the presigned endpoint first
 * and return `null` — "fall back to the plain JSON endpoint" — when the server answers 404,
 * which is what a deployment without those routes does. The document's own refusals share
 * that status, and retrying them against the JSON endpoint only produces the same refusal a
 * second time, with the first one's wording lost. These codes are also the ones that NAME
 * the real cause, so hiding them behind a second attempt would bury it.
 *
 * Unknown 404 codes still fall back: an old server we have not met is the case negotiation
 * exists for.
 */
const DOCUMENT_REFUSAL_404_CODES: readonly string[] = [
  'DOCUMENT_NOT_FOUND',
  'DOCUMENT_NOT_REACHABLE',
  'NOT_SHARED',
  'WORKSPACE_NOT_FOUND',
  'AREA_NOT_FOUND',
];

/**
 * True when a 404 means "this endpoint is not deployed" rather than "this document is the
 * problem". The 403 refusals (`DOCUMENT_NOT_REACHABLE`, `DOCUMENT_NOT_WRITABLE`) never come
 * near this predicate — they are not 404 — and must not: both endpoints apply the same
 * write authorisation, so a fallback would be refused identically and only delay the answer.
 */
function isEndpointUnavailable(err: unknown): boolean {
  return (
    err instanceof OrbitMapAPIError &&
    err.status === 404 &&
    !DOCUMENT_REFUSAL_404_CODES.includes(err.canonicalCode)
  );
}

/**
 * The optimistic-lock pair of a metadata/status write, only the keys that were given: an
 * absent `base_version` means "no lock", and an explicit `undefined` on the wire would be
 * serialised away by JSON anyway — this keeps the body honest before it gets there.
 */
function lockFields(lock?: DocumentWriteLock): DocumentWriteLock {
  return {
    ...(lock?.base_version !== undefined ? { base_version: lock.base_version } : {}),
    ...(lock?.changelog !== undefined ? { changelog: lock.changelog } : {}),
  };
}

/**
 * A workspace binding that still lives in a config file as a **slug**, together with the
 * file it came from — everything {@link CloudAdapter.upgradeWorkspaceBinding} needs to
 * rewrite it into the id shape.
 *
 * Why the rewrite exists: a slug is derived from the workspace's human name and is
 * regenerated on every rename, so a folder connected before a rename sends a ref that no
 * longer resolves. Binding by UUID removes that failure mode for good, and doing it in
 * place means every config already on disk migrates itself on its next successful call
 * instead of waiting for someone to re-run `orbitmap init`.
 */
export interface WorkspaceBinding {
  /** The ref exactly as the file spells it today. */
  ref: string;
  /** Which config file supplied it — the project walk-up, or the machine-wide one. */
  source: 'project-config' | 'config';
  /** Absolute path of the project `.orbitmap/config.json`; absent for the global config. */
  file?: string;
}

export class CloudAdapter implements WorkspaceAdapter {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly area?: string;
  /**
   * Workspace **identity** (slug or uuid, never a path) from the separate workspace ladder
   * (`--workspace-id` → `ORBITMAP_WORKSPACE_ID` → project config `workspace` → global config
   * `workspace`; see `resolveWorkspaceId`). Independent of {@link CloudAdapter.area}: either,
   * both or neither may be set.
   */
  private readonly workspace?: string;
  /**
   * The slug-shaped binding this invocation is still running on, or `undefined` when there
   * is nothing to migrate. Set only for a ref that came from a config **file** — never for
   * `--workspace-id` / `ORBITMAP_WORKSPACE_ID`, which are per-invocation overrides and must
   * not be written anywhere. See {@link CloudAdapter.upgradeWorkspaceBinding}.
   */
  private readonly pendingBinding?: WorkspaceBinding;
  /** One upgrade attempt per process, set before the attempt so the `/areas` lookup the
   *  attempt itself makes cannot re-enter it. */
  private upgradeAttempted = false;
  /**
   * The areas the caller EXPLICITLY narrowed a LIST to (`--area a,b`, `ORBITMAP_AREA=a,b`),
   * already resolved by the one area ladder. Sent as the `area_id` query parameter.
   *
   * It is deliberately NOT {@link CloudAdapter.area}. The `X-Orbitmap-Area` header does not
   * narrow a list (API 9.0.0) — the CLI sends it on every call made from an area-mapped
   * directory, so honouring it there would leave `orbitmap tasks` answering with one area's
   * work. The header stays the context
   * for writes and single-entity reads; `area_id` is the only narrowing, and only an
   * explicit `--area` fills it.
   */
  private readonly areaFilter: string[];
  /**
   * Task reference → uuid, for the lifetime of this adapter. A command that touches the same
   * task twice (`dep add TS-a TS-b` resolves two, `status` then reads back) pays for one
   * `/tasks/by-number/{n}` lookup per distinct reference, not per call site.
   */
  private readonly taskIdCache = new Map<string, Promise<string>>();

  constructor(
    apiKey: string,
    area?: string,
    apiUrl?: string,
    workspace?: string,
    areaFilter?: string[],
    binding?: WorkspaceBinding,
  ) {
    this.apiKey = apiKey;
    this.area = area;
    this.workspace = workspace;
    this.areaFilter = areaFilter ?? [];
    if (binding) this.pendingBinding = binding;
    this.baseUrl = (apiUrl ?? DEFAULT_API_URL).replace(
      /\/$/,
      '',
    );
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);

    if (options?.params) {
      for (const [key, value] of Object.entries(options.params)) {
        if (value !== undefined) {
          url.searchParams.set(key, value);
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
      // Lets the server refuse a CLI older than its minimum with 426 CLI_UPGRADE_REQUIRED.
      // Agent API requests only — never the presigned R2 PUT or doc-cache downloads.
      'X-Orbitmap-Cli-Version': CLI_VERSION,
      'X-Request-Id': INVOCATION_REQUEST_ID,
    };

    // The two context headers are independent and both optional. The server resolves the
    // workspace from `X-Orbitmap-Workspace` first, then from the area, then by auto-detecting
    // a unique one — so a workspace-level command (intent, mission, idea, docs) run outside
    // any area directory works with the workspace header alone, and an area-only client
    // (everything before schema v2) keeps behaving exactly as it did.
    if (this.workspace) {
      headers['X-Orbitmap-Workspace'] = this.workspace;
    }

    if (this.area) {
      headers['X-Orbitmap-Area'] = this.area;
    }

    if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const timeoutMs = options?.timeoutMs ?? 30_000;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    // The server echoes the id it logged under; prefer that over what we sent.
    let requestId: string = INVOCATION_REQUEST_ID;

    try {
      const response = await fetch(url.toString(), {
        method,
        headers,
        body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      requestId = echoedRequestId(response.headers?.get?.('X-Request-Id'));

      // Handle 204 No Content — no body to parse
      if (response.status === 204) {
        return undefined as T;
      }

      const text = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        if (!response.ok) {
          throw new OrbitMapAPIError(
            `HTTP ${response.status}: ${text}`,
            'HTTP_ERROR',
            response.status,
          );
        }
        throw new OrbitMapAPIError(
          'Invalid JSON response from API',
          'PARSE_ERROR',
          response.status,
        );
      }

      if (!response.ok) {
        if (OrbitMapAPIError.isApiErrorBody(json)) {
          throw this.explainContextError(OrbitMapAPIError.fromResponse(json));
        }
        // Billing/usage-limit rejections (402, 429) use a flat shape where
        // `error` is a string — dispatch on the type of `error`, not status.
        if (OrbitMapAPIError.isFlatApiErrorBody(json)) {
          throw OrbitMapAPIError.fromFlatResponse(json, response.status);
        }
        throw new OrbitMapAPIError(
          `HTTP ${response.status}`,
          'HTTP_ERROR',
          response.status,
        );
      }

      // A successful call is the only safe moment to migrate the binding: the ref that is
      // on disk demonstrably works right now, so resolving it cannot pick up someone else's
      // workspace, and a failure for an unrelated reason (401, 404, a timeout) leaves the
      // file exactly as it was.
      await this.upgradeWorkspaceBinding();

      return json as T;
    } catch (error) {
      if (error instanceof OrbitMapAPIError) {
        error.requestId ??= requestId;
        throw error;
      }
      if (error instanceof DOMException && error.name === 'AbortError') {
        const timeoutError = new OrbitMapAPIError(
          `Request timed out after ${Math.round(timeoutMs / 1000)}s`,
          'TIMEOUT',
          0,
        );
        timeoutError.requestId = requestId;
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Add the client half of the story to the workspace-context errors the server can raise.
   * The API knows what it received; only the CLI knows what it *sent* and which knobs could
   * change that, and a bare "workspace context is required" is unactionable without it.
   * Every other error is returned untouched.
   *
   * `AREA_CONTEXT_REQUIRED` is here too. The CLI raises that code itself — with the areas of
   * the current workspace spelled out — but the *server* raises it as well, in HTTP terms
   * ("set the X-Orbitmap-Area header. Call GET /api/agent/areas"), and passing that text
   * through verbatim would give two different answers to one situation depending on which
   * side noticed first. The client-side advice is attached to both, and the server's own
   * sentence is kept (parenthesised) rather than dropped, because
   * it is the only part that says what the API actually objected to.
   */
  private explainContextError(error: OrbitMapAPIError): OrbitMapAPIError {
    // Dispatch on the canonical code, not the wire code: the API is renaming `PROJECT_*` to
    // `AREA_*` and both spellings must land here (see ERROR_CODE_ALIASES in errors.ts).
    if (
      error.canonicalCode !== WORKSPACE_CONTEXT_REQUIRED &&
      error.canonicalCode !== AREA_CONTEXT_REQUIRED
    ) {
      return error;
    }

    const sent: Record<string, unknown> = {};
    if (this.workspace) sent['X-Orbitmap-Workspace'] = this.workspace;
    if (this.area) sent['X-Orbitmap-Area'] = this.area;

    if (error.canonicalCode === AREA_CONTEXT_REQUIRED) {
      const { message, mappedDirectories } = areaContextHint();
      return new OrbitMapAPIError(
        `${message} (The API added: ${error.message})`,
        error.code,
        error.status,
        {
          ...error.details,
          ...(mappedDirectories.length > 0
            ? { mapped_directories: mappedDirectories }
            : {}),
          ...(Object.keys(sent).length > 0 ? { sent_context: sent } : {}),
        },
        error.instructions,
      );
    }

    const hint =
      error.canonicalCode === WORKSPACE_CONTEXT_REQUIRED
        ? 'Name a workspace with --workspace-id <slug-or-uuid>, ORBITMAP_WORKSPACE_ID, or a ' +
          `"workspace_id" in ${ORBITMAP_DIR}/config.json.`
        : 'The workspace and the area disagree — check --workspace-id/--area, ' +
          `ORBITMAP_WORKSPACE_ID/ORBITMAP_AREA and ${ORBITMAP_DIR}/config.json.`;

    return new OrbitMapAPIError(
      `${error.message} ${hint}`,
      error.code,
      error.status,
      {
        ...error.details,
        ...(Object.keys(sent).length > 0 ? { sent_context: sent } : {}),
      },
      error.instructions,
    );
  }

  // ── Context ──

  async getContext(areaId?: string) {
    return this.request('GET', '/context', {
      params: { area_id: areaId },
    });
  }

  /**
   * The area this client was constructed with (`--area` → `ORBITMAP_AREA` →
   * `.orbitmap/link.json` → nearest project `.orbitmap/config.json` that sets `area` →
   * global config `area` (deprecated) — the one ladder, `resolveArea` in
   * `workspace-resolve.ts`, applied by `createClient`). No request is made.
   */
  async getDefaultArea(): Promise<string | undefined> {
    return this.area;
  }

  /**
   * The workspace identity this client sends as `X-Orbitmap-Workspace`, or `undefined` when
   * none resolved (in which case the server derives one from the area or auto-detects it).
   * No request is made.
   */
  getWorkspaceId(): string | undefined {
    return this.workspace;
  }

  /**
   * Rewrite a slug-shaped workspace binding into the id shape, in place, once.
   *
   * Called from {@link CloudAdapter.request} after a **successful** response, which is the
   * only moment where the ref on disk has just been proven to work — so resolving it cannot
   * silently pick up a different workspace, and a call that failed for an unrelated reason
   * (401, a 404 about some task, a timeout) leaves the file untouched and tries again next
   * time. One attempt per process either way, so the extra `/areas` lookup is paid once per
   * config, not once per command.
   *
   * **It only ever writes an id it has just read back from the API, matched exactly against
   * the configured ref.** Nothing is written when the slug matches no visible workspace —
   * which is precisely the renamed-workspace case, where the server answered from the key's
   * pinned workspace rather than from the slug. Guessing there ("there is only one
   * workspace, it must be that one") would burn the guess into a UUID, and a UUID has no
   * safety net: the server falls back to the key's pinned workspace for an unresolvable
   * *slug* only, deliberately, because falling back on an exact identity would silently redirect a
   * write. A stale slug keeps working forever; a wrong id 404s. So the slug stays, and the
   * config migrates the day someone re-runs `orbitmap init`.
   *
   * A ref that is already a UUID needs no lookup at all — the call that just succeeded sent
   * it as `X-Orbitmap-Workspace`, so the server resolved it — and is simply moved into its
   * own field. Its `workspace` label is left as-is rather than invented.
   *
   * Errors are swallowed on purpose: the command that triggered this has already produced
   * its answer, and a read-only checkout or a lost race must not turn it into a failure.
   */
  private async upgradeWorkspaceBinding(): Promise<void> {
    const pending = this.pendingBinding;
    if (!pending || this.upgradeAttempted) return;
    // Set before anything else: the `/areas` lookup below goes through `request()` and
    // would otherwise re-enter this method for its own successful response.
    this.upgradeAttempted = true;

    try {
      const bound = isUuid(pending.ref)
        ? { id: pending.ref }
        : await this.lookupWorkspace(pending.ref);
      if (!bound) return;

      const patch: OrbitMapConfig = {
        workspace_id: bound.id,
        ...(bound.slug ? { workspace: bound.slug } : {}),
      };

      // Imported here rather than at module load: this is a once-per-config path, and
      // `config.ts` owns the merge (unknown keys survive) plus the atomic temp-file write.
      const { saveGlobalConfig, saveProjectConfig } = await import('../config.js');

      if (pending.source === 'project-config' && pending.file) {
        // <root>/.orbitmap/config.json → <root>, which is what `saveProjectConfig` takes.
        await saveProjectConfig(patch, dirname(dirname(pending.file)));
      } else if (pending.source === 'config') {
        await saveGlobalConfig(patch);
      }
    } catch {
      // Best effort, by construction. The next successful call tries again.
    }
  }

  /**
   * The workspace `ref` names, as `GET /areas` reports it — the same call `orbitmap init`
   * uses to map slugs to workspaces, and the only one that returns workspace identity at
   * all (every entry carries a nested `workspace`).
   *
   * Exact match on slug or id, case-insensitively. `undefined` — never a best guess — when
   * nothing matches, and when the workspace has no areas and therefore appears nowhere.
   */
  private async lookupWorkspace(ref: string): Promise<{ id: string; slug?: string } | undefined> {
    const body = await this.request<{ data?: unknown }>('GET', '/areas');
    const rows = Array.isArray(body?.data) ? body.data : [];
    const wanted = ref.trim().toLowerCase();

    for (const row of rows) {
      if (typeof row !== 'object' || row === null) continue;
      const ws = (row as { workspace?: { id?: unknown; slug?: unknown } | null }).workspace;
      if (!ws || typeof ws.id !== 'string' || !ws.id) continue;

      const slug = typeof ws.slug === 'string' && ws.slug ? ws.slug : undefined;
      if (ws.id.toLowerCase() === wanted || slug?.toLowerCase() === wanted) {
        return { id: ws.id, ...(slug ? { slug } : {}) };
      }
    }

    return undefined;
  }

  /**
   * The `area_id` query value for a LIST: what the caller explicitly asked for, falling back
   * to the areas the ladder resolved from `--area` / `ORBITMAP_AREA`.
   *
   * Comma-joined, exactly as the API's own parser expects. `undefined` — never an empty string — when
   * nothing narrows, so the request carries no `area_id` at all and the answer spans every
   * area the key reaches.
   */
  private listAreaParam(areaId?: string | string[]): string | undefined {
    const explicit = Array.isArray(areaId) ? areaId : areaId ? [areaId] : [];
    const refs = explicit.length > 0 ? explicit : this.areaFilter;
    const joined = refs
      .flatMap((ref) => ref.split(','))
      .map((ref) => ref.trim())
      .filter((ref) => ref !== '')
      .join(',');

    return joined === '' ? undefined : joined;
  }

  /** `limit` / `cursor`, the two paging params every list shares. */
  private pagingParams(options?: { limit?: string | number; cursor?: string }): {
    limit: string | undefined;
    cursor: string | undefined;
  } {
    return {
      limit: options?.limit === undefined ? undefined : String(options.limit),
      cursor: options?.cursor,
    };
  }

  // ── Tasks ──

  /**
   * `GET /tasks` — every area the key reaches and every assignee, unless a filter says
   * otherwise (API 9.0.0).
   *
   * `areaId` accepts one ref or several; several are comma-joined, which is the only way to
   * narrow to two areas without two calls. `agentId` (`me`, a slug or a uuid), `unassigned`
   * and `all` are the owner scope — `all` names the default rather than escaping one.
   * `intentId` / `missionId` take a uuid, `IN-xxxxxx`/`MS-xxxxxx` or the bare code.
   */
  async getTasks(options?: {
    status?: string;
    priority?: string;
    areaId?: string | string[];
    orbit?: string;
    intentId?: string;
    missionId?: string;
    agentId?: string;
    unassigned?: boolean;
    all?: boolean;
    limit?: string | number;
    cursor?: string;
  }) {
    return this.request('GET', '/tasks', {
      params: {
        status: options?.status,
        priority: options?.priority,
        area_id: this.listAreaParam(options?.areaId),
        orbit_id: options?.orbit,
        intent_id: options?.intentId,
        mission_id: options?.missionId,
        agent_id: options?.agentId,
        unassigned: options?.unassigned ? '1' : undefined,
        all: options?.all ? '1' : undefined,
        ...this.pagingParams(options),
      },
    });
  }

  /**
   * Resolve any task reference — uuid, `TS-a2b3c4` or the bare code — to the uuid the task
   * endpoints require. A uuid costs no extra request; see `id-resolve.ts` for why tasks need
   * this at all when every other entity resolves its prefix server-side.
   */
  private taskId(ref: string): Promise<string> {
    const trimmed = ref.trim();
    if (!isObjectNumber(trimmed)) return Promise.resolve(trimmed);

    const cached = this.taskIdCache.get(trimmed);
    if (cached) return cached;

    // The *promise* is cached, not the resolved value, so callers that resolve two references
    // concurrently (`dep add TS-a TS-a`) share one in-flight lookup instead of racing past an
    // entry that is only written after the await.
    const pending = resolveTaskRef(trimmed, this);
    this.taskIdCache.set(trimmed, pending);
    // A failed lookup must not be cached: the next command run should retry, not replay the
    // rejection for the lifetime of this adapter.
    pending.catch(() => this.taskIdCache.delete(trimmed));
    return pending;
  }

  async getTask(taskId: string) {
    // A by-number reference is answered by the by-number endpoint directly: resolving to a
    // uuid first and then fetching would be two requests for the same body.
    const trimmed = taskId.trim();
    if (isObjectNumber(trimmed)) return this.getTaskByNumber(stripPrefix(trimmed));
    return this.request('GET', `/tasks/${trimmed}`);
  }

  async getTaskByNumber(taskNumber: string) {
    return this.request('GET', `/tasks/by-number/${taskNumber}`);
  }

  /**
   * `POST /tasks/{id}/start`, or `POST /tasks/start` to let the server auto-pick.
   *
   * `confirmReassign` is the USER's answer to a 409 `REASSIGN_CONFIRMATION_REQUIRED`
   * travelling back: it reassigns a task that belongs to another agent and starts it in one
   * call. It is never sent on its own initiative — see `askToTakeOver` in
   * `src/commands/start.ts`. Auto-confirming would turn "ask before taking someone else's
   * work" into theatre.
   */
  async startTask(taskId?: string, options?: { confirmReassign?: boolean }) {
    const body = options?.confirmReassign ? { confirm_reassign: true } : undefined;

    if (taskId) {
      return this.request('POST', `/tasks/${await this.taskId(taskId)}/start`, { body });
    }
    return this.request('POST', '/tasks/start', { body });
  }

  async updateTaskStatus(
    taskId: string,
    status?: string,
    deliveryStatus?: string | null,
    // `force` is deliberately ignored in cloud mode: the API already allows
    // any→any status transitions, so honouring the flag means doing nothing. It is NOT
    // put on the wire — an unknown request field would be contract drift with the
    // Agent API. The parameter exists only so commands never branch on the mode.
    _force?: boolean,
  ) {
    const body: Record<string, unknown> = {};
    if (status !== undefined) body.status = status;
    if (deliveryStatus !== undefined) body.delivery_status = deliveryStatus;
    return this.request('PATCH', `/tasks/${await this.taskId(taskId)}/status`, { body });
  }

  async createSubtasks(
    parentId: string,
    subtasks: Array<{
      title: string;
      description?: string;
      priority?: string;
      estimated_effort?: string;
    }>,
  ) {
    // `/split` creates ordinary tasks in the parent's intent, which the parent then
    // waits for.
    return this.request('POST', `/tasks/${await this.taskId(parentId)}/split`, {
      body: { subtasks },
    });
  }

  async createTask(data: {
    title: string;
    description?: string;
    status?: string;
    priority?: string;
    agent_instructions?: string;
    branch_name?: string;
    estimated_effort?: string;
    agent_id?: string;
    area_id?: string;
    source_issue_id?: string;
    intent_id?: string;
    mission_id?: string;
    orbit_id?: string | null;
  }) {
    return this.request('POST', '/tasks', { body: data });
  }

  async editTaskContent(
    taskId: string,
    data: {
      title?: string;
      description?: string;
      agent_instructions?: string;
      priority?: string;
      estimated_effort?: string;
      branch_name?: string;
    },
  ) {
    return this.request('PATCH', `/tasks/${await this.taskId(taskId)}/content`, {
      body: data,
    });
  }

  // ── Assignment ──

  async assignTask(
    taskId: string,
    assignment: { agent_id: string } | { user_id: number },
    options?: { confirmReassign?: boolean },
  ) {
    return this.request('PATCH', `/tasks/${await this.taskId(taskId)}/assign`, {
      body: options?.confirmReassign ? { ...assignment, confirm_reassign: true } : assignment,
    });
  }

  async assignItem(
    objectType: 'task' | 'issue' | 'idea' | 'intent',
    objectId: string,
    assignment: { agent_id: string } | { user_id: number },
    options?: { confirmReassign?: boolean },
  ) {
    const segments: Record<string, string> = {
      task: 'tasks',
      issue: 'issues',
      idea: 'ideas',
      intent: 'intents',
    };
    // Tasks only: `/issues|ideas|intents/{id}/assign` resolve a prefixed ID server-side, so
    // their reference is passed through untouched (stripping it would break them).
    const ref = objectType === 'task' ? await this.taskId(objectId) : objectId;
    // `confirm_reassign` (API 10.9.0) is a task-only takeover flag; the command layer
    // refuses it for the other three types before a request is ever built, so it is safe
    // to fold it into the body unconditionally here.
    const body = options?.confirmReassign
      ? { ...assignment, confirm_reassign: true }
      : assignment;
    return this.request('PATCH', `/${segments[objectType]}/${ref}/assign`, {
      body,
    });
  }

  // ── Task Dependencies ──

  async addTaskDependency(
    taskId: string,
    data: { target_task_id: string; type?: string; note?: string },
  ) {
    // Both ends are task references and both may be prefixed — the target travels in the body
    // rather than the path, so it needs resolving just like the path id.
    const [id, targetTaskId] = await Promise.all([
      this.taskId(taskId),
      this.taskId(data.target_task_id),
    ]);
    return this.request('POST', `/tasks/${id}/dependencies`, {
      body: { ...data, target_task_id: targetTaskId },
    });
  }

  async removeTaskDependency(
    taskId: string,
    targetTaskId: string,
    type?: string,
  ) {
    const [id, target] = await Promise.all([
      this.taskId(taskId),
      this.taskId(targetTaskId),
    ]);
    return this.request('DELETE', `/tasks/${id}/dependencies/${target}`, {
      params: { type },
    });
  }

  // ── Logs ──

  async logWork(
    taskId: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ) {
    return this.request('POST', `/tasks/${await this.taskId(taskId)}/logs`, {
      body: { type, content, metadata },
    });
  }

  async logIntentWork(
    idOrNumber: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ) {
    // No client-side resolution: `/intents/{id_or_number}/logs` accepts a uuid, an `IN-`
    // display number or a bare code and resolves it server-side, exactly like every other
    // intent route (see `tests/reference-passthrough.test.ts`).
    return this.request('POST', `/intents/${idOrNumber}/logs`, {
      body: { type, content, metadata },
    });
  }

  async logMissionWork(
    idOrNumber: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ) {
    return this.request('POST', `/missions/${idOrNumber}/logs`, {
      body: { type, content, metadata },
    });
  }

  // ── Documents ──

  async getDocuments(options?: {
    type?: string;
    search?: string;
    areaId?: string | string[];
    status?: string;
    limit?: string | number;
    cursor?: string;
  }) {
    return this.request('GET', '/documents', {
      params: {
        type: options?.type,
        search: options?.search,
        status: options?.status,
        area_id: this.listAreaParam(options?.areaId),
        ...this.pagingParams(options),
      },
    });
  }

  async getDocument(idOrSlug: string, mode?: 'inline' | 'file', options?: { full?: boolean; section?: string }) {
    return this.request('GET', `/documents/${idOrSlug}`, {
      params: {
        mode,
        full: options?.full ? 'true' : undefined,
        section: options?.section,
      },
    });
  }

  async importDocument(data: {
    title: string;
    type: string;
    content: string;
    source_path?: string;
    context?: string;
    workspace_id?: string;
    scope?: DocumentScope;
    status?: DocumentImportStatus;
  }) {
    return this.request('POST', '/documents', { body: data });
  }

  async updateDocument(
    idOrSlug: string,
    content: string,
    changelog?: string,
    context?: string,
  ) {
    return this.request('PUT', `/documents/${idOrSlug}`, {
      // `context` only when `--context` was passed: the server updates the field whenever
      // the key is PRESENT, so sending it unconditionally would wipe the when-to-use hint
      // of every document a plain `doc-update` touches.
      body: {
        content,
        changelog,
        ...(context !== undefined ? { context } : {}),
      },
    });
  }

  async patchDocument(
    idOrSlug: string,
    operations: Array<Record<string, unknown>>,
    baseVersion: number,
    changelog?: string,
    dryRun?: boolean,
    context?: string,
  ) {
    return this.request('PATCH', `/documents/${idOrSlug}`, {
      // `dry_run` only when asked: the field is `sometimes|boolean` server-side, and a
      // literal `dry_run: false` on every ordinary patch would be noise on the wire.
      // `context` follows the same present-means-write rule as the PUT above.
      body: {
        base_version: baseVersion,
        operations,
        changelog,
        ...(dryRun ? { dry_run: true } : {}),
        ...(context !== undefined ? { context } : {}),
      },
    });
  }

  /**
   * `PATCH /documents/{id_or_slug}/metadata` — the columns only: no storage write, no
   * `version` bump, no TOC regeneration (that is what `PUT /documents/{id_or_slug}` is
   * for). Every field travels only when the flag was given — the server writes whatever
   * key is PRESENT, so sending `context` unconditionally would wipe the when-to-use hint
   * of every document a `--title`-only call touches.
   */
  async updateDocumentMetadata(
    idOrSlug: string,
    data: { title?: string; type?: string; context?: string } & DocumentWriteLock,
  ) {
    return this.request('PATCH', `/documents/${idOrSlug}/metadata`, {
      body: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.type !== undefined ? { type: data.type } : {}),
        ...(data.context !== undefined ? { context: data.context } : {}),
        ...lockFields(data),
      },
    });
  }

  /**
   * `PATCH /documents/{id_or_slug}/status` — see the interface. The lock pair follows the
   * same present-means-sent rule as every optional document field.
   */
  async setDocumentStatus(idOrSlug: string, status: DocumentStatus, lock?: DocumentWriteLock) {
    return this.request('PATCH', `/documents/${idOrSlug}/status`, {
      body: { status, ...lockFields(lock) },
    });
  }

  // ── Presigned URL upload ──

  async requestUploadUrl(data: {
    title: string;
    type: string;
    filename?: string;
    source_path?: string;
    context?: string;
    workspace_id?: string;
    scope?: DocumentScope;
    status?: DocumentImportStatus;
  }) {
    return this.request<{
      data: {
        upload_id: string;
        document_id: string;
        presigned_url: string;
        storage_path: string;
        expires_at: string;
      };
    }>('POST', '/documents/upload-url', { body: data });
  }

  async confirmUpload(uploadId: string) {
    return this.request<{
      data: {
        document_id: string;
        slug: string;
        imported: boolean;
        status?: string;
      };
    }>('POST', '/documents/confirm-upload', {
      body: { upload_id: uploadId },
    });
  }

  async requestUpdateUploadUrl(
    idOrSlug: string,
    changelog?: string,
    context?: string,
  ) {
    return this.request<{
      data: {
        upload_id: string;
        document_id: string;
        version: number;
        presigned_url: string;
        storage_path: string;
        expires_at: string;
      };
    }>('POST', `/documents/${idOrSlug}/upload-url`, {
      // The presigned PUT carries the file body and nothing else, so everything ABOUT the
      // write has to travel on this negotiation call — the server parks it with the upload
      // record and applies it in `confirm-upload`. `context` dropped here is `context`
      // silently lost.
      body: {
        ...(changelog ? { changelog } : {}),
        ...(context !== undefined ? { context } : {}),
      },
    });
  }

  async confirmUpdateUpload(
    idOrSlug: string,
    uploadId: string,
  ) {
    return this.request<{
      data: {
        document_id: string;
        version: number;
        updated: boolean;
      };
    }>('POST', `/documents/${idOrSlug}/confirm-upload`, {
      body: { upload_id: uploadId },
    });
  }

  async uploadToPresignedUrl(
    presignedUrl: string,
    filePath: string,
    onProgress?: (bytesUploaded: number, totalBytes: number) => void,
  ): Promise<void> {
    const stat = statSync(filePath);
    const totalBytes = stat.size;
    const ext = extname(filePath).toLowerCase();
    const contentType = ext === '.md' ? 'text/markdown' : 'application/octet-stream';

    const stream = createReadStream(filePath);

    // Collect chunks for progress tracking and body assembly
    const chunks: Buffer[] = [];
    let bytesRead = 0;

    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      bytesRead += buf.length;
      onProgress?.(bytesRead, totalBytes);
    }

    const body = Buffer.concat(chunks);

    const response = await fetch(presignedUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(totalBytes),
      },
      body,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new OrbitMapAPIError(
        `R2 upload failed: HTTP ${response.status} — ${text.slice(0, 200)}`,
        'UPLOAD_FAILED',
        response.status,
      );
    }
  }

  /**
   * Attempts presigned URL upload for a new document.
   * Returns null if the endpoint is not available (404), signaling caller to fall back.
   */
  async presignedImport(
    filePath: string,
    data: {
      title: string;
      type: string;
      source_path?: string;
      context?: string;
      workspace_id?: string;
      scope?: DocumentScope;
      status?: DocumentImportStatus;
    },
    onProgress?: (bytesUploaded: number, totalBytes: number) => void,
  ): Promise<{
    data: { document_id: string; slug: string; imported: boolean; status?: string };
    upload_method: string;
  } | null> {
    let uploadResponse;
    try {
      uploadResponse = await this.requestUploadUrl({
        title: data.title,
        type: data.type,
        filename: basename(filePath),
        source_path: data.source_path,
        context: data.context,
        workspace_id: data.workspace_id,
        // The scope declaration has to travel on BOTH creation paths. Sent only on the JSON
        // body, it would be dropped on the presigned path and the document created at
        // whatever scope the ambient area implied.
        scope: data.scope,
        // Same road for the initial status: the server parks it with the upload record on
        // `upload-url` and applies it in `confirm-upload` (the PUT carries only the body).
        status: data.status,
      });
    } catch (err) {
      if (isEndpointUnavailable(err)) {
        return null; // endpoint not available — fallback
      }
      throw err;
    }

    await this.uploadToPresignedUrl(
      uploadResponse.data.presigned_url,
      filePath,
      onProgress,
    );

    const confirmed = await this.confirmUpload(uploadResponse.data.upload_id);
    return { data: confirmed.data, upload_method: 'presigned' };
  }

  /**
   * Attempts presigned URL upload for updating a document.
   * Returns null if the endpoint is not available (404), signaling caller to fall back.
   */
  async presignedUpdate(
    idOrSlug: string,
    filePath: string,
    changelog?: string,
    context?: string,
    onProgress?: (bytesUploaded: number, totalBytes: number) => void,
  ): Promise<{
    data: { document_id: string; version: number; updated: boolean };
    upload_method: string;
  } | null> {
    let uploadResponse;
    try {
      uploadResponse = await this.requestUpdateUploadUrl(idOrSlug, changelog, context);
    } catch (err) {
      if (isEndpointUnavailable(err)) {
        return null; // endpoint not available — fallback
      }
      throw err;
    }

    await this.uploadToPresignedUrl(
      uploadResponse.data.presigned_url,
      filePath,
      onProgress,
    );

    const confirmed = await this.confirmUpdateUpload(
      idOrSlug,
      uploadResponse.data.upload_id,
    );
    return { data: confirmed.data, upload_method: 'presigned' };
  }

  // ── Document sharing ──

  async shareDocument(
    documentId: string,
    areaId: string,
    agentIds?: string[],
  ) {
    return this.request('POST', `/documents/${documentId}/share`, {
      body: { area_id: areaId, agent_ids: agentIds },
    });
  }

  async unshareDocument(
    documentId: string,
    areaId: string,
    confirmWorkspaceScope?: boolean,
  ) {
    // The server reads the confirmation from the JSON body OR the query string. It is sent
    // in both because a DELETE body is the one payload intermediaries (proxies, CDNs) are
    // allowed to drop, and losing it turns a confirmed detach into an unrefusable
    // `LAST_AREA_DETACH` 409 with no way for the caller to get past it. Same value in both
    // places, so there is nothing to disagree about.
    return this.request(
      'DELETE',
      `/documents/${documentId}/share/${areaId}`,
      confirmWorkspaceScope
        ? {
            body: { confirm_workspace_scope: true },
            params: { confirm_workspace_scope: 'true' },
          }
        : undefined,
    );
  }

  async setDocumentVisibility(
    documentId: string,
    areaId: string,
    agentIds: string[],
  ) {
    return this.request(
      'PUT',
      `/documents/${documentId}/share/${areaId}/visibility`,
      { body: { agent_ids: agentIds } },
    );
  }

  // ── Identity and workspaces (API 10.22.0) ──

  /**
   * `GET /me` — the key's agent, its access mode and every workspace it reaches. Needs no
   * workspace or area context, so `init` can ask it before anything is known. Raw envelope,
   * like every other method; a server older than 10.22.0 answers 404.
   */
  async getMe(options?: { timeoutMs?: number }): Promise<MeResponse> {
    return this.request<MeResponse>('GET', '/me', {
      ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    });
  }

  /**
   * `POST /workspaces` — only an all-workspaces agent whose owner may create workspaces gets
   * a 201; otherwise 403 `ACCESS_DENIED` / `OWNER_CANNOT_CREATE_WORKSPACE`, or 409
   * `WORKSPACE_SLUG_TAKEN` for an explicit slug already in use. The server slugifies (and,
   * without a slug, de-duplicates) on its side.
   */
  async createWorkspace(data: { name: string; slug?: string }): Promise<CreatedWorkspaceResponse> {
    return this.request<CreatedWorkspaceResponse>('POST', '/workspaces', { body: data });
  }

  // ── Areas ──

  async getAreas() {
    return this.request('GET', '/areas');
  }

  async getAreaMembers(areaId: string) {
    return this.request('GET', `/areas/${areaId}/members`);
  }

  async getAreaOverview(areaId: string) {
    return this.request('GET', `/areas/${areaId}/overview`);
  }

  async createArea(data: {
    name: string;
    description?: string;
    slug?: string;
    workspace_id?: string;
    git_url?: string;
  }) {
    // `data` is forwarded as the raw body, so an omitted `git_url` (`undefined`) is dropped
    // by `JSON.stringify` — never sent as an explicit `null` — with no extra handling needed.
    return this.request('POST', '/areas', { body: data });
  }

  async reportOnboardingScan(data: {
    verdict: 'nothing-to-read' | 'scan-complete';
    workspace_id?: string;
  }) {
    return this.request('POST', '/onboarding/scan', { body: data });
  }

  // ── Issues ──

  async registerIssue(data: {
    title: string;
    description: string;
    severity?: string;
    related_task_id?: string;
    intent_id?: string;
  }) {
    return this.request('POST', '/issues', { body: data });
  }

  async listIssues(options?: {
    status?: string;
    severity?: string;
    areaId?: string | string[];
    intentId?: string;
    limit?: string | number;
    cursor?: string;
  }) {
    return this.request('GET', '/issues', {
      params: {
        status: options?.status,
        severity: options?.severity,
        area_id: this.listAreaParam(options?.areaId),
        intent_id: options?.intentId,
        ...this.pagingParams(options),
      },
    });
  }

  /**
   * `GET /issues/{id_or_number}` — the single issue-read route. It accepts a uuid, a bare
   * six-char code or the prefixed `IS-xxxxxx` form; the server strips the prefix and resolves
   * the number workspace-scoped. There is no `/issues/by-number/{n}` route — never add one.
   */
  async getIssue(idOrNumber: string) {
    return this.request('GET', `/issues/${idOrNumber}`);
  }

  /** `PATCH /issues/{id_or_number}/content` — mirrors `editTaskContent`. */
  async editIssueContent(
    idOrNumber: string,
    data: { title?: string; description?: string; severity?: string },
  ) {
    return this.request('PATCH', `/issues/${idOrNumber}/content`, {
      body: data,
    });
  }

  /**
   * `PATCH /issues/{id_or_number}/status` — the only issue-write route besides `/link` and
   * `/assign`. `issue resolve` rides on it too: the API has no `/issues/{id}/resolve`.
   */
  async updateIssueStatus(idOrNumber: string, data: {
    status: string;
    resolution?: string;
    resolved_task_id?: string;
    delivery_status?: string | null;
  }) {
    return this.request('PATCH', `/issues/${idOrNumber}/status`, {
      body: data,
    });
  }

  /** `POST /issues/{id_or_number}/logs` — a work log entry against an issue. */
  async logIssueWork(
    idOrNumber: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ) {
    return this.request('POST', `/issues/${idOrNumber}/logs`, {
      body: { type, content, metadata },
    });
  }

  // ── Vibes ──

  async logVibe(data: {
    content: string;
    type: string;
    title?: string;
    task_id?: string;
  }) {
    return this.request('POST', '/vibes', { body: data });
  }

  async listVibes(options?: {
    type?: string;
    since?: string;
    areaId?: string | string[];
    limit?: string | number;
    cursor?: string;
  }) {
    return this.request('GET', '/vibes', {
      params: {
        type: options?.type,
        since: options?.since,
        area_id: this.listAreaParam(options?.areaId),
        ...this.pagingParams(options),
      },
    });
  }

  async getVibe(id: string) {
    return this.request('GET', `/vibes/${id}`);
  }

  async updateVibe(id: string, data: {
    type?: string;
    title?: string;
    content?: string;
    metadata?: Record<string, unknown>;
  }) {
    return this.request('PATCH', `/vibes/${id}`, { body: data });
  }

  /**
   * `DELETE /vibes/{id}` — uuid or `VB-xxxxxx`, resolved server-side like every other
   * vibe route. No body: the confirmation is a CLI-side gate, not a request field.
   */
  async deleteVibe(id: string) {
    return this.request('DELETE', `/vibes/${id}`);
  }

  // ── Ideas ──

  async listIdeas(options?: {
    status?: string;
    priority?: string;
    areaId?: string | string[];
    limit?: string | number;
    cursor?: string;
  }) {
    return this.request('GET', '/ideas', {
      params: {
        status: options?.status,
        priority: options?.priority,
        area_id: this.listAreaParam(options?.areaId),
        ...this.pagingParams(options),
      },
    });
  }

  /**
   * `GET /ideas/{id_or_number}` — accepts a uuid, a bare code or `ID-xxxxxx`; the server
   * strips the prefix and resolves the number. There is no `/ideas/by-number/{n}` route.
   */
  async getIdea(idOrNumber: string) {
    return this.request('GET', `/ideas/${idOrNumber}`);
  }

  /**
   * `POST /ideas`, with `scope` in the BODY.
   *
   * The server resolves the destination top-down: `scope: 'workspace'` (workspace level, no
   * area link) → body/query `area_id` → the `X-Orbitmap-Area` header → no area context at
   * all (workspace level). `scope: 'workspace'` therefore outranks the ambient area header,
   * which is why `--workspace` does not need to strip it — and must not, since that header
   * is also how the server resolves *which workspace* when no `X-Orbitmap-Workspace` is set.
   * `scope: 'workspace'` together with a non-empty `area_id` is a 422; the CLI never sends
   * `area_id` here.
   */
  async createIdea(data: {
    content: string;
    title?: string;
    priority?: string;
    metadata?: Record<string, unknown>;
    scope?: IdeaScope;
  }) {
    return this.request('POST', '/ideas', { body: data });
  }

  /** `PATCH /ideas/{id_or_number}/status`. */
  async updateIdeaStatus(idOrNumber: string, data: { status: string }) {
    return this.request('PATCH', `/ideas/${idOrNumber}/status`, { body: data });
  }

  /**
   * `PATCH /ideas/{id_or_number}/content` — the same `{id_or_number}` slot as the status
   * route: a uuid, `ID-xxxxxx` or the bare code, resolved server-side. The idea's status
   * is NOT accepted here; it keeps its own endpoint.
   */
  async editIdeaContent(
    idOrNumber: string,
    data: { title?: string; content?: string; priority?: string },
  ) {
    return this.request('PATCH', `/ideas/${idOrNumber}/content`, { body: data });
  }

  // ── Orbits ──

  async listOrbits(options?: { areaId?: string; workspaceId?: string }) {
    return this.request('GET', '/orbits', {
      params: {
        area_id: options?.areaId,
        workspace_id: options?.workspaceId,
      },
    });
  }

  async getOrbit(idOrSlug: string) {
    return this.request('GET', `/orbits/${idOrSlug}`);
  }

  async createOrbit(data: {
    name: string;
    description?: string;
    color?: string;
    area_ids?: string[];
  }) {
    return this.request('POST', '/orbits', { body: data });
  }

  async updateOrbit(
    idOrSlug: string,
    data: {
      name?: string;
      description?: string;
      status?: string;
      color?: string;
    },
  ) {
    return this.request('PATCH', `/orbits/${idOrSlug}`, { body: data });
  }

  async getOrbitItems(
    orbitIdOrSlug: string,
    options?: { type?: string },
  ) {
    return this.request('GET', `/orbits/${orbitIdOrSlug}/items`, {
      params: { object_type: options?.type },
    });
  }

  async orbitAttach(
    orbitIdOrSlug: string,
    data: { object_type: string; object_id: string; note?: string },
  ) {
    return this.request('POST', `/orbits/${orbitIdOrSlug}/items`, {
      body: { action: 'attach', ...data },
    });
  }

  async orbitDetach(
    orbitIdOrSlug: string,
    data: { object_type: string; object_id: string },
  ) {
    return this.request('POST', `/orbits/${orbitIdOrSlug}/items`, {
      body: { action: 'detach', ...data },
    });
  }

  async addOrbitArea(orbitIdOrSlug: string, areaId: string) {
    return this.request('POST', `/orbits/${orbitIdOrSlug}/areas`, {
      body: { area_id: areaId },
    });
  }

  async removeOrbitArea(orbitIdOrSlug: string, areaId: string) {
    return this.request(
      'DELETE',
      `/orbits/${orbitIdOrSlug}/areas/${areaId}`,
    );
  }

  async addOrbitDependency(
    orbitIdOrSlug: string,
    data: { target_orbit_id: string; note?: string },
  ) {
    return this.request('POST', `/orbits/${orbitIdOrSlug}/dependencies`, {
      body: data,
    });
  }

  // ── Intents ──

  async listIntents(options?: {
    status?: string;
    missionId?: string;
    limit?: string | number;
    cursor?: string;
  }) {
    return this.request('GET', '/intents', {
      params: {
        status: options?.status,
        mission_id: options?.missionId,
        ...this.pagingParams(options),
      },
    });
  }

  async getIntent(
    idOrNumber: string,
    options?: { logs?: boolean; bundle?: boolean; slim?: boolean },
  ) {
    return this.request('GET', `/intents/${idOrNumber}`, {
      params: {
        // `?logs=0` (API 10.0.0) skips the embedded work-log tail. The default —
        // no parameter at all — returns the full body.
        logs: options?.logs === false ? '0' : undefined,
        // `?bundle=0` (API 10.1.0) strips the context bundle show embeds by default.
        bundle: options?.bundle === false ? '0' : undefined,
        // `?slim=1` (API 10.1.0) answers the freshness probe instead of the full
        // body; server-side it wins over every other parameter.
        slim: options?.slim ? '1' : undefined,
      },
    });
  }

  async createIntent(data: {
    name: string;
    outcome?: string;
    design?: string;
    plan?: string;
    status?: string;
    area_id?: string;
    // Declared areas, as on updateIntent: each entry a slug or uuid, resolved server-side
    // into the `intent_area` pivot (the server validates each `area_ids` entry as
    // slug-or-uuid). `JSON.stringify` drops it when undefined.
    area_ids?: string[];
  }) {
    return this.request('POST', '/intents', { body: data });
  }

  async updateIntent(
    idOrNumber: string,
    data: {
      name?: string;
      outcome?: string;
      design?: string;
      plan?: string;
      status?: string;
      // The roadmap lane (API 10.14.0), one of INTENT_ROADMAP_PRIORITIES — passed through
      // verbatim; the closed list is checked in the command layer, the server is the authority.
      roadmap_priority?: string;
      // Declared areas (API 10.0.0): each entry a slug or uuid, resolved server-side into
      // the `intent_area` pivot. Replaces the declared set; a cross-workspace entry comes
      // back as 422 INTENT_AREA_WORKSPACE_MISMATCH.
      area_ids?: string[];
      // The status-transition batch: written verbatim, in order, in the same transaction as
      // the update. Passed straight through — `JSON.stringify` drops it when undefined, so a
      // plain update sends no `logs` key.
      logs?: WorkLogEntry[];
      // Answer to the INTENT_CLOSE_OPEN_ITEMS refusal (API 10.8.0); verbatim passthrough.
      close_with_open_items?: 'relocate' | 'cancel' | 'force';
    },
  ) {
    return this.request('PATCH', `/intents/${idOrNumber}`, { body: data });
  }

  async linkIntentItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ) {
    return this.request('POST', `/intents/${idOrNumber}/items`, { body: data });
  }

  async unlinkIntentItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ) {
    return this.request('DELETE', `/intents/${idOrNumber}/items`, { body: data });
  }

  async setIntentOrbit(idOrNumber: string, orbitId: string | null) {
    if (orbitId === null) {
      return this.request('DELETE', `/intents/${idOrNumber}/orbit`);
    }
    return this.request('PUT', `/intents/${idOrNumber}/orbit`, {
      body: { orbit_id: orbitId },
    });
  }

  // ── Missions ──

  async listMissions(options?: {
    status?: string;
    limit?: string | number;
    cursor?: string;
  }) {
    return this.request('GET', '/missions', {
      params: {
        status: options?.status,
        ...this.pagingParams(options),
      },
    });
  }

  async getMission(idOrNumber: string) {
    return this.request('GET', `/missions/${idOrNumber}`);
  }

  async createMission(data: {
    name: string;
    description?: string;
    outcome?: string;
    end_date?: string;
    area_id?: string;
  }) {
    return this.request('POST', '/missions', { body: data });
  }

  async updateMission(
    idOrNumber: string,
    data: {
      name?: string;
      description?: string;
      outcome?: string;
      end_date?: string;
      logs?: WorkLogEntry[];
    },
  ) {
    return this.request('PATCH', `/missions/${idOrNumber}`, { body: data });
  }

  async setMissionStatus(
    idOrNumber: string,
    data: { status: string; move_target_mission_id?: string; logs?: WorkLogEntry[] },
  ) {
    return this.request('PATCH', `/missions/${idOrNumber}/status`, {
      body: data,
    });
  }

  async linkMissionItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ) {
    return this.request('POST', `/missions/${idOrNumber}/items`, { body: data });
  }

  async unlinkMissionItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ) {
    return this.request('DELETE', `/missions/${idOrNumber}/items`, { body: data });
  }

  // ── Prompts ──

  async getWorkPrompt() {
    return this.request('GET', '/prompts/work-on-next-task');
  }

  async getHistory(): Promise<never> {
    throw new OrbitMapAPIError(
      'The change history is not available through the OrbitMap cloud API. See the activity of a record in the app; ' +
        'its work log is in `orbitmap get <id>`.',
      'NOT_SUPPORTED_IN_CLOUD_MODE',
      400,
    );
  }

  async getImportDocsPrompt() {
    return this.request('GET', '/prompts/import-docs');
  }
}

/** Alias for importers of the `OrbitMapClient` name. */
export { CloudAdapter as OrbitMapClient };

export interface CreateClientOptions {
  /**
   * Area already produced by the one area ladder (`resolveWorkspaceContext`). Pass it
   * whenever the caller has it — `createAdapter` always does — so the ladder is walked
   * once per command instead of twice.
   */
  area?: string;
  /**
   * Workspace identity already produced by the workspace ladder (`resolveWorkspaceId`, via
   * `resolveWorkspaceContext`). Same reasoning as {@link CreateClientOptions.area}: pass it
   * when the caller has it so the ladder runs once per command.
   */
  workspace?: string;
  /**
   * The areas the caller EXPLICITLY narrowed to, already produced by the same ladder — the
   * `area_id` list filter. See {@link CloudAdapter.areaFilter} for why this is not
   * {@link CreateClientOptions.area}.
   */
  areas?: string[];
  /** Global config the caller already loaded, to avoid a second read of the same file. */
  config?: OrbitMapConfig;
  /**
   * The slug-shaped binding to migrate on the first successful call, when the caller's
   * ladder found one. Omitted — and never inferred here — for an explicit
   * `--workspace-id` / `ORBITMAP_WORKSPACE_ID`: those override this invocation, they do
   * not re-bind the folder.
   */
  binding?: WorkspaceBinding;
}

/**
 * Build a {@link CloudAdapter} from the resolved credentials and area.
 *
 * There is exactly **one** area ladder — `resolveArea` in `workspace-resolve.ts` (ADR
 * 0002 §2). `resolveAuth` must not carry a second, shorter copy of it: a copy missing the
 * `link.json` rung gives a cloud project with a `.orbitmap/link.json` a different area
 * depending on which entry point it came through.
 *
 * The workspace identity comes from its own, separate ladder (`resolveWorkspaceId`) and is
 * resolved here too: an area is optional, so a command run outside every area
 * directory still has a context to send.
 */
export async function createClient(
  explicitArea?: string,
  options: CreateClientOptions = {},
): Promise<CloudAdapter> {
  const config = options.config ?? (await loadConfig());
  const auth = await resolveAuth({ config });
  // The ladder is walked once when the caller already did it (`createAdapter` always has),
  // and only re-walked here for a bare `createClient(area)` call. `--area a,b` names a LIST
  // filter and no context area, so the raw flag cannot be used as the header value — it goes through `resolveArea`, which splits the two apart.
  const resolved =
    options.area !== undefined || options.areas !== undefined
      ? { area: options.area, areas: options.areas ?? [] }
      : resolveArea({ config, ...(explicitArea !== undefined ? { area: explicitArea } : {}) });
  // Re-walked only for a bare `createClient(area)` call, exactly like the area ladder above.
  const ladder = options.workspace === undefined ? resolveWorkspaceId({ config }) : undefined;
  const workspace = options.workspace ?? ladder?.workspace;
  const binding =
    options.binding ??
    (ladder?.legacy && ladder.workspace && (ladder.source === 'project-config' || ladder.source === 'config')
      ? { ref: ladder.workspace, source: ladder.source, ...(ladder.file ? { file: ladder.file } : {}) }
      : undefined);

  return new CloudAdapter(
    auth.apiKey,
    resolved.area,
    auth.apiUrl,
    workspace,
    resolved.areas,
    binding,
  );
}
