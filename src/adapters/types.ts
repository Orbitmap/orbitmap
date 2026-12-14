/**
 * WorkspaceAdapter — the contract every storage backend must satisfy.
 *
 * The method surface matches the cloud client (`CloudAdapter`) 1:1: same names, same parameters, same return types —
 * the raw Agent API envelope shapes (`{ data: ... }`), unwrapped by the
 * command modules, never by the adapter.
 */
import type { WorkLogEntry } from '../work-log.js';
import type { PostgresReport } from '../postgres-config.js';

/**
 * What the storage behind an adapter says about itself, for `orbitmap context`: the workspace it
 * holds and, when the storage is a database that owns its workspace, the connection and who is
 * connected (never the URL).
 */
export interface StorageDescription {
  workspace: { slug: string | null; name: string | null };
  database?: PostgresReport['database'];
  person?: PostgresReport['person'];
}

/**
 * Where a new idea lands — the `scope` field of `POST /ideas` (API 10.6.0).
 *
 * - `'area'` — the idea belongs to the area the invocation is scoped to (the
 *   `X-Orbitmap-Area` header in cloud mode, the `areas/<slug>/` subtree in local mode).
 * - `'workspace'` — the idea belongs to the workspace and is linked to no area.
 *
 * The CLI always sends it. The server's own ladder (`scope=workspace` → body `area_id` →
 * `X-Orbitmap-Area` → no area context at all) would resolve an omitted `scope` from the
 * ambient header, which is exactly the guess this field exists to remove: from the
 * workspace root the CLI means "workspace level", and it has to say so rather than let a
 * default decide.
 */
export type IdeaScope = 'workspace' | 'area';

/**
 * Where a new document lands — the `scope` field of `POST /documents` and
 * `POST /documents/upload-url`.
 *
 * - `'area'` — the document is linked to the area the invocation is scoped to. With no
 *   resolvable area the server refuses with `AREA_CONTEXT_REQUIRED`; it never silently
 *   downgrades to workspace scope.
 * - `'workspace'` — the document is linked to NO area and is reachable from every one.
 *
 * Sent only when the caller asked for it. Omitting it keeps the server's default behaviour,
 * including the deprecated `workspace_id`-implies-workspace-scope alias: `workspace_id`
 * says WHICH workspace, `scope` says at which level inside it, and the two must not be
 * conflated.
 */
export type DocumentScope = 'workspace' | 'area';

/**
 * Initial status a document may be CREATED with — `status` on `POST /documents` and on
 * `POST /documents/upload-url`. Narrower than the document status enum on
 * purpose: `archived` is a lifecycle end state, and the server refuses it at creation
 * (422). Sent only when `--status` was passed; omitting it keeps the server default.
 */
export type DocumentImportStatus = 'draft' | 'published';

/**
 * The full document lifecycle — `status` on `PATCH /documents/{id_or_slug}/status`
 * `archived` is reachable here and only here: creation refuses it (see
 * {@link DocumentImportStatus}), and an archived document refuses every content write with
 * `DOCUMENT_ARCHIVED` until it is flipped back to `published`.
 */
export type DocumentStatus = 'draft' | 'published' | 'archived';

/**
 * The optimistic-lock pair a metadata or status write may carry.
 *
 * `base_version` is the CONTENT version the caller last saw; the server answers
 * `VERSION_CONFLICT` 409 when the document has moved past it. Neither route bumps the
 * version itself — `changelog` is stored on the history row, not on a new content
 * version. Both are sent only when the flag was given.
 */
export interface DocumentWriteLock {
  base_version?: number;
  changelog?: string;
}

