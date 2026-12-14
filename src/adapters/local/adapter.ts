/**
 * LocalAdapter — the file-backed implementation of {@link WorkspaceAdapter}.
 *
 * It never touches the network. Every method either
 * - delegates to an entity module in `./entities/*` (tasks, work items, planning, docs),
 * - is answered here from the store + `./shapes.js` (context, areas, overview, prompts), or
 * - throws `NOT_SUPPORTED_IN_LOCAL_MODE` for the cloud-only surfaces (orbits,
 *   document sharing/visibility, presigned uploads).
 *
 * Commands never branch on the mode: everything mode-specific lives behind this class.
 */

import { OrbitMapAPIError } from '../../errors.js';
import { NOT_SUPPORTED_IN_LOCAL_MODE } from './context.js';
import type { HistoryResponse, StorageDescription } from '../types.js';
import type { AreaSource } from '../../workspace-resolve.js';
import type { WorkLogEntry } from '../../work-log.js';
import type {
  DocumentScope,
  DocumentStatus,
  DocumentWriteLock,
  WorkspaceAdapter,
} from '../types.js';
import {
  createLocalContext,
  DOCUMENT_AREAS_NEED,
  modeNameOf,
  notSupported,
  orbitsNotSupported,
  requireAreaFile,
  resolveAreaRef,
  type LocalContext,
} from './context.js';
import * as documents from './entities/documents.js';
import * as logs from './entities/logs.js';
import * as planning from './entities/planning.js';
import { withInstructions } from './entities/status-changes.js';
import * as tasks from './entities/tasks.js';
import { firstIntent } from '../../rules/index.js';
import * as workItems from './entities/work-items.js';
import { assertUniqueAreaSlug, selectNextTask } from './rules.js';
import {
  areaCreateEnvelope,
  areaMembersEnvelope,
  areaOverviewEnvelope,
  areasListEnvelope,
  contextDocumentEntry,
  contextEnvelope,
  contextIntentEntry,
  contextMissionEntry,
  contextWorkitemEntries,
  importDocsPromptEnvelope,
  selectContextIntents,
  selectContextMissions,
  workPromptEnvelope,
} from './shapes.js';
import type { WorkspaceIdentity } from './identity.js';
import type { WorkspaceStore } from './workspace-store.js';
import { LocalStore, fileSafeSlug, slugify, type LocalStoreOptions } from './store.js';
import type { AreaFile, TaskRecord } from './types.js';

export interface LocalAdapterOptions {
  workspacePath: string;
  area?: string;
  /** Rung that produced `area`; `'config'` marks it as the weak machine-wide default. */
  areaSource?: AreaSource;
  /**
   * The areas the caller EXPLICITLY named (`--area a,b`, `ORBITMAP_AREA=a,b`) — the list
   * FILTER, kept apart from `area` (the context/write target). Empty means every area of the
   * workspace: since API 9.0.0 a directory-derived area never narrows a list.
   */
  areas?: string[];
  storeOptions?: LocalStoreOptions;
  store?: WorkspaceStore;
  /** Who is acting; defaults to the files-mode identity (a test or the Postgres store overrides it). */
  identity?: WorkspaceIdentity;
  /** Describes a store that owns its workspace (Postgres); without it the workspace header is read. */
  describe?: () => StorageDescription;
}

/**
 * How each adapter method runs against the store (ADR 0005 decision 3) — the one place the
 * classification lives. Every method is exactly one `store.transaction(kind, …)`:
 * - `write`: can write anything (records, logs, documents, areas, assignment, imports …);
 *   holds the workspace lock for its whole run.
 * - `read`: pure getters / lists / prompts / context; must not write (a write inside a `read`
 *   throws, which is how a misclassified method is caught).
 * - `none`: touches no store at all (throws NOT_SUPPORTED_IN_LOCAL_MODE, declines, or
 *   answers a constant), so it needs no transaction.
 * A method missing here fails the type check (and `tests/local-store-transactions.test.ts`).
 */
