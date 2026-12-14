# Postgres store: record ↔ row mapping

How `PgStore` stores records ([ADR 0005](adr/0005-postgres-mode.md), decisions 2–7). The entity modules keep speaking the
files-mode record shapes (`src/adapters/local/types.ts`: the YAML frontmatter plus a typed
`content`); `PgStore` translates them to and from the schema in `migrations/`. This file is the
contract of that translation — change it together with `src/adapters/postgres/pg-store.ts`.

## General rules

| Topic | Rule |
| --- | --- |
| Display number | `TS-abc123` = prefix of the kind (`TS IS ID VB IN MS`) + `-` + `code`. The row stores the bare lowercase `code`; the prefix is implied by the table (`entity_codes.kind`). Reads accept the prefixed number in any case, the bare code, or the row uuid. Counter numbers of older files workspaces (`000001`, always with a leading 0) are valid codes; they are unique per kind, random codes across all kinds (`migrations/0002_counter_codes.sql`). |
| `id` | The record's `id` (uuid) is the row's `id`. The entity module generates it (`newId()`); the store uses it as given and never changes it. |
| `<kind>_number` | `code` rendered as a display number (`task_number`, `issue_number`, `idea_number`, `vibe_number`, `intent_number`, `mission_number`). Ignored on write (a code never changes). |
| Links to other records (`intent`, `mission`, `parent_task`, `related_task`, `resolved_task`, `task`) | Record side: display numbers (`IN-x`). Row side: uuid FK. Read: joined to the target's `code`; write: resolved `code → id` inside the transaction (unknown target → `NOT_FOUND`). |
| `area` (tasks, issues, vibes) | Record side: area slug. Row side: `area_id` FK. `FoundEntity.area` carries the slug (issues: `null` for a workspace-level issue). |
| List fields (`depends_on`, `related`, `areas`) | Link tables, see below. **Known difference from files mode:** a list reads back sorted by `code`/`slug`, files keep insertion order (a link table has no position column; adding one is a schema change). Nothing in the rules, the gates or the tests depends on the order of such a list; compare them as sets. |
| Actor fields (`created_by`, `reported_by`, `resolved_by`, vibe `author`, work-log `author`) | Row side: the DB-stamped `*_by` / `author_id` uuid (+ `*_client` text label, not exposed in the record). Read: mapped to the identity's stamp (`user:<users.number>`, see `PgIdentity`). **Ignored on write**: BEFORE triggers stamp them from `session_user` (ADR 0005 §4). |
| Assignee (`assigned_user`) | Row: `assigned_user_id` uuid. Record value: `user:<users.number>` (the same string as a stamp). `assigned_agent` is always `null`; a write with a non-null `assigned_agent` is refused (`NOT_SUPPORTED_IN_LOCAL_MODE`, the identity's agent message). |
| Timestamps (`created_at`, `updated_at`, log `created_at`, `resolved_at`) | `timestamptz`, stamped by the DB clock (`clock_timestamp()` in the triggers). **Whatever the entity code sends is ignored.** Read as ISO-8601 UTC with milliseconds (`2026-12-10T09:30:12.345Z`; files mode has seconds). |
| Timestamp echo policy | Entity code builds envelopes from the record it just wrote, which still carries its client-side `nowIso()`. The store therefore re-reads after every write: `createEntity` returns the stored row; `writeEntity` copies the stored `created_*`, `updated_*`, `resolved_by` and the normalised `content` back into the record it was given (in place); `writeDocument` returns the stored document. An envelope built afterwards shows stored values. |
| No-op writes | `writeEntity` compares the new column values with the stored row and issues no `UPDATE` when nothing changed. Consequence (ADR 0005 §5): `logWork`, which rewrites the task only to bump `updated_at`, does **not** bump it in Postgres mode. |
| Content | Files: a Markdown body parsed into typed fields. Postgres: the columns directly. `null` content ↔ `''` for NOT NULL text columns (reads map `''` back to `null`). |
| Enums | `text` + `CHECK`; values equal the record's. A CHECK violation (`23514`) surfaces as a `VALIDATION_ERROR` 422. |

## Per kind

### Area (`orbitmap.areas` ↔ `AreaFile`)

| Record | Column | Note |
| --- | --- | --- |
| `area_id` | `id` | |
| `name`, `slug`, `description`, `git_url`, `default_branch`, `agent_instructions_template`, `settings` | same | |
| `created_at`, `updated_at` | same | DB-stamped |
| — | `created_by` | stamped; not in `AreaFile` |

`workspace.yml` (`WorkspaceFile`) ↔ the one `workspace` row: `workspace_id`, `name`, `slug`,
`description`, `settings`, `created_at` as is; `schema_version` = `workspace.schema_version` (the
migration level, not the files layout version); `default_area` = slug of `default_area_id`.
`counters` does not exist.

### Mission (`missions` ↔ `MissionRecord` + `{ description }`)

| Record | Column | Note |
| --- | --- | --- |
| `id`, `mission_number` | `id`, `code` | |
| `name`, `status`, `outcome`, `sort_order` | same | DB also allows `archived` |
| `start_date`, `end_date` | same (`date`, `YYYY-MM-DD`) | |
| content `description` | `description` | |
| `created_by`, `created_at`, `updated_at` | `created_by`, `created_at`, `updated_at` | DB-stamped |

### Intent (`intents` ↔ `IntentRecord` + `{ outcome }`)

| Record | Column | Note |
| --- | --- | --- |
| `name`, `status`, `design`, `plan`, `roadmap_priority`, `mission_position` | same | |
| content `outcome` | `outcome` | |
| `mission` | `mission_id` | number ↔ uuid |
| `areas` (slugs) | `intent_areas` rows | diffed on write |
| `assigned_user` / `assigned_agent` | `assigned_user_id` / — | agent always `null` |
| `mission_changed_at` | — | **dropped**: it only picks a copy after a git merge of the files tree (ADR 0004) |
| `orbit` | — | always `null` (no orbits) |

### Task (`tasks` ↔ `TaskRecord` + `{ description }`)

| Record | Column | Note |
| --- | --- | --- |
| `title`, `status`, `priority`, `branch_name`, `delivery_status`, `estimated_effort`, `sort_order`, `mission_position`, `agent_instructions` | same | |
| content `description` | `description` | |
| `area` | `area_id` | |
| `intent`, `mission`, `parent_task` | `intent_id`, `mission_id`, `parent_task_id` | CHECK: not both `intent` and `mission` |
| `depends_on[]` | `task_relationships (task_id, related_task_id, type='depends_on')` | |
| `related[]` | same table, `type='related'` | |
| `assigned_user` | `assigned_user_id` | |
| `source_issue` (written by `createTask`, not part of `TaskRecord`) | — | **dropped**: the schema has no column; the link is kept on the issue (`resolved_task`) |
| `orbit` | — | always `null` |

### Issue (`issues` ↔ `IssueRecord` + `{ description, resolution }`)

| Record | Column | Note |
| --- | --- | --- |
| `title`, `status`, `severity`, `delivery_status`, `mission_position`, `metadata` | same | `metadata` jsonb (`{}` default) |
| content `description`, `resolution` | `description`, `resolution` | |
| `area` | `area_id` (nullable) | |
| `intent`, `mission` | `intent_id`, `mission_id` | |
| `related_task`, `resolved_task` | `related_task_id`, `resolved_task_id` | |
| `reported_by` | `reported_by` (+ `reported_client`) | stamped |
| `resolved_by` | `resolved_by` (+ `resolved_client`, `resolved_at`) | stamped by `stamp_resolver` when the status enters `resolved`, cleared on reopen. The entity module assigns it too; the store ignores that. |
| `assigned_user` | `assigned_user_id` | |

### Idea (`ideas` ↔ `IdeaRecord` + `{ content }`)

| Record | Column | Note |
| --- | --- | --- |
| `title`, `status`, `priority`, `mission_position`, `metadata` | same | |
| content `content` | `content` | CHECK non-blank |
| `mission` | `mission_id` | |
| `areas` | `idea_areas` rows | |
| `assigned_user` | `assigned_user_id` | |
| `created_by`, `created_at`, `updated_at` | stamped | |

### Vibe (`vibes` ↔ `VibeRecord` + `{ content }`)

| Record | Column | Note |
| --- | --- | --- |
| `type`, `title`, `metadata` | same | |
| content `content` | `content` | |
| `area` | `area_id` | |
| `task` | `task_id` (`ON DELETE SET NULL`) | |
| `author` | `author_id` (+ `client`) | stamped |
| `created_at`, `updated_at` | same | DB-stamped (a vibe has no `updated_by`) |

Vibes are the only kind `deleteEntity` accepts (hard delete; the code stays reserved in
`entity_codes`, members cannot delete from it). Every other kind refuses.

### Document (`documents` + `document_versions` + `document_areas` ↔ `DocumentRecord` + body)

| Record | Column | Note |
| --- | --- | --- |
| `id`, `title`, `slug`, `type`, `status`, `version`, `source_path` | same | |
| `context` | `context` | |
| body | `content` | |
| `created_by`, `created_at`, `updated_at` | stamped | |
| — | `updated_by`, `*_client` | stamped, not in the record |

* A content write (new body) bumps `version` and inserts a `document_versions` row (`kind='content'`,
  full content, the changelog when the entity code provides one). Import inserts version 1.
* A metadata or status write with a `changelog` inserts a `kind='lifecycle'` row (no content); without
  one nothing is added to `document_versions` (the change is in `changes`).
* `base_version`: the entity code checks it before it writes (documents: `assertBaseVersion`, the
  patch under the write transaction). The store adds a guard of its own: a record whose `version` is
  neither the stored version nor stored version + 1 is refused with `VERSION_CONFLICT`.
* `documentLocation()` is `undefined` → the entity code omits `file_path`.
* `document_areas` (links to areas, no link = workspace-wide) is wired through the store capability
  `documentAreas` (`areasOf`, `allLinks`, `setAreas`; the files store has none, so the adapter keeps
  refusing there). `doc-import --scope` (default as the cloud: the context area when there is one,
  else workspace-wide; a bare `workspace_id` = workspace), `doc-share` / `doc-unshare` (cloud codes
  `ALREADY_SHARED`, `AREA_NOT_FOUND`, `NOT_SHARED`, `LAST_AREA_DETACH` unless confirmed) and the
  list/show area fields read and write it. A list naming areas returns only documents linked to
  them (workspace-level ones drop out, as in the cloud); an unnamed list spans everything.
  Per-agent restrictions (`--agents`, `doc-visibility`) are refused: people only, no agents.
* Changelogs follow the cloud's defaults: import `Initial import`, update `Updated by <person>`,
  patch `Patched by <person>`; the author is stamped from the login. There is no versions list
  endpoint or command in the cloud, so none exists here.
* `listDocuments()` loads bodies (the interface returns them); a lighter listing is later work.

### Work log (`work_logs` ↔ `WorkLogEntry`)

| Entry | Column | Note |
| --- | --- | --- |
| target `{kind, ref}` | `task_id` / `intent_id` / `mission_id` / `issue_id` | exactly one (CHECK) |
| `type`, `content`, `metadata` | same | `metadata` NULL when absent |
| `author` | `author_id` (+ `client`) | stamped from the login |
| `created_at` | `created_at` | DB-stamped; the client value is ignored |
| order | `work_logs.id` | sequence, assigned under the workspace lock (the log order the gates read) |

A log write does not touch the target row. An unknown target on append is `NOT_FOUND` (files mode
would create a stray `.log.md` for a non-task); on read it is `[]`.

## Fields one side lacks

| Field | Decision |
| --- | --- |
| files: `mission_changed_at`, `source_issue`, `orbit`, `counters`, `assigned_agent` | dropped / constant `null` (above) |
| files: unknown extra frontmatter keys (the files store round-trips them) | not stored; Postgres has a closed schema |
| files: `file_path` of documents | omitted (`documentLocation` → `undefined`) |
| DB: `users`, `changes`, `*_client`, `resolved_at`, `updated_by` | not part of any record; `users` feeds `PgIdentity`; the label is set per transaction (`orbitmap.client`) |
| DB: `mission.status = 'archived'`, `areas.created_by` | readable; the record types do not model `archived` |

## Records moved from files

`files-import.ts` writes a whole files workspace with the column mapping above (`toColumns`), with
these differences:

| Topic | Rule |
| --- | --- |
| `id` | Kept from the file when it is a uuid nobody else has; otherwise a new one. Links go by number. |
| `created_at`, `updated_at`, log `created_at` | From the files: the stamping triggers are off for that transaction. A record without `updated_at` gets its `created_at`. |
| `resolved_at` | The date of the last status change into the closed status, else `updated_at`. |
| Actor columns | The person who runs the import; every `*_client` is null. |
| Assignee | None for tasks in `backlog` and `todo`; for any other assigned record the person who runs the import. |
| Work-log order | By date, and within one record in the order of the file. |
| Document version | Kept, with one `document_versions` row (`Moved from local files`). |
| Text above `## Description` | Put on top of the description. Work-log text outside a dated entry stops the move. |
| `mission_changed_at`, `source_issue`, hand-added fields; the description and settings of `workspace.yml` | Not moved. |

## Team semantics and the contract questions

| Question | Decision |
| --- | --- |
| Task claim | The cloud's rules, with the other holder being another **person** (the identity's optional `otherHolder(record)`; the files identity has none, so files mode is unchanged and nothing below ever fires there). Guarded on the same operations as in the cloud: start **by id**, status update, content edit, split and assign. A task held by someone else answers `403 TASK_NOT_OWNED` with `details.current_owner` (`user_id`, `name`, `slug`) and `details.supported_path`. `confirm_reassign` is the user's answer and takes over only in the two places the cloud allows: start-by-id, and an assign **to the actor** (handing a colleague's task to a third person stays refused whatever the flag says). A takeover leaves a `note` log entry with `metadata {previous_user_id, confirmed_reassign: true}`. Not guarded, as in the cloud: the work log, reads, dependencies. Auto-pick takes only unassigned tasks or the actor's own; when only a colleague's work is left it answers `409 REASSIGN_CONFIRMATION_REQUIRED` (`task_id`, `task_number`, `task_title`, `current_owner`, `suggestion` in `details`) instead of an empty queue; an empty queue is still `{ data: null }`. The workspace lock serialises two people picking. Mapping note: the cloud's holder is an *agent* (`tasks.agent_id`; a task assigned only to a user is not gated there); a Postgres workspace has no agents, so the person in `assigned_user` plays that role. |
| Ambiguous person refs | `--agent <name>` / assignee filters resolve a ref by number, `user:<n>`, e-mail, name or login. A ref that matches more than one **active** person (two Annas) is refused with a validation error naming the candidates (use the user id or the e-mail) — never a silent union. A deactivated namesake does not make a name ambiguous (active people win; a deactivated person matches only when no active one does). |
| Clock for rules | Rules that compare against "now" (the reconstructed-work-log check at close) take it from the reader's optional `now()` (`RulesReader` / `WorkspaceStore`): files = process clock (no `now`), PgStore = `clock_timestamp()` inside the current transaction, i.e. the same clock that stamps the log entries, so a skewed client clock cannot change the verdict. |
| Bare 6-character code | Not a reference in either store: `findEntity` resolves a kind-prefixed number or a uuid only (the files store does the same). |
| Connection dropped while idle | The cached session is forgotten on `end`/`error` (so `pg_terminate_backend`, `idle_session_timeout`, a pooler or a restart never fails the next call), and if the very first statement of an outermost transaction (the `BEGIN` batch) fails with a connection error it is retried once on a fresh connection — safe, nothing ran. A session ended in the middle of a transaction still fails that call (`POSTGRES_CONNECTION_FAILED`, message by cause: admin shutdown/terminate, idle session, idle in transaction) and the next one reconnects. `open()` inside a store transaction is refused (it would wait for itself). |
| `/context` agent block for a person | `{ id: "<users.number>", name, slug: <db_role>, user_id: <users.number> }`. `user_id` is additive and only present for a person; an agent's block is unchanged. `start.ts` `ownWork` counts `assigned_user_id === agent.user_id` as the caller's own. |
| New task holder | Unassigned (`identity.assigneeOnCreate` = nobody), as the cloud leaves it for a team account; `start` / auto-pick claim it. Files mode still assigns the local agent. A split child inherits the parent's holder (the actor when the parent has none). |
| `createTask --agent-id` | Refused: the store rejects any non-null `assigned_agent` (`NOT_SUPPORTED_IN_LOCAL_MODE`, the identity's "no agents" message). `assign --agent-id` goes through `identity.recordValueForAgent` → `null` → the same message as a validation error. |
| Authors in envelopes (`created_by_user_id`, …) | The cloud contract has no such fields (only `assigned_user_id` and `reported_by_user_id`); the envelope builders already emit `created_by: { type, id, name }` blocks from the identity, which now say `user`. Nothing added. |
| `base_version` on document writes | The entity code checks it (metadata/status flips when given, `patchDocument` always, under the write transaction); `updateDocument` (PUT) has no base version by contract. The store adds a guard against a record whose version is neither stored nor stored + 1. |
| Log id (`TS-x-log-N`) | Position in the target's log (`work_logs.id` order), as in files mode. |
