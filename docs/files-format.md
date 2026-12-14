# Files format

In files mode (`orbitmap init --local`) OrbitMap keeps a whole planning workspace as Markdown files
with YAML frontmatter, by default in `.orbitmap/` inside your repository; there is no account and no
server. The files are the source of truth: commit them, and the plan travels with the code.

This page describes the on-disk format of workspace schema **4**. For how to use the commands, see
the [user guide](user-guide.md); for why files mode exists, see
[ADR 0001](adr/0001-local-mode.md) and [ADR 0004](adr/0004-files-tree-layout.md).

## Layout

A workspace after `init --local` and a few commands (the codes are placeholders):

```text
.orbitmap/
├── workspace.yml                 # workspace header, schema_version
├── config.json                   # project config: mode "local", directory → area map
├── .gitattributes                # * text=auto eol=lf
├── .gitignore                    # /.lock, /.lock.*.tmp, *.md.*.tmp, *.yml.*.tmp
├── areas/
│   └── web/
│       └── area.yml              # an area folder holds only area.yml
├── missions/
│   └── MS-abc234/
│       ├── MS-abc234.md          # the mission
│       ├── MS-abc234.log.md      # its work log (created on the first entry)
│       ├── tasks/
│       │   └── TS-kmn234.md      # task pinned directly to the mission
│       └── intents/
│           └── IN-def567/        # intent linked to this mission
│               ├── IN-def567.md
│               ├── IN-def567.log.md
│               ├── tasks/
│               │   ├── TS-pqr567.md
│               │   └── TS-stu892.md
│               └── issues/
│                   ├── IS-yza567.md
│                   └── IS-yza567.log.md
├── intents/
│   └── IN-ghj892/                # intent linked to no mission
│       └── IN-ghj892.md
├── inbox/
│   ├── tasks/
│   │   └── TS-vwx234.md          # task with neither intent nor mission
│   └── issues/
│       ├── IS-bcd892.md
│       └── IS-bcd892.log.md
├── ideas/
│   └── ID-efg234.md
├── vibes/
│   └── VB-hjk567.md
└── docs/
    └── architecture.md           # documents, named by slug
```

Where a record lives follows from its own frontmatter:

| Record | Folder |
| --- | --- |
| Task, issue | `intent` set: the intent's folder (`tasks/` or `issues/`); else `mission` set: `missions/MS-x/`; else `inbox/` |
| Intent | `missions/MS-x/intents/IN-x/` when `mission` is set, else `intents/IN-x/` |
| Mission | `missions/MS-x/` |
| Idea, vibe | flat `ideas/`, `vibes/` |
| Document | flat `docs/` |

A task or issue linked to an intent reaches the mission through the intent, so it never needs both
links; if a hand edit sets both, `intent` wins. When a command changes a link, the CLI moves the
file (an issue together with its `.log.md`) and removes an emptied `tasks/` or `issues/` folder of
an intent or mission. Linking an intent to a mission, or unlinking it, moves the whole intent folder
(record, log, tasks, issues) in one rename. The area is a field, not a folder: `areas/<slug>/`
holds only `area.yml`.

The workspace can also live outside the project (`init --local --workspace <path>`). The workspace
root is then that directory, and `<project>/.orbitmap/link.json`, which is machine-local and
gitignored, points at it.

## File names and numbers

- Every record and log file is named by its number: `TS-x.md`, `IS-x.md` + `IS-x.log.md`,
  `IN-x/IN-x.md` + `IN-x.log.md`, `MS-x/MS-x.md` + `MS-x.log.md`, `ID-x.md`, `VB-x.md`. Titles never
  appear in a name, so renaming an item never moves a file.
- A number is a two-letter prefix and a random six-character code: `TS` task, `IS` issue, `ID` idea,
  `VB` vibe, `IN` intent, `MS` mission. Codes use lowercase letters and digits without the
  look-alikes `0 o 1 l i`. They are random, not counted, so two branches creating items at the same
  time do not collide on merge; the CLI also checks that a new code is not used by any record of
  any kind.
- Every record also has a UUID in `id`. Commands accept either.
- A document is stored as `docs/<slug>.md`. The slug is derived from the title at import
  (lowercase, dash-separated); a title of only symbols gets `doc-<random hex>`, and a Windows
  device name such as `con` gets a `-doc` suffix. The slug never changes afterwards, even when the
  title does.
- A document's stored `slug` must be a plain file name: no `/`, `\`, `..` or control characters.
  The store refuses to write such a slug, `docs/` listings skip a file that carries one, and reading
  it by slug fails with an error that names the file.

## Record files

A record file is YAML frontmatter between `---` lines, then a Markdown body. Unknown frontmatter
keys survive a read and write by the CLI, so a key added by hand or by a newer CLI is kept.
Timestamps are ISO-8601 UTC with second precision (`2026-01-31T09:54:48Z`). Every record has
`id`, `created_at` and, except `area.yml`, `updated_at`. `created_by`, `reported_by`,
`resolved_by` and log authors are stamps: `agent:local-agent` for the one implicit agent, a value
starting with `user:` for the one implicit user. `assigned_agent` is `local-agent` or `null`;
`assigned_user` is the user or `null`. A new task is assigned to `local-agent`.