export const ADAPTER_TRANSACTIONS: Record<keyof WorkspaceAdapter, 'read' | 'write' | 'none'> = {
  getHistory: 'read',
  listStartCandidates: 'read',
  documentsAreWorkspaceWide: 'none',
  describeStorage: 'none',
  getContext: 'read',
  getDefaultArea: 'read',
  getTasks: 'read',
  getTask: 'read',
  getTaskByNumber: 'read',
  getDocuments: 'read',
  getDocument: 'read',
  getAreas: 'read',
  getAreaMembers: 'read',
  getAreaOverview: 'read',
  listIssues: 'read',
  getIssue: 'read',
  listVibes: 'read',
  getVibe: 'read',
  listIdeas: 'read',
  getIdea: 'read',
  listIntents: 'read',
  getIntent: 'read',
  listMissions: 'read',
  getMission: 'read',
  getWorkPrompt: 'read',
  getImportDocsPrompt: 'read',
  startTask: 'write',
  updateTaskStatus: 'write',
  createSubtasks: 'write',
  createTask: 'write',
  editTaskContent: 'write',
  assignTask: 'write',
  assignItem: 'write',
  addTaskDependency: 'write',
  removeTaskDependency: 'write',
  logWork: 'write',
  logIntentWork: 'write',
  logMissionWork: 'write',
  importDocument: 'write',
  updateDocument: 'write',
  patchDocument: 'write',
  updateDocumentMetadata: 'write',
  setDocumentStatus: 'write',
  createArea: 'write',
  registerIssue: 'write',
  editIssueContent: 'write',
  updateIssueStatus: 'write',
  logIssueWork: 'write',
  logVibe: 'write',
  updateVibe: 'write',
  deleteVibe: 'write',
  createIdea: 'write',
  updateIdeaStatus: 'write',
  editIdeaContent: 'write',
  createIntent: 'write',
  updateIntent: 'write',
  linkIntentItem: 'write',
  unlinkIntentItem: 'write',
  createMission: 'write',
  updateMission: 'write',
  setMissionStatus: 'write',
  linkMissionItem: 'write',
  unlinkMissionItem: 'write',
  requestUploadUrl: 'none',
  confirmUpload: 'none',
  requestUpdateUploadUrl: 'none',
  confirmUpdateUpload: 'none',
  uploadToPresignedUrl: 'none',
  presignedImport: 'none',
  presignedUpdate: 'none',
  shareDocument: 'write',
  unshareDocument: 'write',
  setDocumentVisibility: 'none',
  reportOnboardingScan: 'none',
  listOrbits: 'none',
  getOrbit: 'none',
  createOrbit: 'none',
  updateOrbit: 'none',
  getOrbitItems: 'none',
  orbitAttach: 'none',
  orbitDetach: 'none',
  addOrbitArea: 'none',
  removeOrbitArea: 'none',
  addOrbitDependency: 'none',
  setIntentOrbit: 'none',
};

export class LocalAdapter implements WorkspaceAdapter {
  private context?: LocalContext;

