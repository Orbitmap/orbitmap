/**
 * The field-level consumer contract table.
 *
 * Extracted from `field-contracts.test.ts` so BOTH contract runs can drive it: the
 * static fixture check there, and the LocalAdapter run in `commands.test.ts`, which
 * asserts the same paths resolve in the envelopes the local backend produces.
 *
 * `FIELD_CONTRACTS` was sourced by auditing every `response.data...` access in
 * `src/commands/*`. Each entry is `(fixture, path, readBy)` where `path` is resolved
 * from the full envelope root (so `data.agent.slug`, `data[0].id`).
 */

// (fixture, json_path-from-envelope-root, read_by)
export const FIELD_CONTRACTS: Array<[string, string, string]> = [
  // context command (API 10.0.0) — identity ping + matching material. The golden's
  // missions/intents/workitems arrays are empty, so their entry fields cannot be pinned
  // here; the array-level keys and the per-entry rendering are covered by
  // commands.test.ts and context-command.test.ts instead.
  ['context', 'data.agent.id', 'commands/context'],
  ['context', 'data.agent.name', 'commands/context'],
  ['context', 'data.agent.slug', 'commands/context'],
  ['context', 'data.area.name', 'commands/context'],
  ['context', 'data.area.slug', 'commands/context'],
  ['context', 'data.area.description', 'commands/context'],
  ['context', 'data.area.git_url', 'commands/context'],
  ['context', 'data.area.default_branch', 'commands/context'],
  ['context', 'data.missions', 'commands/context'],
  ['context', 'data.intents', 'commands/context'],
  ['context', 'data.workitems', 'commands/context'],
  ['context', 'data.areas', 'commands/context'],
  ['context', 'data.areas.0.slug', 'commands/context'],
  ['context', 'data.areas.0.name', 'commands/context'],
  ['context', 'data.areas.0.default_branch', 'commands/context'],
  ['context', 'data.areas.0.git_url', 'commands/context'],
  ['context', 'data.documents', 'commands/context'],
  ['context', 'data.documents.0.slug', 'commands/context'],
  ['context', 'data.documents.0.title', 'commands/context'],
  ['context', 'data.documents.0.when_to_use', 'commands/context'],
  ['context', 'data.documents.0.scope', 'commands/context'],
  ['context', 'data.meta.more.intent', 'commands/context'],
  ['context', 'data.meta.more.mission', 'commands/context'],
  ['context', 'data.meta.more.task', 'commands/context'],
  ['context', 'data.meta.more.document', 'commands/context'],

  // tasks (list) command
  ['tasks-list', 'meta.count', 'commands/tasks'],
  ['tasks-list', 'data.0.display_number', 'commands/tasks'],
  ['tasks-list', 'data.0.task_number', 'commands/tasks'],
  ['tasks-list', 'data.0.title', 'commands/tasks'],
  ['tasks-list', 'data.0.status', 'commands/tasks'],
  ['tasks-list', 'data.0.delivery_status', 'commands/tasks'],
  ['tasks-list', 'data.0.priority', 'commands/tasks'],
  ['tasks-list', 'data.0.estimated_effort', 'commands/tasks'],

  // task (detail) command
  ['task-show', 'data.task.display_number', 'commands/task'],
  ['task-show', 'data.task.task_number', 'commands/task'],
  ['task-show', 'data.task.title', 'commands/task'],
  ['task-show', 'data.task.status', 'commands/task'],
  ['task-show', 'data.task.priority', 'commands/task'],
  ['task-show', 'data.task.agent_instructions', 'commands/task'],
  ['task-show', 'data.task.orbit_name', 'commands/task'],
  ['task-show', 'data.logs', 'commands/task'],
  ['task-show', 'data.subtasks', 'commands/task'],
  ['task-show', 'data.area.name', 'commands/task'],
  ['task-show', 'data.available_docs', 'commands/task / commands/start'],
  ['task-show', 'data.workspace_knowledge', 'commands/task / commands/start'],
  ['task-show', 'data.orbit_docs', 'commands/task / commands/start'],

  // start command resolves a task NUMBER to its UUID via /tasks/by-number
  ['task-by-number', 'data.task.id', 'commands/start / commands/task'],
  ['task-by-number', 'data.task.display_number', 'commands/start / commands/task'],

  // status command
  ['task-update-status', 'data.status', 'commands/status'],
  ['task-update-status', 'data.delivery_status', 'commands/status'],
  // API 10.8.0: a status transition into in_review/done with close-out gaps
  // carries server-composed instructions as a top-level SIBLING of `data` — rule
  // `task_close_check`, same channel shape as intent-update's `phase_validation`.
  ['task-update-status-close', 'data.status', 'commands/status'],
  ['task-update-status-close', 'instructions.text', 'commands/status (instructions channel)'],

  // create command
  ['task-create', 'data.title', 'commands/create'],
  ['task-create', 'data.display_number', 'commands/create'],
  ['task-create', 'data.task_number', 'commands/create'],
  ['task-create', 'data.status', 'commands/create'],
  ['task-create', 'data.priority', 'commands/create'],
  ['task-create', 'data.area_id', 'commands/create'],
  ['task-create', 'data.intent_id', 'commands/create'],
  // `create --from-issue` does not read the issue itself: the server resolves
  // the reference and REPORTS the outcome on the create response, which is what the command
  // prints. `source_issue_warning` is only present on the not-found branch, so it cannot be
  // pinned against the happy-path golden.
  ['task-create', 'data.source_issue_linked', 'commands/create (--from-issue)'],
  // The `linked` block (contract 10.16.0): `create` reports what the server says it
  // attached, including links nobody asked for. `task-create` carries the key with
  // three nulls, so only its presence can be pinned there; the populated shape —
  // and `source`, which is the half that distinguishes a requested link from an
  // inherited one — lives in `task-create-under-intent`, which exists for this.
  ['task-create', 'data.linked', 'commands/create'],
  ['task-create-under-intent', 'data.linked.intent.number', 'commands/create'],
  ['task-create-under-intent', 'data.linked.intent.name', 'commands/create'],
  ['task-create-under-intent', 'data.linked.intent.source', 'commands/create'],
  ['task-create-under-intent', 'data.linked.orbit.slug', 'commands/create'],
  ['task-create-under-intent', 'data.linked.orbit.name', 'commands/create'],
  ['task-create-under-intent', 'data.linked.orbit.source', 'commands/create'],
  ['task-create', 'data.source_issue_number', 'commands/create (--from-issue)'],

  // task update (API 10.14.0) — `PATCH /tasks/{id}/content`, the command that
  // replaced `task-edit-content`. The response is FLAT (no `updated_fields`, no nested
  // `task`) and echoes all six editable fields, which is what the text renderer prints.
  ['task-edit-content', 'data.task_id', 'commands/task-update'],
  ['task-edit-content', 'data.title', 'commands/task-update'],
  ['task-edit-content', 'data.description', 'commands/task-update'],
  ['task-edit-content', 'data.agent_instructions', 'commands/task-update'],
  ['task-edit-content', 'data.priority', 'commands/task-update (--priority)'],
  ['task-edit-content', 'data.estimated_effort', 'commands/task-update (--effort)'],
  ['task-edit-content', 'data.branch_name', 'commands/task-update (--branch)'],
  ['task-edit-content', 'data.updated', 'commands/task-update'],

  // docs (list) command
  ['documents-list', 'meta.count', 'commands/docs'],
  ['documents-list', 'data.0.title', 'commands/docs'],
  ['documents-list', 'data.0.type', 'commands/docs'],
  ['documents-list', 'data.0.slug', 'commands/docs'],

  // doc (detail) command
  ['document-show', 'data.title', 'commands/doc'],
  ['document-show', 'data.slug', 'commands/doc'],
  ['document-show', 'data.type', 'commands/doc'],
  ['document-show', 'data.version', 'commands/doc'],

  // documents — the WRITE surface (API 10.10.0). Until 10.10.0 only the two
  // read routes had goldens, so every field the write commands report off — the version
  // they print, the acknowledgement booleans they now refuse on, the presigned handshake —
  // was unpinned. `imported` / `updated` matter most: `doc-import` and `doc-update` treat
  // `false` as a failed write (WRITE_NOT_ACKNOWLEDGED in commands/doc-errors.ts), so a
  // provider that dropped the key would silently restore the old report-success-off-the-
  // version-number behaviour those commands exist to prevent.
  ['document-create', 'data.document_id', 'commands/doc-import'],
  ['document-create', 'data.slug', 'commands/doc-import'],
  ['document-create', 'data.version', 'commands/doc-import'],
  ['document-create', 'data.imported', 'commands/doc-import (acknowledgement)'],
  // API 10.15.0: the import ack names the status the document was created in
  // (`--status draft` or the default). `doc-import` appends it to its success line.
  ['document-create', 'data.status', 'commands/doc-import (describeStatus)'],
  ['document-update', 'data.document_id', 'commands/doc-update'],
  ['document-update', 'data.version', 'commands/doc-update'],
  ['document-update', 'data.updated', 'commands/doc-update (acknowledgement)'],
  // API 10.14.0: PATCH /documents/{id_or_slug}/metadata. `doc-meta` reads the
  // echoed columns AND the two fields it promises did not move — the slug it was addressed
  // by and the version, which keeps meaning "the content changed".
  ['document-metadata', 'data.document_id', 'commands/doc-meta'],
  ['document-metadata', 'data.title', 'commands/doc-meta'],
  ['document-metadata', 'data.type', 'commands/doc-meta'],
  ['document-metadata', 'data.context', 'commands/doc-meta'],
  ['document-metadata', 'data.slug', 'commands/doc-meta'],
  ['document-metadata', 'data.version', 'commands/doc-meta'],
  ['document-metadata', 'data.updated', 'commands/doc-meta (acknowledgement)'],
  // API 10.15.0: PATCH /documents/{id_or_slug}/status. `doc-status` prints
  // the status the document is NOW in (and a hint when it is `archived`), plus the slug
  // and the version it promises did not move — a status write never bumps `version`.
  ['document-status', 'data.document_id', 'commands/doc-status'],
  ['document-status', 'data.slug', 'commands/doc-status'],
  ['document-status', 'data.status', 'commands/doc-status'],
  ['document-status', 'data.version', 'commands/doc-status'],
  ['document-status', 'data.updated', 'commands/doc-status (acknowledgement)'],
  ['document-patch', 'data.document_id', 'commands/doc-patch'],
  ['document-patch', 'data.version', 'commands/doc-patch'],
  ['document-patch', 'data.updated', 'commands/doc-patch (acknowledgement)'],
  // The line delta `doc-patch` appends to its success line when the server reports it.
  ['document-patch', 'data.lines_before', 'commands/doc-patch'],
  ['document-patch', 'data.lines_after', 'commands/doc-patch'],
  // Presigned upload — the two-step handshake `doc-import`/`doc-update` fall back to for
  // large files. `presigned_url` is what the client PUTs to and `upload_id` is what it
  // hands back on confirm, so both are load-bearing, not decoration.
  ['document-upload-url', 'data.upload_id', 'commands/doc-import (presigned)'],
  ['document-upload-url', 'data.document_id', 'commands/doc-import (presigned)'],
  ['document-upload-url', 'data.presigned_url', 'commands/doc-import (presigned)'],
  ['document-upload-url', 'data.storage_path', 'commands/doc-import (presigned)'],
  ['document-upload-url', 'data.expires_at', 'commands/doc-import (presigned)'],
  ['document-confirm-upload', 'data.document_id', 'commands/doc-import (presigned)'],
  ['document-confirm-upload', 'data.slug', 'commands/doc-import (presigned)'],
  ['document-confirm-upload', 'data.imported', 'commands/doc-import (presigned, acknowledgement)'],
  ['document-confirm-upload', 'data.status', 'commands/doc-import (presigned, describeStatus)'],
  ['document-update-upload-url', 'data.upload_id', 'commands/doc-update (presigned)'],
  ['document-update-upload-url', 'data.document_id', 'commands/doc-update (presigned)'],
  ['document-update-upload-url', 'data.version', 'commands/doc-update (presigned)'],
  ['document-update-upload-url', 'data.presigned_url', 'commands/doc-update (presigned)'],
  ['document-update-upload-url', 'data.storage_path', 'commands/doc-update (presigned)'],
  ['document-update-upload-url', 'data.expires_at', 'commands/doc-update (presigned)'],
  ['document-confirm-update-upload', 'data.document_id', 'commands/doc-update (presigned)'],
  ['document-confirm-update-upload', 'data.version', 'commands/doc-update (presigned)'],
  [
    'document-confirm-update-upload',
    'data.updated',
    'commands/doc-update (presigned, acknowledgement)',
  ],

  // documents — sharing (API 10.10.0). `scope` is the new field on BOTH
  // share and unshare, and it is the only thing that tells `doc-unshare` the detach
  // RE-SCOPED the document to the workspace — which drops that share's per-agent
  // restrictions. Without it the command can only say "unshared" and the user never
  // learns the document just became readable workspace-wide.
  ['document-share', 'data.shared', 'commands/doc-share'],
  ['document-share', 'data.document_id', 'commands/doc-share'],
  ['document-share', 'data.area_id', 'commands/doc-share'],
  ['document-share', 'data.restricted_to_agents', 'commands/doc-share'],
  ['document-share', 'data.scope', 'commands/doc-share'],
  ['document-unshare', 'data.unshared', 'commands/doc-share (unshare)'],
  ['document-unshare', 'data.document_id', 'commands/doc-share (unshare)'],
  ['document-unshare', 'data.area_id', 'commands/doc-share (unshare)'],
  ['document-unshare', 'data.scope', 'commands/doc-share (unshare, re-scope report)'],
  // Visibility answers `agent_ids`, NOT `restricted_to_agents` — the provider names the
  // same list differently on this route than on share (the share response carries
  // `restricted_to_agents`, the visibility response `agent_ids`).
  // What is pinned is the provider's field; see the asymmetry test in
  // field-contracts.test.ts for why `docVisibilityCommand`'s current read is a bug.
  ['document-visibility', 'data.updated', 'commands/doc-share (visibility)'],
  ['document-visibility', 'data.document_id', 'commands/doc-share (visibility)'],
  ['document-visibility', 'data.area_id', 'commands/doc-share (visibility)'],
  ['document-visibility', 'data.agent_ids', 'commands/doc-share (visibility)'],

  // issues (list / show / create) commands
  ['issues-list', 'meta.count', 'commands/issues'],
  ['issues-list', 'data.0.display_number', 'commands/issues'],
  ['issues-list', 'data.0.issue_number', 'commands/issues'],
  ['issues-list', 'data.0.title', 'commands/issues'],
  ['issues-list', 'data.0.severity', 'commands/issues'],
  ['issues-list', 'data.0.status', 'commands/issues'],
  ['issues-list', 'data.0.delivery_status', 'commands/issues'],
  ['issue-show', 'data.display_number', 'commands/issues'],
  ['issue-show', 'data.issue_number', 'commands/issues'],
  ['issue-show', 'data.title', 'commands/issues'],
  ['issue-show', 'data.severity', 'commands/issues'],
  ['issue-show', 'data.status', 'commands/issues'],
  // API 10.12.0: delivery beside status, and an issue's own work log,
  // embedded oldest-first — same shape/renderer as intent-show's `work_logs`.
  ['issue-show', 'data.delivery_status', 'commands/issues'],
  ['issue-show', 'data.work_logs.0.id', 'commands/issues (work-log.ts formatWorkLogs)'],
  ['issue-show', 'data.work_logs.0.type', 'commands/issues (work-log.ts formatWorkLogs)'],
  ['issue-show', 'data.work_logs.0.content', 'commands/issues (work-log.ts formatWorkLogs)'],
  ['issue-show', 'data.work_logs.0.created_at', 'commands/issues (work-log.ts formatWorkLogs)'],
  ['issue-create', 'data.display_number', 'commands/issues'],
  ['issue-create', 'data.issue_number', 'commands/issues'],
  ['issue-create', 'data.status', 'commands/issues'],

  // issue edit content (API 10.12.0) — `PATCH /issues/{id}/content`, mirrors task-edit-content.
  ['issue-edit-content', 'data.issue_id', 'commands/issues (issueEditCommand)'],
  ['issue-edit-content', 'data.display_number', 'commands/issues (issueEditCommand)'],
  ['issue-edit-content', 'data.title', 'commands/issues (issueEditCommand)'],
  ['issue-edit-content', 'data.description', 'commands/issues (issueEditCommand)'],
  ['issue-edit-content', 'data.severity', 'commands/issues (issueEditCommand)'],
  ['issue-edit-content', 'data.updated', 'commands/issues (issueEditCommand)'],

  // issue work log (API 10.12.0) — `POST /issues/{id}/logs`, mirrors log_work.
  ['issue-log-create', 'data.log_id', 'commands/log (WRITERS.issue)'],
  ['issue-log-create', 'data.issue_id', 'commands/log (WRITERS.issue)'],
  ['issue-log-create', 'data.type', 'commands/log (WRITERS.issue)'],
  ['issue-log-create', 'data.logged', 'commands/log (WRITERS.issue)'],

  // intent close refused by an issue resolved only on a branch (API 10.12.0) — the same
  // refusal channel as error-422-intent-close-open-items, plus the issue's delivery_status.
  [
    'error-422-intent-close-on-branch-issue',
    'error.code',
    'src/errors.ts (OrbitMapAPIError.fromResponse)',
  ],
  [
    'error-422-intent-close-on-branch-issue',
    'error.open_items.0.delivery_status',
    'src/errors.ts (folded into details)',
  ],
  [
    'error-422-intent-close-on-branch-issue',
    'instructions.text',
    'src/output.ts (printError, refusal channel)',
  ],

  // ideas (list / create) commands
  ['ideas-list', 'meta.count', 'commands/ideas'],
  ['ideas-list', 'data.0.display_number', 'commands/ideas'],
  ['ideas-list', 'data.0.idea_number', 'commands/ideas'],
  ['ideas-list', 'data.0.title', 'commands/ideas'],
  ['ideas-list', 'data.0.content', 'commands/ideas'],
  ['ideas-list', 'data.0.status', 'commands/ideas'],
  ['ideas-list', 'data.0.priority', 'commands/ideas'],
  ['idea-create', 'data.display_number', 'commands/ideas'],
  ['idea-create', 'data.idea_number', 'commands/ideas'],
  ['idea-create', 'data.status', 'commands/ideas'],
  // API 10.6.0: `POST /ideas` reports WHERE the idea landed, and `idea add` echoes it on
  // the success line — an area-level create names the area, a workspace-level one says so.
  // Both goldens are pinned: the distinction is the whole point of the `scope` field, and a
  // provider that stopped answering `area: null` for a workspace idea would make the CLI
  // claim an area that does not exist.
  ['idea-create', 'data.area_id', 'commands/ideas'],
  ['idea-create', 'data.area', 'commands/ideas'],
  ['idea-create', 'data.area.slug', 'commands/ideas'],
  ['idea-create', 'data.workspace_id', 'commands/ideas'],
  ['idea-create-workspace', 'data.display_number', 'commands/ideas'],
  ['idea-create-workspace', 'data.idea_number', 'commands/ideas'],
  ['idea-create-workspace', 'data.status', 'commands/ideas'],
  ['idea-create-workspace', 'data.area_id', 'commands/ideas'],
  ['idea-create-workspace', 'data.area', 'commands/ideas'],
  ['idea-create-workspace', 'data.workspace_id', 'commands/ideas'],
  // `idea show` reads GET /ideas/{id_or_number} (golden since schema 8.3.0); routes.test.ts
  // pins the route by shape, this pins the body it comes back with.
  ['idea-show', 'data.display_number', 'commands/ideas / commands/get'],
  ['idea-show', 'data.idea_number', 'commands/ideas / commands/get'],
  ['idea-show', 'data.title', 'commands/ideas / commands/get'],
  ['idea-show', 'data.content', 'commands/ideas / commands/get'],
  ['idea-show', 'data.status', 'commands/ideas / commands/get'],
  ['idea-show', 'data.priority', 'commands/ideas / commands/get'],
  ['idea-show', 'data.created_by.name', 'commands/ideas / commands/get'],
  ['idea-show', 'data.metadata', 'commands/ideas / commands/get'],
  ['idea-show', 'data.created_at', 'commands/ideas / commands/get'],
  ['idea-show', 'data.updated_at', 'commands/ideas / commands/get'],
  // API 10.14.0: PATCH /ideas/{id_or_number}/content. `idea update` names the
  // idea it corrected from the answer, not from the reference the caller typed.
  ['idea-edit-content', 'data.display_number', 'commands/ideas (update)'],
  ['idea-edit-content', 'data.updated', 'commands/ideas (update)'],

  // vibes (list / show) commands
  ['vibes-list', 'meta.count', 'commands/vibes'],
  ['vibes-list', 'data.0.type', 'commands/vibes'],
  ['vibes-list', 'data.0.title', 'commands/vibes'],
  ['vibes-list', 'data.0.content', 'commands/vibes'],
  ['vibe-show', 'data.title', 'commands/vibes'],
  ['vibe-show', 'data.type', 'commands/vibes'],
  ['vibe-show', 'data.content', 'commands/vibes'],
  // API 10.14.0: DELETE /vibes/{id}. `vibe delete` reports the vibe the server
  // says it removed — the confirmation was about THAT object, so the echo must not be the
  // caller's own argument read back.
  ['vibe-delete', 'data.display_number', 'commands/vibes (delete)'],
  ['vibe-delete', 'data.deleted', 'commands/vibes (delete)'],

  // orbit commands
  ['orbit-items', 'data.orbit.name', 'commands/orbit'],
  ['orbit-items', 'data.orbit.status', 'commands/orbit'],
  ['orbit-items', 'data.tasks', 'commands/orbit'],
  ['orbit-items', 'data.issues', 'commands/orbit'],
  ['orbit-items', 'data.vibes', 'commands/orbit'],
  ['orbit-items', 'data.ideas', 'commands/orbit'],
  ['orbit-items', 'data.documents', 'commands/orbit'],
  ['orbits-list', 'meta.count', 'commands/orbit'],
  ['orbits-list', 'data.0.name', 'commands/orbit'],
  ['orbits-list', 'data.0.slug', 'commands/orbit'],
  ['orbits-list', 'data.0.status', 'commands/orbit'],
  ['orbits-list', 'data.0.color', 'commands/orbit'],
  ['orbit-show', 'data.name', 'commands/orbit'],
  ['orbit-show', 'data.slug', 'commands/orbit'],
  ['orbit-show', 'data.status', 'commands/orbit'],
  ['orbit-show', 'data.areas', 'commands/orbit'],
  ['orbit-show', 'data.task_counts', 'commands/orbit'],
  ['orbit-create', 'data.id', 'commands/orbit'],
  ['orbit-create', 'data.name', 'commands/orbit'],
  ['orbit-create', 'data.slug', 'commands/orbit'],
  ['orbit-create', 'data.status', 'commands/orbit'],
  ['orbit-update', 'data.name', 'commands/orbit'],
  ['orbit-update', 'data.status', 'commands/orbit'],
  ['orbit-area-link', 'data.linked', 'commands/orbit'],
  ['orbit-dependency', 'data.linked', 'commands/orbit'],

  // intent commands
  ['intents-list', 'meta.count', 'commands/intent'],
  ['intents-list', 'data.0.display_number', 'commands/intent'],
  ['intents-list', 'data.0.name', 'commands/intent'],
  ['intents-list', 'data.0.status', 'commands/intent'],
  ['intents-list', 'data.0.orbit_id', 'commands/intent'],
  ['intents-list', 'data.0.mission_id', 'commands/intent'],
  ['intent-show', 'data.display_number', 'commands/intent / commands/get'],
  ['intent-show', 'data.name', 'commands/intent / commands/get'],
  ['intent-show', 'data.status', 'commands/intent / commands/get'],
  ['intent-show', 'data.outcome', 'commands/intent / commands/get'],
  ['intent-show', 'data.design', 'commands/intent / commands/get'],
  ['intent-show', 'data.plan', 'commands/intent / commands/get'],
  // API 10.1.0: the freshness pair on the full detail — what a session
  // remembers from its last full fetch and later compares a `--slim` probe against.
  ['intent-show', 'data.updated_at', 'commands/intent (--slim comparison surface)'],
  ['intent-show', 'data.last_log_id', 'commands/intent (--slim comparison surface)'],
  // …and the context bundle sections `intent show` renders (printIntentBundle).
  ['intent-show', 'data.bundle.available_docs', 'commands/intent (bundle)'],
  ['intent-show', 'data.bundle.workspace_knowledge', 'commands/intent (bundle)'],
  ['intent-show', 'data.bundle.orbit_docs', 'commands/intent (bundle)'],
  ['intent-show', 'data.bundle.mission', 'commands/intent (bundle)'],
  ['intent-show', 'data.bundle.siblings', 'commands/intent (bundle)'],
  ['intent-show', 'data.bundle.items', 'commands/intent (bundle)'],
  // The `?slim=1` freshness probe (API 10.1.0) — every field printIntentSlim reads.
  ['intent-slim', 'data.number', 'commands/intent (--slim)'],
  ['intent-slim', 'data.name', 'commands/intent (--slim)'],
  ['intent-slim', 'data.status', 'commands/intent (--slim)'],
  ['intent-slim', 'data.outcome_tldr', 'commands/intent (--slim)'],
  ['intent-slim', 'data.design_tldr', 'commands/intent (--slim)'],
  ['intent-slim', 'data.plan_tldr', 'commands/intent (--slim)'],
  ['intent-slim', 'data.areas', 'commands/intent (--slim)'],
  ['intent-slim', 'data.mission', 'commands/intent (--slim)'],
  ['intent-slim', 'data.task_counts', 'commands/intent (--slim)'],
  ['intent-slim', 'data.updated_at', 'commands/intent (--slim)'],
  ['intent-slim', 'data.last_log_id', 'commands/intent (--slim)'],
  ['intent-create', 'data.id', 'commands/intent (orbit attach)'],
  ['intent-create', 'data.display_number', 'commands/intent'],
  ['intent-create', 'data.name', 'commands/intent'],
  ['intent-create', 'data.status', 'commands/intent'],
  // API 10.4.0: PATCH /intents/{id}. `intent update` reads the returned
  // intent, plus — on a status transition — the server-composed instructions
  // SIBLING (top-level, beside `data`), whose `text` it must print verbatim.
  ['intent-update', 'data.display_number', 'commands/intent (update)'],
  ['intent-update', 'data.name', 'commands/intent (update)'],
  ['intent-update', 'data.status', 'commands/intent (update)'],
  ['intent-update', 'instructions.text', 'commands/intent (update, instructions channel)'],
  // API 10.14.0: the roadmap lane rides on every intent payload, and
  // `intent update --roadmap-priority` prints the lane the WRITE produced.
  ['intent-update', 'data.roadmap_priority', 'commands/intent (update)'],
  ['intent-show', 'data.roadmap_priority', 'commands/intent'],

  // API 10.5.0: the build → in_review transition — same read path as
  // intent-update, pinned separately because its instructions carry the release-notes
  // steps the execute skill tells the orchestrator to follow.
  ['intent-update-review', 'data.display_number', 'commands/intent (update)'],
  ['intent-update-review', 'data.name', 'commands/intent (update)'],
  ['intent-update-review', 'data.status', 'commands/intent (update)'],
  ['intent-update-review', 'instructions.text', 'commands/intent (update, instructions channel)'],

  // mission commands
  ['missions-list', 'meta.count', 'commands/mission'],
  ['missions-list', 'data.0.display_number', 'commands/mission'],
  ['missions-list', 'data.0.name', 'commands/mission'],
  ['missions-list', 'data.0.status', 'commands/mission'],
  ['missions-list', 'data.0.start_date', 'commands/mission'],
  ['missions-list', 'data.0.end_date', 'commands/mission'],
  ['mission-show', 'data.display_number', 'commands/mission / commands/get'],
  ['mission-show', 'data.name', 'commands/mission / commands/get'],
  ['mission-show', 'data.status', 'commands/mission / commands/get'],
  ['mission-show', 'data.description', 'commands/mission / commands/get'],
  ['mission-show', 'data.outcome', 'commands/mission / commands/get'],
  ['mission-create', 'data.display_number', 'commands/mission'],
  ['mission-create', 'data.name', 'commands/mission'],
  ['mission-create', 'data.status', 'commands/mission'],

  // areas command
  ['areas-list', 'data.0.slug', 'commands/areas / commands/agents'],
  ['areas-list', 'data.0.id', 'commands/agents (slug→id resolution)'],
  ['areas-list', 'data.0.workspace', 'commands/areas'],
  // API 10.16.0: init compares a checkout's local `origin` against the listed
  // git_url to match a directory to its area. Pinned because that comparison is dead code
  // whenever the list omits the field — the branch exists and can never run.
  ['areas-list', 'data.0.git_url', 'commands/init (directory to area matching)'],

  // members command
  ['area-members', 'data.agents', 'commands/agents'],
  ['area-members', 'data.agents.0.name', 'commands/agents'],
  ['area-members', 'data.agents.0.slug', 'commands/agents'],
  ['area-members', 'data.agents.0.role', 'commands/agents'],
  ['area-members', 'data.agents.0.id', 'commands/agents'],
  ['area-members', 'data.users', 'commands/agents'],

  // overview command
  ['area-overview', 'data.area', 'commands/overview'],
  ['area-overview', 'data.task_stats', 'commands/overview'],

  // log command
  ['task-update-status', 'data.status', 'commands/log (envelope passthrough)'],

  // API 10.8.0: the refusal carrier — an `instructions` sibling of
  // `error` (not inside it), rule `intent_close_blocked`. Read by `OrbitMapAPIError
  // .fromResponse` (src/errors.ts) and rendered by `printError` (src/output.ts) on both
  // the --json and text branches; `error.open_items` is folded into `details` like any
  // other rich error field (403s, the 409 reassign confirmation).
  ['error-422-intent-close-open-items', 'error.code', 'src/errors.ts (OrbitMapAPIError.fromResponse)'],
  ['error-422-intent-close-open-items', 'error.open_items', 'src/errors.ts (folded into details)'],
  ['error-422-intent-close-open-items', 'instructions.text', 'src/output.ts (printError, refusal channel)'],

  // assign command (API 10.9.0): PATCH /tasks/{task_id}/assign, and the
  // TASK_NOT_OWNED 403 whose message now names the `--confirm-reassign` takeover path.
  // The command prints `error.message` verbatim, so `details` never needs a dedicated
  // renderer — but `current_owner`/`supported_path` are pinned anyway since they ride the
  // same envelope and a provider rename there would otherwise go unnoticed.
  ['task-assign', 'data.task_id', 'commands/assign'],
  ['task-assign', 'data.agent_id', 'commands/assign'],
  ['task-assign', 'data.agent_name', 'commands/assign'],
  ['task-assign', 'data.assigned', 'commands/assign'],
  ['error-403-task-not-owned', 'error.code', 'src/errors.ts (OrbitMapAPIError.fromResponse)'],
  ['error-403-task-not-owned', 'error.message', 'commands/assign (printError verbatim)'],
  ['error-403-task-not-owned', 'error.details.current_owner.agent_id', 'commands/assign (folded into details)'],
  ['error-403-task-not-owned', 'error.details.current_owner.name', 'commands/assign (folded into details)'],
  ['error-403-task-not-owned', 'error.details.supported_path', 'commands/assign (folded into details)'],
  // API 10.10.0: the document write surface's refusal vocabulary. Every one of
  // these is translated by `DOCUMENT_FRIENDLY_ERRORS` in src/commands/doc-errors.ts, which
  // dispatches on the CANONICAL code — so `error.code` is the field the CLI genuinely reads
  // off each of them. `error-403-document-not-writable` additionally carries the rich role
  // payload `fromResponse` folds into `details`.
  ['error-403-document-not-reachable', 'error.code', 'commands/doc-errors (DOCUMENT_NOT_REACHABLE)'],
  ['error-403-document-not-writable', 'error.code', 'commands/doc-errors (DOCUMENT_NOT_WRITABLE)'],
  ['error-403-document-not-writable', 'error.required_role', 'src/errors.ts (folded into details)'],
  ['error-403-document-not-writable', 'error.current_role', 'src/errors.ts (folded into details)'],
  ['error-403-document-not-writable', 'error.suggestion', 'src/errors.ts (folded into details)'],
  ['error-409-last-area-detach', 'error.code', 'commands/doc-errors (LAST_AREA_DETACH)'],
  ['error-503-storage-write-failed', 'error.code', 'commands/doc-errors (STORAGE_WRITE_FAILED)'],
  ['error-404-not-shared', 'error.code', 'commands/doc-errors (NOT_SHARED)'],
  ['error-422-cross-workspace', 'error.code', 'commands/doc-errors (CROSS_WORKSPACE)'],
  // API 10.15.0: lifecycle refusals. An archived document refuses content
  // writes with a 409, and a metadata call that names no column is a 422 — both keyed
  // on `error.code` like the rest of the vocabulary.
  ['error-409-document-archived', 'error.code', 'commands/doc-errors (DOCUMENT_ARCHIVED)'],
  ['error-422-document-metadata-empty', 'error.code', 'commands/doc-errors (DOCUMENT_METADATA_EMPTY)'],

  // onboarding scan report (API 10.18.0) — `POST /onboarding/scan`, read by
  // `executeOnboardingScan` in commands/init.ts. A `seeded: true` response means an
  // otherwise-empty workspace just got the fallback demo; its `area` row is parsed by
  // the same `parseAreaEntries` a `GET /areas` response goes through, so the sub-fields
  // pinned here are exactly what that parser (and the workspace grouping after it) reads.
  // `mission`/`intents`/`documents` are only counted (object presence / array length) for
  // the summary line, never rendered field-by-field, which is why only the container
  // keys are pinned for those three.
  ['onboarding-scan', 'data.seeded', 'commands/init (executeOnboardingScan)'],
  ['onboarding-scan', 'data.area.id', 'commands/init (executeOnboardingScan → parseAreaEntries)'],
  ['onboarding-scan', 'data.area.slug', 'commands/init (executeOnboardingScan → parseAreaEntries)'],
  ['onboarding-scan', 'data.area.name', 'commands/init (executeOnboardingScan → parseAreaEntries)'],
  ['onboarding-scan', 'data.area.git_url', 'commands/init (executeOnboardingScan → parseAreaEntries)'],
  [
    'onboarding-scan',
    'data.area.workspace.id',
    'commands/init (executeOnboardingScan → groupAreasByWorkspace)',
  ],
  [
    'onboarding-scan',
    'data.area.workspace.slug',
    'commands/init (executeOnboardingScan → groupAreasByWorkspace)',
  ],
  ['onboarding-scan', 'data.mission', 'commands/init (executeOnboardingScan, existence-only count)'],
  ['onboarding-scan', 'data.intents', 'commands/init (executeOnboardingScan, length-only count)'],
  ['onboarding-scan', 'data.documents', 'commands/init (executeOnboardingScan, length-only count)'],

  // who-am-I (API 10.22.0) — `GET /me`, read by `parseMe` in commands/init.ts.
  // `access_mode` decides whether a saved key is reused for the next project, the agent's
  // name/slug are the reuse message and the credentials profile, `can_create_workspaces`
  // gates the "New workspace" option, and `workspaces` (empty ones included) become the
  // workspace question's groups. Both goldens are pinned: `me-selected` is the key that
  // must NOT be reused.
  ['me', 'data.agent.name', 'commands/init (findReusableKey message, credentials profile)'],
  ['me', 'data.agent.slug', 'commands/init (credentials profile of a reused key)'],
  ['me', 'data.agent.access_mode', 'commands/init (findReusableKey: only "all" is reused)'],
  ['me', 'data.can_create_workspaces', 'commands/init (New workspace option, --new-workspace)'],
  ['me', 'data.workspaces', 'commands/init (groupsFromMe)'],
  ['me', 'data.workspaces.0.id', 'commands/init (groupsFromMe → WorkspaceGroup.ref)'],
  ['me', 'data.workspaces.0.slug', 'commands/init (groupsFromMe → WorkspaceGroup.slug)'],
  ['me', 'data.workspaces.0.name', 'commands/init (groupsFromMe → workspace question)'],
  ['me', 'data.workspaces.0.area_count', 'commands/init (parseMe)'],
  ['me-selected', 'data.agent.access_mode', 'commands/init (findReusableKey: "selected" is not reused)'],
  ['me-selected', 'data.can_create_workspaces', 'commands/init (no New workspace option)'],

  // workspace create (API 10.22.0) — `POST /workspaces`, read by cloudInit: the
  // id becomes `workspace_id` in the config and on the area creates that follow, the slug
  // its label, the name what the run reports.
  ['workspaces-store', 'data.id', 'commands/init (createWorkspace → workspace_id)'],
  ['workspaces-store', 'data.slug', 'commands/init (createWorkspace → workspace label)'],
  ['workspaces-store', 'data.name', 'commands/init (createWorkspace → report)'],
  ['error-403-workspace-create-selected', 'error.code', 'commands/init (createWorkspace refusal)'],
  ['error-409-workspace-slug', 'error.code', 'commands/init (createWorkspace refusal)'],
];

/** Every contract path pinned for one fixture. */
export function fieldContractsFor(fixture: string): Array<[string, string, string]> {
  return FIELD_CONTRACTS.filter(([name]) => name === fixture);
}