/**
 * The `context` field a document write may carry — the when-is-this-relevant hint shown in
 * `orbitmap docs` so an agent can pick the right document without reading it.
 *
 * It travels on the CREATE paths (`POST /documents`, `POST /documents/upload-url`) and
 * on every UPDATE path too: `PUT /documents/{id}`, `PATCH /documents/{id}`
 * and `POST /documents/{id}/upload-url` (whose value the confirm step applies), so the
 * field stays editable after import.
 *
 * Sent ONLY when the caller passed `--context`. An omitted field leaves the stored context
 * untouched — the server treats a present key as a write, so a literal `null` on every
 * ordinary write would CLEAR the hint of every document the CLI ever updated.
 */
export type DocumentContextNote = string;

/** One recorded change (`orbitmap history`). */
export interface HistoryEntry {
  id: number;
  at: string;
  action: 'insert' | 'update' | 'delete';
  /** What changed: `task`, `intent`, `document`, `person`, a link such as `intent area`, … */
  entity: string;
  entity_id: string;
  /** Display number, document slug, area slug or login; `null` when the record is gone. */
  ref: string | null;
  person: { id: number; name: string } | null;
  /** The database login, when it is no person of the workspace (an administrator's SQL). */
  login?: string;
  /** The agent tool named for the change (`ORBITMAP_AGENT`), or `null`. */
  client: string | null;
  changes: Record<string, { old?: unknown; new?: unknown } | { version: unknown }>;
}

export interface HistoryResponse {
  data: HistoryEntry[];
  meta: { count: number; has_more: boolean };
}

export interface WorkspaceAdapter {
  // ── Context ──

  /**
   * `GET /context` — since API 10.0.0 this is MATCHING MATERIAL, not a work queue:
   * `agent` first, then `area` (area branch) or `workspace`, `missions[]`, `intents[]`
   * (no status filter — closed intents included), `workitems[]`, `areas[]`,
   * `documents[]` metadata and `meta.more`.
   */
  getContext(areaId?: string): Promise<unknown>;

  /**
   * The area this adapter is scoped to (slug or uuid), or `undefined` when none could be
   * resolved. Answered from the already-resolved context — never a network call — so a
   * command that needs the default area does not have to reach into `config.ts` (which
   * would demand cloud credentials even in local mode).
   */
  getDefaultArea(): Promise<string | undefined>;

  // ── Tasks ──

  /**
   * `GET /tasks`. Since API 9.0.0 the answer spans every area the key reaches and every
   * assignee unless a filter narrows it; `areaId` (one ref or several) is the ONLY thing
   * that narrows by area — the `X-Orbitmap-Area` header does not.
   */
  getTasks(options?: {
    status?: string;
    priority?: string;
    areaId?: string | string[];
    orbit?: string;
    intentId?: string;
    missionId?: string;
    /** `me`, an agent slug or a uuid. */
    agentId?: string;
    unassigned?: boolean;
    all?: boolean;
    limit?: string | number;
    /** Opaque keyset cursor from `meta.next_cursor`. */
    cursor?: string;
  }): Promise<unknown>;

  getTask(taskId: string): Promise<unknown>;

  getTaskByNumber(taskNumber: string): Promise<unknown>;

  /**
   * `confirmReassign` answers a 409 `REASSIGN_CONFIRMATION_REQUIRED` — it reassigns a task
   * held by another agent and starts it. Only ever sent after the USER said yes.
   */
  /**
   * Every `todo` task in list order, in one call and without bodies — what auto-pick compares.
   * Optional: without it the caller pages through {@link WorkspaceAdapter.getTasks}.
   */
  listStartCandidates?(): Promise<unknown>;

  /**
   * True when a document can be linked to no area, so every one is workspace-wide (a files
   * workspace). Optional: without it a document goes to the resolved area, as in the cloud.
   */
  documentsAreWorkspaceWide?(): Promise<boolean>;

  /**
   * The workspace the storage holds, and its database and person when it has them. Called after
   * another call has opened the storage. Optional: the cloud names its workspace through the
   * project config and {@link WorkspaceAdapter.getContext}.
   */
  describeStorage?(): Promise<StorageDescription>;