  constructor(private readonly options: LocalAdapterOptions) {
    // Run every classified method inside one store transaction. The context is built first
    // (migrate/scaffold are lifecycle work that runs before any adapter method's transaction).
    const self = this as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const [name, kind] of Object.entries(ADAPTER_TRANSACTIONS)) {
      if (kind === 'none') continue;
      const method = self[name];
      self[name] = async (...args: unknown[]) => {
        const ctx = await this.ctx();
        return ctx.store.transaction(kind, () => method.apply(this, args));
      };
    }
  }

  /** Build (and memoise) the shared context: store + `workspace.yml` + resolved area. */
  private async ctx(): Promise<LocalContext> {
    if (!this.context) {
      this.context = await createLocalContext({
        workspacePath: this.options.workspacePath,
        area: this.options.area,
        areaSource: this.options.areaSource,
        areaFilter: this.options.areas ?? [],
        storeOptions: this.options.storeOptions,
        store: this.options.store,
        identity: this.options.identity,
      });
    }
    return this.context;
  }

  // ── Storage capabilities ──

  async documentsAreWorkspaceWide(): Promise<boolean> {
    return !(await this.ctx()).store.documentAreas;
  }

  async describeStorage(): Promise<StorageDescription> {
    if (this.options.describe) return this.options.describe();
    const { workspace } = await this.ctx();
    return { workspace: { slug: workspace.slug || null, name: workspace.name || null } };
  }

  // ── Context ──

  /**
   * `GET /context` (API 10.0.0) — matching material, not a work queue: identity first
   * (`area` branch when one resolves, `workspace` otherwise), then missions, intents,
   * workitems, the workspace's areas, document metadata and `meta.more`. Selection
   * mirrors the provider's context endpoint; the two local substitutions (no
   * work-log recency, no manual intent `sort_order`) are documented on
   * `selectContextIntents` in `shapes.ts`.
   */
  async getContext(areaId?: string): Promise<unknown> {
    const ctx = await this.ctx();

    let area: AreaFile | undefined;
    if (areaId || ctx.areaSlug) {
      area = await resolveAreaRef(ctx, areaId);
    }

    const areas = [...(await ctx.store.listAreas())].sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    const missionRecords = (await ctx.store.listEntities('mission')).map(
      (file) => file.frontmatter,
    );
    const missions = selectContextMissions(missionRecords);

    const intentFiles = await ctx.store.listEntities('intent');
    const taskFiles = await ctx.store.listEntities('task', { light: true });
    const issueFiles = await ctx.store.listEntities('issue');

    const selectedIntents = selectContextIntents(
      intentFiles,
      missions.map((mission) => mission.mission_number),
    );

    // Declared areas beat task-derived ones, exactly like the provider: only an intent
    // with no declared `areas` falls back to the distinct areas of its tasks.
    const intents = selectedIntents.map((file) => {
      const declared = file.frontmatter.areas ?? [];
      const derived = taskFiles
        .filter((task) => task.frontmatter.intent === file.frontmatter.intent_number)
        .map((task) => task.area)
        .filter((slug): slug is string => slug !== null);
      return contextIntentEntry(file, declared.length > 0 ? declared : derived);
    });

    // Only published documents reach an agent's context — the provider filters
    // `status = 'published'`, and local mode
    // carries the same lifecycle, so a draft or an archived document stays out.
    const documents = (await ctx.store.listDocuments())
      .filter((doc) => (doc.frontmatter.status ?? 'published') === 'published')
      .map((doc) => contextDocumentEntry(doc.frontmatter))
      .sort((a, b) =>
        String(a.title).toLowerCase().localeCompare(String(b.title).toLowerCase()),
      );

    const envelope = contextEnvelope({
      identity: ctx.identity,
      workspace: ctx.workspace,
      area,
      missions: missions.map(contextMissionEntry),
      intents,
      workitems: contextWorkitemEntries(taskFiles, issueFiles),
      areas,
      documents,
    });

    // As in the cloud's context instructions: a workspace with no missions and no intents of its own
    // gets the first-intent nudge. Files mode seeds no demo, so the demo arms never apply.
    const noOwnWork = missionRecords.length === 0 && intentFiles.length === 0;
    return withInstructions(envelope, noOwnWork ? firstIntent(areas.length) : null);
  }

  /**
   * The resolved area slug (including the "workspace has exactly one area"
   * auto-selection). Reads `workspace.yml` only — no credentials involved.
   */
  async getDefaultArea(): Promise<string | undefined> {
    return (await this.ctx()).areaSlug;
  }

  // ── Tasks ──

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
  }): Promise<unknown> {
    return tasks.listTasks(await this.ctx(), options ?? {});
  }

  async listStartCandidates(): Promise<unknown> {
    return tasks.listTasks(await this.ctx(), { status: 'todo' }, { everyRow: true });
  }

  async getTask(taskId: string): Promise<unknown> {
    return tasks.getTask(await this.ctx(), taskId);
  }

  async getTaskByNumber(taskNumber: string): Promise<unknown> {
    return tasks.getTaskByNumber(await this.ctx(), taskNumber);
  }

  async startTask(taskId?: string, options?: { confirmReassign?: boolean }): Promise<unknown> {
    return tasks.startTask(await this.ctx(), taskId, options);
  }

  async updateTaskStatus(
    taskId: string,
    status?: string,
    deliveryStatus?: string | null,
    force?: boolean,
  ): Promise<unknown> {
    return tasks.updateTaskStatus(await this.ctx(), taskId, status, deliveryStatus, force);
  }

  async createSubtasks(
    parentId: string,
    subtasks: Array<{
      title: string;
      description?: string;
      priority?: string;
      estimated_effort?: string;
    }>,
  ): Promise<unknown> {
    return tasks.createSubtasks(await this.ctx(), parentId, subtasks);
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
  }): Promise<unknown> {
    return tasks.createTask(await this.ctx(), data);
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
  ): Promise<unknown> {
    return tasks.editTaskContent(await this.ctx(), taskId, data);
  }

  // ── Assignment ──

  async assignTask(
    taskId: string,
    assignment: { agent_id: string } | { user_id: number },
    options?: { confirmReassign?: boolean },
  ): Promise<unknown> {
    return tasks.assignTask(await this.ctx(), taskId, assignment, options);
  }

  async assignItem(
    objectType: 'task' | 'issue' | 'idea' | 'intent',
    objectId: string,
    assignment: { agent_id: string } | { user_id: number },
    // `confirmReassign` (API 10.9.0): takes over a task another person holds — only a
    // multi-person (Postgres) identity has one; in files mode it is a no-op.
    options?: { confirmReassign?: boolean },
  ): Promise<unknown> {
    return tasks.assignItem(await this.ctx(), objectType, objectId, assignment, options);
  }

  // ── Task Dependencies ──

  async addTaskDependency(
    taskId: string,
    data: { target_task_id: string; type?: string; note?: string },
  ): Promise<unknown> {
    return tasks.addTaskDependency(await this.ctx(), taskId, data);
  }

  async removeTaskDependency(
    taskId: string,
    targetTaskId: string,
    type?: string,
  ): Promise<unknown> {
    return tasks.removeTaskDependency(await this.ctx(), taskId, targetTaskId, type);
  }

  // ── Logs ──

  async logWork(
    taskId: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown> {
    return tasks.logWork(await this.ctx(), taskId, type, content, metadata);
  }

  /** `intents/IN-…/IN-….log.md` — see `entities/logs.ts`. */
  async logIntentWork(
    idOrNumber: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown> {
    return logs.logItemWork(await this.ctx(), 'intent', idOrNumber, type, content, metadata);
  }

  async logMissionWork(
    idOrNumber: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown> {
    return logs.logItemWork(await this.ctx(), 'mission', idOrNumber, type, content, metadata);
  }

  // ── Documents ──

  async getDocuments(options?: {
    type?: string;
    search?: string;
    areaId?: string | string[];
    status?: string;
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown> {
    return documents.getDocuments(await this.ctx(), options);
  }

  async getDocument(
    idOrSlug: string,
    mode?: 'inline' | 'file',
    options?: { full?: boolean; section?: string },
  ): Promise<unknown> {
    return documents.getDocument(await this.ctx(), idOrSlug, mode, options);
  }

  async importDocument(data: {
    title: string;
    type: string;
    content: string;
    source_path?: string;
    context?: string;
    workspace_id?: string;
    scope?: DocumentScope;
  }): Promise<unknown> {
    // A files workspace has no document→area pivot at all: `documents/` is one flat set per
    // workspace, so there is no scope to declare and no honest way to honour `--scope`.
    // Refusing is the contract: an unsupported surface fails predictably rather than
    // accepting a flag it would silently ignore. A store with document↔area links (Postgres)
    // honours it in `documents.importDocument`.
    const ctx = await this.ctx();
    if (data.scope && !ctx.store.documentAreas) {
      throw notSupported(
        'Declaring document scope (`doc-import --scope`)',
        undefined,
        modeNameOf(ctx.store),
        DOCUMENT_AREAS_NEED,
      );
    }
    return documents.importDocument(ctx, data);
  }

  async updateDocument(
    idOrSlug: string,
    content: string,
    changelog?: string,
    context?: string,
  ): Promise<unknown> {
    return documents.updateDocument(await this.ctx(), idOrSlug, content, changelog, context);
  }

  async patchDocument(
    idOrSlug: string,
    operations: Array<Record<string, unknown>>,
    baseVersion: number,
    changelog?: string,
    dryRun?: boolean,
    context?: string,
  ): Promise<unknown> {
    return documents.patchDocument(
      await this.ctx(),
      idOrSlug,
      operations,
      baseVersion,
      changelog,
      dryRun,
      context,
    );
  }

  async updateDocumentMetadata(
    idOrSlug: string,
    data: { title?: string; type?: string; context?: string } & DocumentWriteLock,
  ): Promise<unknown> {
    // `base_version` is honoured against the frontmatter `version`; `changelog` is
    // accepted and dropped — local mode keeps no history, the file and git are the trail.
    return documents.updateDocumentMetadata(await this.ctx(), idOrSlug, data);
  }

  async setDocumentStatus(
    idOrSlug: string,
    status: DocumentStatus,
    lock?: DocumentWriteLock,
  ): Promise<unknown> {
    // A frontmatter flip. No history row exists locally: `changelog` is
    // dropped, and the audit trail of the change is the file plus git.
    return documents.setDocumentStatus(await this.ctx(), idOrSlug, status, lock);
  }

  // ── Presigned URL upload ──

  async requestUploadUrl(_data: {
    title: string;
    type: string;
    filename?: string;
    source_path?: string;
    context?: string;
    workspace_id?: string;
    scope?: DocumentScope;
  }): Promise<{
    data: {
      upload_id: string;
      document_id: string;
      presigned_url: string;
      storage_path: string;
      expires_at: string;
    };
  }> {
    throw notSupported('A presigned document upload', undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async confirmUpload(_uploadId: string): Promise<{
    data: { document_id: string; slug: string; imported: boolean };
  }> {
    throw notSupported('A presigned document upload', undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async requestUpdateUploadUrl(
    _idOrSlug: string,
    _changelog?: string,
    _context?: string,
  ): Promise<{
    data: {
      upload_id: string;
      document_id: string;
      version: number;
      presigned_url: string;
      storage_path: string;
      expires_at: string;
    };
  }> {
    throw notSupported('A presigned document upload', undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async confirmUpdateUpload(
    _idOrSlug: string,
    _uploadId: string,
  ): Promise<{
    data: { document_id: string; version: number; updated: boolean };
  }> {
    throw notSupported('A presigned document upload', undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async uploadToPresignedUrl(
    _presignedUrl: string,
    _filePath: string,
    _onProgress?: (bytesUploaded: number, totalBytes: number) => void,
  ): Promise<void> {
    throw notSupported('A presigned document upload', undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  /**
   * Presigned upload *negotiation* — never a user-facing surface: `doc-import` calls this
   * first and falls back to `importDocument` when it returns `null` (exactly what
   * `CloudAdapter` returns when the server declines the endpoint with 404). Local mode has
   * no object storage, so it always declines instead of throwing.
   */
  async presignedImport(
    _filePath: string,
    _data: {
      title: string;
      type: string;
      source_path?: string;
      context?: string;
      workspace_id?: string;
      scope?: DocumentScope;
    },
    _onProgress?: (bytesUploaded: number, totalBytes: number) => void,
  ): Promise<{
    data: { document_id: string; slug: string; imported: boolean };
    upload_method: string;
  } | null> {
    return null;
  }

  /** Same negotiation contract as {@link presignedImport}; `doc-update` falls back. */
  async presignedUpdate(
    _idOrSlug: string,
    _filePath: string,
    _changelog?: string,
    _context?: string,
    _onProgress?: (bytesUploaded: number, totalBytes: number) => void,
  ): Promise<{
    data: { document_id: string; version: number; updated: boolean };
    upload_method: string;
  } | null> {
    return null;
  }

  // ── Document sharing ──

  async shareDocument(
    documentId: string,
    areaId: string,
    agentIds?: string[],
  ): Promise<unknown> {
    const ctx = await this.ctx();
    if (!ctx.store.documentAreas) {
      throw notSupported('Cross-area document sharing (`doc-share`)', undefined, modeNameOf(ctx.store), DOCUMENT_AREAS_NEED);
    }
    return documents.shareDocument(ctx, documentId, areaId, agentIds);
  }

  async unshareDocument(
    documentId: string,
    areaId: string,
    confirmWorkspaceScope?: boolean,
  ): Promise<unknown> {
    const ctx = await this.ctx();
    if (!ctx.store.documentAreas) {
      throw notSupported('Cross-area document sharing (`doc-unshare`)', undefined, modeNameOf(ctx.store), DOCUMENT_AREAS_NEED);
    }
    return documents.unshareDocument(ctx, documentId, areaId, confirmWorkspaceScope);
  }

  async setDocumentVisibility(
    _documentId: string,
    _areaId: string,
    _agentIds: string[],
  ): Promise<unknown> {
    // Per-agent visibility needs agents; no mode has them besides the cloud (a Postgres
    // workspace has people only, ADR 0005 §4), so it is refused everywhere.
    throw notSupported('Document visibility (`doc-visibility`)', undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  // ── Areas ──

  async getAreas(): Promise<unknown> {
    const ctx = await this.ctx();
    const areas = await ctx.store.listAreas();
    return areasListEnvelope(areas, ctx.workspace, ctx.areaSlug);
  }

  async getAreaMembers(areaId: string): Promise<unknown> {
    const ctx = await this.ctx();
    await resolveAreaRef(ctx, areaId);
    return areaMembersEnvelope(ctx.identity);
  }

  async getAreaOverview(areaId: string): Promise<unknown> {
    const ctx = await this.ctx();
    const area = await resolveAreaRef(ctx, areaId);
    const files = await ctx.store.listEntities('task', { area: area.slug, light: true });
    return areaOverviewEnvelope(
      area,
      files.map((file) => file.frontmatter),
    );
  }

  async createArea(data: {
    name: string;
    description?: string;
    slug?: string;
    workspace_id?: string;
    git_url?: string;
  }): Promise<unknown> {
    const ctx = await this.ctx();
    const slug = fileSafeSlug(data.slug ? slugify(data.slug) : slugify(data.name), 'area');
    const existing = await ctx.store.listAreas();
    assertUniqueAreaSlug(
      slug,
      // `con` and `con-area` are the same area: a reserved name is stored suffixed.
      existing.map((area) => fileSafeSlug(area.slug, 'area')),
    );

    // Local mode has somewhere to store this: `area.yml` carries a `git_url` column
    // (surfaced by `getContext`/`getAreas`/`getAreaOverview`), so it is stored, not just
    // accepted-and-dropped.
    const area = await ctx.store.createArea({
      name: data.name,
      slug,
      description: data.description,
      gitUrl: data.git_url,
    });

    return areaCreateEnvelope(area, ctx.workspace, ctx.identity);
  }

  async reportOnboardingScan(_data: {
    verdict: 'nothing-to-read' | 'scan-complete';
    workspace_id?: string;
  }): Promise<unknown> {
    // Local mode has no server to report to and no fallback demo to seed — nothing here
    // does anything with the verdict.
    return { data: { seeded: false } };
  }

  // ── Issues ──

  async registerIssue(data: {
    title: string;
    description: string;
    severity?: string;
    related_task_id?: string;
    intent_id?: string;
  }): Promise<unknown> {
    return workItems.registerIssue(await this.ctx(), data);
  }

  async listIssues(options?: {
    status?: string;
    severity?: string;
    areaId?: string | string[];
    intentId?: string;
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown> {
    return workItems.listIssues(await this.ctx(), options);
  }

  async getIssue(idOrNumber: string): Promise<unknown> {
    return workItems.getIssue(await this.ctx(), idOrNumber);
  }

  async editIssueContent(
    idOrNumber: string,
    data: { title?: string; description?: string; severity?: string },
  ): Promise<unknown> {
    return workItems.editIssueContent(await this.ctx(), idOrNumber, data);
  }

  async updateIssueStatus(
    idOrNumber: string,
    data: {
      status: string;
      resolution?: string;
      resolved_task_id?: string;
      delivery_status?: string | null;
    },
  ): Promise<unknown> {
    return workItems.updateIssueStatus(await this.ctx(), idOrNumber, data);
  }

  async logIssueWork(
    idOrNumber: string,
    type: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown> {
    return logs.logItemWork(await this.ctx(), 'issue', idOrNumber, type, content, metadata);
  }

  // ── Vibes ──

  async logVibe(data: {
    content: string;
    type: string;
    title?: string;
    task_id?: string;
  }): Promise<unknown> {
    return workItems.logVibe(await this.ctx(), data);
  }

  async listVibes(options?: {
    type?: string;
    since?: string;
    areaId?: string | string[];
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown> {
    return workItems.listVibes(await this.ctx(), options);
  }

  async getVibe(id: string): Promise<unknown> {
    return workItems.getVibe(await this.ctx(), id);
  }

  async updateVibe(
    id: string,
    data: {
      type?: string;
      title?: string;
      content?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<unknown> {
    return workItems.updateVibe(await this.ctx(), id, data);
  }

  async deleteVibe(id: string): Promise<unknown> {
    return workItems.deleteVibe(await this.ctx(), id);
  }

  // ── Ideas ──

  async listIdeas(options?: {
    status?: string;
    priority?: string;
    areaId?: string | string[];
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown> {
    return workItems.listIdeas(await this.ctx(), options);
  }

  async getIdea(idOrNumber: string): Promise<unknown> {
    return workItems.getIdea(await this.ctx(), idOrNumber);
  }

  async createIdea(data: {
    content: string;
    title?: string;
    priority?: string;
    metadata?: Record<string, unknown>;
  }): Promise<unknown> {
    return workItems.createIdea(await this.ctx(), data);
  }

  async updateIdeaStatus(
    idOrNumber: string,
    data: { status: string },
  ): Promise<unknown> {
    return workItems.updateIdeaStatus(await this.ctx(), idOrNumber, data);
  }

  async editIdeaContent(
    idOrNumber: string,
    data: { title?: string; content?: string; priority?: string },
  ): Promise<unknown> {
    return workItems.editIdeaContent(await this.ctx(), idOrNumber, data);
  }

  // ── Orbits (out of scope for local mode) ──

  async listOrbits(_options?: {
    areaId?: string;
    workspaceId?: string;
  }): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async getOrbit(_idOrSlug: string): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async createOrbit(_data: {
    name: string;
    description?: string;
    color?: string;
    area_ids?: string[];
  }): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async updateOrbit(
    _idOrSlug: string,
    _data: {
      name?: string;
      description?: string;
      status?: string;
      color?: string;
    },
  ): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async getOrbitItems(
    _orbitIdOrSlug: string,
    _options?: { type?: string },
  ): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async orbitAttach(
    _orbitIdOrSlug: string,
    _data: { object_type: string; object_id: string; note?: string },
  ): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async orbitDetach(
    _orbitIdOrSlug: string,
    _data: { object_type: string; object_id: string },
  ): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async addOrbitArea(_orbitIdOrSlug: string, _areaId: string): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async removeOrbitArea(_orbitIdOrSlug: string, _areaId: string): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  async addOrbitDependency(
    _orbitIdOrSlug: string,
    _data: { target_orbit_id: string; note?: string },
  ): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  // ── Intents ──

  async listIntents(options?: {
    status?: string;
    missionId?: string;
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown> {
    return planning.listIntents(await this.ctx(), options);
  }

  async getIntent(
    idOrNumber: string,
    options?: { logs?: boolean; bundle?: boolean; slim?: boolean },
  ): Promise<unknown> {
    return planning.getIntent(await this.ctx(), idOrNumber, options);
  }

  async createIntent(data: {
    name: string;
    outcome?: string;
    design?: string;
    plan?: string;
    status?: string;
    area_id?: string;
    area_ids?: string[];
  }): Promise<unknown> {
    return planning.createIntent(await this.ctx(), data);
  }

  async updateIntent(
    idOrNumber: string,
    data: {
      name?: string;
      outcome?: string;
      design?: string;
      plan?: string;
      status?: string;
      roadmap_priority?: string;
      area_ids?: string[];
      logs?: WorkLogEntry[];
      close_with_open_items?: 'relocate' | 'cancel' | 'force';
    },
  ): Promise<unknown> {
    return planning.updateIntent(await this.ctx(), idOrNumber, data);
  }

  async linkIntentItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ): Promise<unknown> {
    return planning.linkIntentItem(await this.ctx(), idOrNumber, data);
  }

  async unlinkIntentItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ): Promise<unknown> {
    return planning.unlinkIntentItem(await this.ctx(), idOrNumber, data);
  }

  async setIntentOrbit(
    _idOrNumber: string,
    _orbitId: string | null,
  ): Promise<unknown> {
    throw orbitsNotSupported(undefined, modeNameOf(this.context?.store ?? this.options.store));
  }

  // ── Missions ──

  async listMissions(options?: {
    status?: string;
    limit?: string | number;
    cursor?: string;
  }): Promise<unknown> {
    return planning.listMissions(await this.ctx(), options);
  }

  async getMission(idOrNumber: string): Promise<unknown> {
    return planning.getMission(await this.ctx(), idOrNumber);
  }

  async createMission(data: {
    name: string;
    description?: string;
    outcome?: string;
    end_date?: string;
    area_id?: string;
  }): Promise<unknown> {
    return planning.createMission(await this.ctx(), data);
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
  ): Promise<unknown> {
    return planning.updateMission(await this.ctx(), idOrNumber, data);
  }

  async setMissionStatus(
    idOrNumber: string,
    data: { status: string; move_target_mission_id?: string; logs?: WorkLogEntry[] },
  ): Promise<unknown> {
    return planning.setMissionStatus(await this.ctx(), idOrNumber, data);
  }

  async linkMissionItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ): Promise<unknown> {
    return planning.linkMissionItem(await this.ctx(), idOrNumber, data);
  }

  async unlinkMissionItem(
    idOrNumber: string,
    data: { item_type: string; item_id: string },
  ): Promise<unknown> {
    return planning.unlinkMissionItem(await this.ctx(), idOrNumber, data);
  }

  // ── Prompts ──

  async getWorkPrompt(): Promise<unknown> {
    const ctx = await this.ctx();
    const area = await requireAreaFile(ctx);
    const files = await ctx.store.listEntities('task', { area: area.slug });
    const picked = selectNextTask(files.map((file) => file.frontmatter), {
      agent: ctx.identity.actor.assignee.agent,
      user: ctx.identity.actor.assignee.user,
    });

    if (!picked) return workPromptEnvelope(area, null, null, ctx.identity);

    const file = files.find(
      (entry) => entry.frontmatter.task_number === picked.task_number,
    );
    return workPromptEnvelope(
      area,
      file ? file.frontmatter : null,
      file ? file.content.description : null,
      ctx.identity,
    );
  }

  async getHistory(options: { ref?: string; limit: number }): Promise<HistoryResponse> {
    const { store } = await this.ctx();
    if (!store.changes) {
      throw new OrbitMapAPIError(
        'The change history is not available in files mode: the records are Markdown files, so keep .orbitmap/ in git ' +
          'and use `git log -p` on them.',
        NOT_SUPPORTED_IN_LOCAL_MODE,
        400,
      );
    }
    return store.changes(options);
  }

  async getImportDocsPrompt(): Promise<unknown> {
    const ctx = await this.ctx();
    return importDocsPromptEnvelope(await requireAreaFile(ctx), ctx.identity);
  }
}