`orbit` is always `null`: orbits are not available in files mode. `mission_position` is always
`null`.

### Task

| Field | Meaning |
| --- | --- |
| `task_number` | `TS-…` |
| `title` | Title |
| `area` | Area slug (required) |
| `status` | `backlog`, `todo`, `in_progress`, `in_review`, `review_changes`, `done`, `blocked`, `cancelled` |
| `priority` | `critical`, `high`, `medium`, `low` |
| `intent`, `mission` | Link (`IN-…` / `MS-…`) or `null`; decides the folder |
| `depends_on`, `related` | Lists of task numbers |
| `parent_task` | Always `null` on new tasks (`split` creates ordinary tasks the parent depends on); set only in files from older CLI versions |
| `source_issue` | Issue the task was created from (`create --from-issue`), or `null` |
| `branch_name`, `estimated_effort`, `agent_instructions` | Free text or `null` |
| `delivery_status` | `on_branch`, `merged`, `released` or `null` |
| `sort_order` | Creation order, used when sorting |

Body: a `## Description` section, then the `## Work Log` section (see [Work logs](#work-logs)). Text
above `## Description` is not a field; the CLI keeps it when it rewrites the description. A `## Work Log` line
inside the description is stored escaped as `\## Work Log`.

### Issue

| Field | Meaning |
| --- | --- |
| `issue_number` | `IS-…` |
| `title` | Title |
| `status` | `open`, `backlog`, `investigating`, `resolved`, `wont_fix`, `duplicate` |
| `severity` | `critical`, `high`, `medium`, `low` |
| `area` | Area slug or `null` |
| `intent`, `mission` | Link or `null`; decides the folder |
| `related_task`, `resolved_task` | Task numbers or `null` |
| `delivery_status` | `on_branch`, `merged`, `released` or `null` |

Body: `## Description`, then an optional `## Resolution`. These two headings are the only section
boundaries; any other `##` heading is part of the text. A body with no `## Description` heading is
read as the description. A `## Resolution` line inside the text is stored escaped as
`\## Resolution`.

### Intent

| Field | Meaning |
| --- | --- |
| `intent_number` | `IN-…` |
| `name` | Title |
| `status` | `new`, `design`, `plan`, `build`, `in_review`, `done`, `cancelled` |
| `design`, `plan` | Markdown text or `null` |
| `mission` | `MS-…` or `null`; decides the folder |
| `mission_changed_at` | When `mission` last changed, in milliseconds; absent on an intent never linked |
| `roadmap_priority` | `parking lot`, `candidate`, `roadmap`, `mission`, `done` (default `parking lot`) |
| `areas` | Declared area slugs |

Body: the whole body is the outcome. The body is not split into sections.

### Mission

| Field | Meaning |
| --- | --- |
| `mission_number` | `MS-…` |
| `name` | Title |
| `status` | `new`, `active`, `completed`, `cancelled`, `archived` (only one mission can be active; only a completed mission can be archived) |
| `outcome` | Desired outcome, or `null` |
| `start_date`, `end_date` | `YYYY-MM-DD` or `null`; `start_date` is set when the mission first becomes active |
| `sort_order` | Creation order |

Body: the description.

### Idea

`idea_number`, `title` (may be `null`), `status` (`pending`, `accepted`, `used`, `rejected`),
`priority` (`critical`, `high`, `medium`, `low`), `mission`, `areas` (area slugs; empty for an
idea at workspace level), `metadata`. Body: the idea's text.

### Vibe

`vibe_number`, `area`, `type` (`note`, `code_change`, `decision`, `discovery`, `idea`,
`exploration`, `fix`), `title` (may be `null`), `task` (or `null`), `author`, `metadata` (after an
update that sets it). Body: the vibe's text.

### Document

| Field | Meaning |
| --- | --- |
| `title` | Title |
| `slug` | Stable address; a plain file name (see above) |
| `type` | `spec`, `architecture`, `api`, `guide`, `decision`, `changelog`, `other` |
| `status` | `draft`, `published`, `archived`; an archived document refuses content writes |
| `version` | Starts at 1; each content update adds 1. Title, type, context and status changes leave it alone |
| `context` | When the document is relevant, or `null` |
| `source_path` | Where it was imported from, or `null` |

Body: the document content. `doc --section` and `doc-patch` address its `##`-style headings,
skipping lines inside code fences. Files mode keeps no version history (the git history is the
audit trail), and documents are never linked to areas: every document is workspace-level.

### `workspace.yml` and `area.yml`

`workspace.yml`: `schema_version`, `workspace_id` (UUID), `name`, `slug`, `description`,
`settings`, `created_at`, and `default_area` (the area slug commands fall back to). Older
workspaces may also carry `counters`, which the CLI no longer uses.

`areas/<slug>/area.yml`: `area_id`, `name`, `slug`, `description`, `git_url`, `default_branch`,
`agent_instructions_template`, `settings`, `created_at`.

`config.json` is the project configuration, not part of the workspace data: `mode: "local"` and an
`areas` map from directories (relative to the repository root) to area slugs. It has its own
`schema_version`, unrelated to the workspace schema. See
[ADR 0002](adr/0002-project-scoped-config.md).

## Work logs

`orbitmap log` (and `--log` on status changes) appends entries to a work log:

- a task's log is the `## Work Log` section at the end of the task file;
- an intent's, mission's or issue's log is `<NUMBER>.log.md` beside the record. It is created on the
  first entry and moves with the record.

An entry is a `###` heading with timestamp, type and author, then the content. Metadata passed
with `--meta`, and the from/to of a status change, ride in one trailing HTML comment:

```markdown
## Work Log

<!-- Append-only. Written by `orbitmap log` only. One entry per call. -->

### 2026-01-31T09:55:03Z · note · agent:local-agent

Started the signup form.

### 2026-01-31T09:55:12Z · status_change · agent:local-agent

Status changed from todo to in_progress by Local Agent.
<!-- orbitmap:metadata {"from":"todo","to":"in_progress"} -->
```

`orbitmap log` takes the types `note`, `code_change`, `decision` and `blocker`; the CLI itself
writes `status_change`, `outcomes_change` and `membership_change` entries. An entry heading must start with a date, so a `###` subheading
inside an entry's content stays content. Logs are append-only: the CLI only ever adds entries at
the end, copies existing ones verbatim, and never rewrites or deletes them. Appending to a task's
log does not change the task's `updated_at`.

## Schema version and migration

`workspace.yml` carries `schema_version`; the current value is **4**. A missing or unusable value
counts as 1. The first command that opens an older workspace migrates it in place under the
workspace lock and then writes the new version:

| From | Step |
| --- | --- |
| 1 | Documents move from `documents/` to `docs/` |
| 2 | The browsable tree: `intents/IN-x.md` and `missions/MS-x.md` become folders; tasks, issues and vibes move out of `areas/<slug>/{tasks,issues,vibes}/` and the root `issues/` (a record without `area` gets the slug of the folder it came from); `logs/<NUMBER>.md` becomes `<NUMBER>.log.md` beside its record |
| 3 | Each intent folder moves to where its `mission` says: `missions/MS-x/intents/IN-x/` or `intents/IN-x/` |

Every step is idempotent, so a run interrupted half-way finishes on the next command. A target that
already holds a different record stops the migration with an error naming both files; nothing is
overwritten. Two copies of a work log are merged entry by entry. A workspace already at schema 4
still sweeps files that an older CLI wrote into the old places, so a teammate on an older version
does not lose records.

A workspace whose `schema_version` is higher than the CLI knows is refused with
`LOCAL_SCHEMA_TOO_NEW` (409):

```text
Error [LOCAL_SCHEMA_TOO_NEW] (409): This workspace was written by a newer OrbitMap CLI (schema 5). Update the CLI: npm i -g orbitmap@latest
```

## Sharing through git

`.orbitmap/` is meant to be committed: `init` does not gitignore it, and the files are plain text
that diff and review well. `init` writes `.gitattributes` with `* text=auto eol=lf` so line endings
stay LF on every platform, and a `.gitignore` for the lock file and temporary files. The CLI does
not sync or resolve conflicts between machines; git does. In a merge:

- a link or unlink shows up as a file or folder rename;
- when a merge leaves an intent's `IN-x.md` in two folders, a copy whose folder contradicts its own
  `mission` loses, then the later `mission_changed_at` wins, then the copy inside a mission. The
  losing copies stay on disk unread; a task or issue present in both copies is read from the chosen
  folder only.

Files mode is for one person. Keep the workspace on a local disk, not in a synced folder or a
network share.

## Editing by hand

Commands are the intended way to change the workspace: they apply the status rules, keep links
and folders in step, and write logs. The format tolerates careful hand edits:

- **Safe:** the body text of a record or document; titles; extra frontmatter keys of your own
  (they are kept). A body the CLI rewrites keeps text it has no field for, such as text above
  `## Description`.
- **Avoid:**
  - Renaming or moving files. The file name is the number, and the folder follows the frontmatter.
  - Changing `id`, a `*_number` or a document's `slug`.
  - Editing or deleting work-log entries.
  - Committing `.lock` or `*.tmp` files.
- **With care:**
  - Editing `intent` or `mission`. A task or issue in the wrong folder is still found and is moved
    on its next write. An intent's folder and its `mission` field can disagree until the intent's
    next write puts them back in agreement.
  - Editing `status` or any other enum field. A hand edit skips the validation and the status
    rules that commands apply (see [ADR 0003](adr/0003-rules-layer.md)).

Every write takes the workspace's advisory `.lock` file and writes through a temporary file and a
rename. A lock left behind by a crashed process is removed by the next command when that process
is gone, or when the lock is older than 60 seconds.

## Not in files mode

Orbits, document sharing between areas (`doc-share`, `doc-unshare`, `doc-visibility`),
`doc-import --scope` and presigned uploads are refused with `NOT_SUPPORTED_IN_LOCAL_MODE`. There
is no team: the implicit user and agent are the only members. See [architecture](architecture.md)
for how the files store sits behind the same adapter interface as the cloud and Postgres modes.