  startTask(taskId?: string, options?: { confirmReassign?: boolean }): Promise<unknown>;

  /**
   * `force` is the `--force` escape hatch: it bypasses the "a parent task
   * cannot go to `done` with unfinished subtasks" rule. Only the LocalAdapter acts on it
   * (the rule lives in `local/rules.ts`); the CloudAdapter ignores it — see `cloud.ts`.
   */
  updateTaskStatus(
    taskId: string,
    status?: string,
    deliveryStatus?: string | null,
    force?: boolean,
  ): Promise<unknown>;

  createSubtasks(
    parentId: string,
    subtasks: Array<{
      title: string;
      description?: string;
      priority?: string;
      estimated_effort?: string;
    }>,
  ): Promise<unknown>;

  createTask(data: {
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
  }): Promise<unknown>;

  // `PATCH /tasks/{ref}/content` — the six editable fields (API 10.14.0).
  // `priority`, `estimated_effort` and `branch_name` are editable so an agent can correct a
  // task after creating it; the command layer surfaces them as `task update`.
  editTaskContent(
    taskId: string,
    data: {
      title?: string;
      description?: string;
      agent_instructions?: string;
      priority?: string;
      estimated_effort?: string;
      branch_name?: string;
    },
  ): Promise<unknown>;

  // ── Assignment ──

  assignTask(
    taskId: string,
    assignment: { agent_id: string } | { user_id: number },
    options?: { confirmReassign?: boolean },
  ): Promise<unknown>;

  assignItem(
    objectType: 'task' | 'issue' | 'idea' | 'intent',
    objectId: string,
    assignment: { agent_id: string } | { user_id: number },
    // Tasks only (API 10.9.0): take over a task held by another agent, on the user's
    // explicit confirmation. The LocalAdapter honours it for a multi-person (Postgres)
    // identity; in files mode there is no other holder, so it is a no-op.
    options?: { confirmReassign?: boolean },
  ): Promise<unknown>;

  // ── Task Dependencies ──

  addTaskDependency(
    taskId: string,
    data: { target_task_id: string; type?: string; note?: string },
  ): Promise<unknown>;

  removeTaskDependency(
    taskId: string,
    targetTaskId: string,
    type?: string,
  ): Promise<unknown>;

  // ── Logs ──

  logWork(
    taskId: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown>;

  /**
   * `POST /intents/{id_or_number}/logs` — a work log entry against an intent.
   *
   * A separate method rather than a `target` parameter on {@link WorkspaceAdapter.logWork}:
   * the task route needs `/tasks/by-number/{n}` resolution first and the other two do not
   * (the server resolves their display numbers inline), so the three genuinely differ.
   */
  logIntentWork(
    idOrNumber: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown>;

  /** `POST /missions/{id_or_number}/logs` — a work log entry against a mission. */
  logMissionWork(
    idOrNumber: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown>;

  // ── Documents ──

  getDocuments(options?: {
    type?: string;
    search?: string;
    areaId?: string | string[];
    status?: string;
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown>;

  getDocument(
    idOrSlug: string,
    mode?: 'inline' | 'file',
    options?: { full?: boolean; section?: string },
  ): Promise<unknown>;

  importDocument(data: {
    title: string;
    type: string;
    content: string;
    source_path?: string;
    context?: string;
    workspace_id?: string;
    /** See {@link DocumentScope}. Sent only when `--scope` was passed. */
    scope?: DocumentScope;
    /** See {@link DocumentImportStatus}. Sent only when `--status` was passed. */
    status?: DocumentImportStatus;
  }): Promise<unknown>;

  updateDocument(
    idOrSlug: string,
    content: string,
    changelog?: string,
    /** See {@link DocumentContextNote}. */
    context?: string,
  ): Promise<unknown>;

  patchDocument(
    idOrSlug: string,
    operations: Array<Record<string, unknown>>,
    baseVersion: number,
    changelog?: string,
    /**
     * Compute the patch server-side and report the section boundaries it would touch
     * WITHOUT writing (`dry_run` in the PATCH body, API 10.9.0). The response then carries
     * `dry_run: true`, an `operations` array and the CURRENT (unchanged) version.
     */
    dryRun?: boolean,
    /** See {@link DocumentContextNote}. A dry run never persists it. */
    context?: string,
  ): Promise<unknown>;

  /**
   * `PATCH /documents/{id_or_slug}/metadata` — title, type and context as COLUMNS
   * (API 10.14.0). Deliberately NOT part of `PUT /documents/{id_or_slug}`: that verb
   * writes the body to storage, bumps `version` and regenerates the TOC, so folding a
   * title change into it would make the version number stop meaning "the content
   * changed". The slug is immutable on the agent surfaces and is never re-derived from
   * a changed title — skills, agent memory and other records address a document by it.
   */
  updateDocumentMetadata(
    idOrSlug: string,
    data: { title?: string; type?: string; context?: string } & DocumentWriteLock,
  ): Promise<unknown>;

  /**
   * `PATCH /documents/{id_or_slug}/status` — the lifecycle flip. A column
   * write like the metadata route: no storage write, no TOC, and the `version` in the
   * envelope is the CONTENT version, which a status change never moves.
   */
  setDocumentStatus(
    idOrSlug: string,
    status: DocumentStatus,
    lock?: DocumentWriteLock,
  ): Promise<unknown>;

  // ── Presigned URL upload ──

  requestUploadUrl(data: {
    title: string;
    type: string;
    filename?: string;
    source_path?: string;
    context?: string;
    workspace_id?: string;
    /** See {@link DocumentScope}. The presigned path must carry it too, or the scope is lost. */
    scope?: DocumentScope;
    /**
     * See {@link DocumentImportStatus}. Travels on the negotiation call, like `context`
     * on the update path: the server parks it with the upload record and applies it in
     * `confirm-upload`.
     */
    status?: DocumentImportStatus;
  }): Promise<{
    data: {
      upload_id: string;
      document_id: string;
      presigned_url: string;
      storage_path: string;
      expires_at: string;
    };
  }>;

  confirmUpload(uploadId: string): Promise<{
    data: {
      document_id: string;
      slug: string;
      imported: boolean;
      /** The status the document was created with (ack of `status` on `upload-url`). */
      status?: string;
    };
  }>;

  requestUpdateUploadUrl(
    idOrSlug: string,
    changelog?: string,
    /**
     * See {@link DocumentContextNote}. The presigned UPDATE path carries it here, on the
     * negotiation call: the server parks it with the upload record and applies it in
     * `confirm-upload`, because the PUT to object storage sends only the file body.
     */
    context?: string,
  ): Promise<{
    data: {
      upload_id: string;
      document_id: string;
      version: number;
      presigned_url: string;
      storage_path: string;
      expires_at: string;
    };
  }>;

  confirmUpdateUpload(
    idOrSlug: string,
    uploadId: string,
  ): Promise<{
    data: {
      document_id: string;
      version: number;
      updated: boolean;
    };
  }>;

  uploadToPresignedUrl(
    presignedUrl: string,
    filePath: string,
    onProgress?: (bytesUploaded: number, totalBytes: number) => void,
  ): Promise<void>;

  presignedImport(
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
  } | null>;

  presignedUpdate(
    idOrSlug: string,
    filePath: string,
    changelog?: string,
    /**
     * See {@link DocumentContextNote}. Ordered before `onProgress` so the metadata a write
     * carries stays together, the way `presignedImport` keeps it in its `data` bag.
     */
    context?: string,
    onProgress?: (bytesUploaded: number, totalBytes: number) => void,
  ): Promise<{
    data: { document_id: string; version: number; updated: boolean };
    upload_method: string;
  } | null>;

  // ── Document sharing ──

  shareDocument(
    documentId: string,
    areaId: string,
    agentIds?: string[],
  ): Promise<unknown>;

  /**
   * `DELETE /documents/{ref}/share/{area_ref}`.
   *
   * `confirmWorkspaceScope` answers the server's `LAST_AREA_DETACH` 409: detaching a
   * document's LAST area re-scopes it to the workspace and drops the per-agent
   * restrictions of that share, so the server refuses until the caller says that is
   * intended. It is consulted only for the last area; on every other detach it is inert.
   */
  unshareDocument(
    documentId: string,
    areaId: string,
    confirmWorkspaceScope?: boolean,
  ): Promise<unknown>;

  setDocumentVisibility(
    documentId: string,
    areaId: string,
    agentIds: string[],
  ): Promise<unknown>;

  // ── Areas ──

  getAreas(): Promise<unknown>;

  getAreaMembers(areaId: string): Promise<unknown>;

  getAreaOverview(areaId: string): Promise<unknown>;

  createArea(data: {
    name: string;
    description?: string;
    slug?: string;
    workspace_id?: string;
    /**
     * Repository remote for the area (API `git_url`, an optional string of at most 2048 chars —
     * deliberately not URL-shape validated server-side, so an SSH remote like
     * `git@github.com:org/repo.git` is valid; the CLI must not add stricter validation than
     * the server). Omit the key entirely when there is no remote — do not send `null`.
     */
    git_url?: string;
  }): Promise<unknown>;

  /**
   * `POST /onboarding/scan` — the one thing `init` reports about the folder it just
   * connected: the scan verdict, never the scan's content (repo content never leaves the
   * machine). `nothing-to-read` in an otherwise empty
   * workspace seeds the fallback demo server-side; `scan-complete` is a no-op the server
   * still wants to see, so `init` sends one verdict either way rather than branching client
   * -side on it. `workspace_id` is omitted the same way `createArea`'s is: a zero-area
   * account names no workspace and the server falls back to the account's default.
   */
  reportOnboardingScan(data: {
    verdict: 'nothing-to-read' | 'scan-complete';
    workspace_id?: string;
  }): Promise<unknown>;

  // ── Issues ──

  registerIssue(data: {
    title: string;
    description: string;
    severity?: string;
    related_task_id?: string;
    intent_id?: string;
  }): Promise<unknown>;

  listIssues(options?: {
    status?: string;
    severity?: string;
    areaId?: string | string[];
    intentId?: string;
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown>;

  /** `GET /issues/{id_or_number}` — uuid, bare code or `IS-xxxxxx`; the server resolves it. */
  getIssue(idOrNumber: string): Promise<unknown>;

  /**
   * `PATCH /issues/{id_or_number}/content` — title/description/severity, mirroring
   * `editTaskContent` (API 10.12.0). The command layer refuses with "at least one field"
   * before this is ever called.
   */
  editIssueContent(
    idOrNumber: string,
    data: { title?: string; description?: string; severity?: string },
  ): Promise<unknown>;

  /**
   * `PATCH /issues/{id_or_number}/status` — also backs `issue resolve`; the API has no
   * `/issues/{id}/resolve` route. `delivery_status` (API 10.12.0) is accepted only together
   * with a resulting status of `resolved` — the server enforces that, not the CLI.
   */
  updateIssueStatus(
    idOrNumber: string,
    data: {
      status: string;
      resolution?: string;
      resolved_task_id?: string;
      delivery_status?: string | null;
    },
  ): Promise<unknown>;

  /**
   * `POST /issues/{id_or_number}/logs` — a work log entry against an issue (API 10.12.0).
   * No client-side resolution, like {@link WorkspaceAdapter.logIntentWork}: the route
   * resolves a uuid, an `IS-` display number or a bare code server-side.
   */
  logIssueWork(
    idOrNumber: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown>;

  // ── Vibes ──

  logVibe(data: {
    content: string;
    type: string;
    title?: string;
    task_id?: string;
  }): Promise<unknown>;

  listVibes(options?: {
    type?: string;
    since?: string;
    areaId?: string | string[];
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown>;

  getVibe(id: string): Promise<unknown>;

  updateVibe(
    id: string,
    data: {
      type?: string;
      title?: string;
      content?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<unknown>;

  /**
   * `DELETE /vibes/{id}` — a HARD delete (API 10.14.0): the server keeps no soft-deleted
   * vibes and removes the row everywhere, so the agent surfaces must not
   * invent a state the rest of the product does not have. The confirmation lives in the
   * command layer, never here.
   */
  deleteVibe(id: string): Promise<unknown>;

  // ── Ideas ──

  listIdeas(options?: {
    status?: string;
    priority?: string;
    areaId?: string | string[];
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown>;

  /** `GET /ideas/{id_or_number}` — uuid, bare code or `ID-xxxxxx`; the server resolves it. */
  getIdea(idOrNumber: string): Promise<unknown>;

  /**
   * `POST /ideas`. {@link IdeaScope} is sent EXPLICITLY on every call — see its doc for why
   * a server-side default is not good enough.
   */
  createIdea(data: {
    content: string;
    title?: string;
    priority?: string;
    metadata?: Record<string, unknown>;
    scope?: IdeaScope;
  }): Promise<unknown>;

  /** `PATCH /ideas/{id_or_number}/status`. */
  updateIdeaStatus(
    idOrNumber: string,
    data: { status: string },
  ): Promise<unknown>;

  /**
   * `PATCH /ideas/{id_or_number}/content` — title/content/priority (API 10.14.0), the
   * idea counterpart of {@link WorkspaceAdapter.editIssueContent}. Status stays on its
   * own endpoint: this route does not accept it. The command layer refuses with "at
   * least one field" before this is ever called.
   */
  editIdeaContent(
    idOrNumber: string,
    data: { title?: string; content?: string; priority?: string },
  ): Promise<unknown>;

  // ── Orbits ──

  listOrbits(options?: {
    areaId?: string;
    workspaceId?: string;
  }): Promise<unknown>;

  getOrbit(idOrSlug: string): Promise<unknown>;

  createOrbit(data: {
    name: string;
    description?: string;
    color?: string;
    area_ids?: string[];
  }): Promise<unknown>;

  updateOrbit(
    idOrSlug: string,
    data: {
      name?: string;
      description?: string;
      status?: string;
      color?: string;
    },
  ): Promise<unknown>;

  getOrbitItems(
    orbitIdOrSlug: string,
    options?: { type?: string },
  ): Promise<unknown>;

  orbitAttach(
    orbitIdOrSlug: string,
    data: { object_type: string; object_id: string; note?: string },
  ): Promise<unknown>;

  orbitDetach(
    orbitIdOrSlug: string,
    data: { object_type: string; object_id: string },
  ): Promise<unknown>;

  addOrbitArea(orbitIdOrSlug: string, areaId: string): Promise<unknown>;

  removeOrbitArea(orbitIdOrSlug: string, areaId: string): Promise<unknown>;

  addOrbitDependency(
    orbitIdOrSlug: string,
    data: { target_orbit_id: string; note?: string },
  ): Promise<unknown>;

  // ── Intents ──

  listIntents(options?: {
    status?: string;
    missionId?: string;
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown>;

  /**
   * `GET /intents/{id_or_number}`. `logs: false` maps to `?logs=0` (API 10.0.0):
   * the intent without its embedded `work_logs` tail — a measurably smaller payload
   * for callers that only want the body fields.
   *
   * API 10.1.0:
   * - `bundle: false` maps to `?bundle=0` — strips the context bundle
   *   (`data.bundle.{available_docs, workspace_knowledge, orbit_docs, mission,
   *   siblings, items}`) that show embeds by default.
   * - `slim: true` maps to `?slim=1` — the freshness probe instead of the full body:
   *   `{number, name, status, outcome_tldr, design_tldr, plan_tldr, areas, mission,
   *   task_counts, updated_at, last_log_id}`. Slim wins over `logs`/`bundle`,
   *   exactly as the provider resolves the query params.
   */
  getIntent(
    idOrNumber: string,
    options?: { logs?: boolean; bundle?: boolean; slim?: boolean },
  ): Promise<unknown>;

  /**
   * `area_ids` on create declares the intent's areas from the start, exactly as on
   * {@link WorkspaceAdapter.updateIntent} — each entry a slug or uuid, written to the
   * `intent_area` pivot. Distinct from `area_id`, which only derives workspace context.
   */
  createIntent(data: {
    name: string;
    outcome?: string;
    design?: string;
    plan?: string;
    status?: string;
    area_id?: string;
    area_ids?: string[];
  }): Promise<unknown>;

  /**
   * `logs` is the status-transition batch: entries written verbatim, in order, inside the
   * same transaction as the update. The API rejects a status change that carries none (422).
   *
   * `area_ids` (API 10.0.0) DECLARES the intent's areas — each entry a slug or uuid,
   * writing the `intent_area` pivot; it replaces the declared set. Declared areas beat
   * task-derived ones in the `/context` matching material.
   */
  updateIntent(
    idOrNumber: string,
    data: {
      name?: string;
      outcome?: string;
      design?: string;
      plan?: string;
      status?: string;
      /**
       * The roadmap lane (API 10.14.0): one of `parking lot`, `candidate`, `roadmap`,
       * `mission`, `done` — `INTENT_ROADMAP_PRIORITIES` in `src/enums.ts`.
       */
      roadmap_priority?: string;
      area_ids?: string[];
      logs?: WorkLogEntry[];
      /**
       * Answer to the INTENT_CLOSE_OPEN_ITEMS refusal (API 10.8.0): how a close to
       * done/cancelled should treat still-open child items. Cloud-only semantics —
       * the local adapter performs no open-children refusal, so it ignores the flag.
       */
      close_with_open_items?: 'relocate' | 'cancel' | 'force';
    },
  ): Promise<unknown>;

  linkIntentItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ): Promise<unknown>;

  unlinkIntentItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ): Promise<unknown>;

  setIntentOrbit(idOrNumber: string, orbitId: string | null): Promise<unknown>;

  // ── Missions ──

  listMissions(options?: {
    status?: string;
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown>;

  getMission(idOrNumber: string): Promise<unknown>;

  createMission(data: {
    name: string;
    description?: string;
    outcome?: string;
    end_date?: string;
    area_id?: string;
  }): Promise<unknown>;

  updateMission(
    idOrNumber: string,
    data: {
      name?: string;
      description?: string;
      outcome?: string;
      end_date?: string;
      logs?: WorkLogEntry[];
    },
  ): Promise<unknown>;

  /** `logs` as on {@link WorkspaceAdapter.updateIntent} — this route IS the mission's gate. */
  setMissionStatus(
    idOrNumber: string,
    data: {
      status: string;
      move_target_mission_id?: string;
      logs?: WorkLogEntry[];
    },
  ): Promise<unknown>;

  linkMissionItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ): Promise<unknown>;

  unlinkMissionItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ): Promise<unknown>;

  // ── Prompts ──

  getWorkPrompt(): Promise<unknown>;

  getImportDocsPrompt(): Promise<unknown>;

  // ── History ──

  /**
   * Recorded changes, newest first: of one record (`ref`: an entity number, uuid or document
   * slug) or of the whole workspace. Only a store that records changes itself has them (Postgres).
   */
  getHistory(options: { ref?: string; limit: number }): Promise<HistoryResponse>;
}
