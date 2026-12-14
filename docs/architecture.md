# OrbitMap CLI — Architecture & Technical Decisions

The Agent API contract this CLI is tested against is pinned in `tests/contract/fixtures.ts`
(`PINNED_SCHEMA_VERSION` for the Agent API, `RULES_SCHEMA_VERSION` for the rule cases).

## Overview

The OrbitMap CLI (`orbitmap`) is how people and AI coding agents work with an OrbitMap workspace
from a shell: missions, intents, tasks, issues, ideas, vibes, documents and their work logs. Any
agent that can run a shell command can use it; `init` installs skills that teach Claude Code, Codex
and Cursor the workflow.

It stores the data in one of three ways, chosen per folder at `orbitmap init` (a bare run at a
terminal asks; Enter takes the storage the folder or the machine already uses, local files for a
newcomer; `--local` / `--postgres` / `--cloud` skip the question):

1. **Files** (`local`): Markdown files with YAML frontmatter in a workspace directory, usually
   `.orbitmap/` in the repository. One person, no account.
2. **Postgres** (`postgres`): a team's own PostgreSQL database, reached directly with each
   person's own database login. No account, no server in between
   ([ADR 0005](adr/0005-postgres-mode.md)).
3. **Cloud** (`cloud`): the hosted OrbitMap service over its Agent API (`/api/agent/*`), with the
   web app.

The commands and the agent skills are identical in all three, and the commands do not know which
one they run on.

## Architecture

**Three modes behind two adapters.** Commands are written once and know nothing about storage:
they call `createAdapter(area)` and get a `WorkspaceAdapter`. Which implementation they get is
decided by the resolved mode — `CloudAdapter` (the Agent API), or the account-free `LocalAdapter`
running on either Markdown files (`local`) or a team Postgres database (`postgres`).

```mermaid
flowchart TD
    agent["AI agent / human<br/>orbitmap &lt;cmd&gt;"] --> cmds["src/commands/*.ts<br/>parse args, format output"]
    cmds --> factory["createAdapter(area)<br/>src/adapters/factory.ts"]
    factory -->|"mode = cloud"| cloud["CloudAdapter<br/>src/adapters/cloud.ts"]
    factory -->|"mode = local / postgres"| local["LocalAdapter<br/>src/adapters/local/*"]
    cloud -->|"HTTPS<br/>Authorization: Bearer<br/>X-Orbitmap-Area"| api["OrbitMap Agent API<br/>/api/agent/*"]
    local --> seam["WorkspaceStore (the store seam)<br/>rules.ts · shapes.ts"]
    local -->|"RulesReader"| rules["src/rules/<br/>storage-neutral rules layer"]
    seam -->|"mode = local"| files["LocalStore (files)<br/>Markdown + YAML frontmatter"]
    seam -->|"mode = postgres"| pg["PgStore<br/>src/adapters/postgres/*"]
    pg -->|"pg driver, one login per person"| db[("team PostgreSQL<br/>schema orbitmap")]
```

Mode resolution is per project, first match wins: `--workspace <path>` (files) →
`ORBITMAP_MODE` → the nearest `.orbitmap/config.json` that sets `mode` → files auto-detect
(walk up from the current directory looking for `.orbitmap/workspace.yml` or `.orbitmap/link.json`,
as git looks for `.git`) → `mode` in `~/.orbitmap/config.json` → `cloud`. A `mode` value this CLI
does not know is refused with `UNSUPPORTED_MODE`, never read as cloud. The project rungs keep
projects independent: a folder set up for files stays on files whatever another project or the
global config says ([ADR 0002](adr/0002-project-scoped-config.md)).

### The adapter interface *is* the Agent API contract

`src/adapters/types.ts` defines `WorkspaceAdapter` with the method surface of the Agent API: same
names, same parameters, same **raw envelope** return shapes (`{ data: … }`, unwrapped by the
command modules, never by the adapter). `LocalAdapter` therefore returns responses that are
shape-compatible with the envelopes the contract fixtures describe — same field names, same enums,
same error envelope `{ error: { code, message, status } }`.

Three consequences follow, and they are the reason for the rule:

1. The golden-fixture contract suite in `tests/contract/` doubles as the `LocalAdapter`'s test
   oracle.
2. **No command branches on the mode.** A feature a store cannot provide is rejected by the
   *adapter*, throwing `OrbitMapAPIError` with code `NOT_SUPPORTED_IN_LOCAL_MODE` (the message
   names the actual mode), which the error printer renders unchanged (exit code 1).
3. Moving data between modes is a data copy, not a translation. One direction exists: `init
   --postgres` moves a files workspace into Postgres.

Where the modes genuinely differ, the adapter exposes an **optional capability method** instead of
the command asking which mode it runs in:

- `listStartCandidates()` — every `todo` task in one call, for `start`'s auto-pick; without it the
  command pages through `getTasks`.
- `documentsAreWorkspaceWide()` — true in a files workspace, where a document is never linked to an
  area; `doc-import` then lands it at workspace level instead of in the resolved area.
- `describeStorage()` — the workspace the store holds, and its database and person when it has
  them; `context` prints it. The cloud names its workspace through the project config and
  `getContext` instead.

Some commands are about one storage by nature and say so: `db`, `team` and `history` operate on the
Postgres database, `init --postgres` sets it up, and `doctor` checks the setup of whatever mode the
folder uses.

Server-only fields the `LocalAdapter` cannot know are filled with stable placeholders, never
omitted: `account_id` = `0`, `workspace_id` = the workspace's own uuid, and in files mode the
creator is the implicit `local-agent`. A document read returns its content inline; there is no
`download_url` outside the cloud.

### The store seam: one rule layer, two stores

`LocalAdapter` and the entity modules under `src/adapters/local/entities/` are the only domain code
for the account-free modes. They reach storage through `ctx.store`, a storage-neutral
`WorkspaceStore` (`src/adapters/local/workspace-store.ts`) with no paths, no file names and no lock
files in its surface. Two implementations exist: the **files store** (`LocalStore`,
`local/store.ts`) and **`PgStore`** (`src/adapters/postgres/pg-store.ts`), which maps the same
record shapes to the tables in `migrations/` — [the mapping is documented
here](postgres-store-mapping.md). (The `Local*` names predate Postgres mode: "local" there means
"not the cloud".) `createAdapter()` builds a `PgStore` when the mode is `postgres`
(`src/postgres-config.ts` resolves the connection; the `pg` driver is imported lazily on the first
connection, so files and cloud users pay nothing at startup).

- **Moving files to Postgres.** `src/commands/init-files-move.ts` decides and asks,
  `src/adapters/postgres/files-import-source.ts` reads a temporary copy of the workspace and lists
  its defects, `files-import.ts` writes the rows in one transaction. It goes past the store, because
  the store cannot set dates: the triggers stamp them. See
  [ADR 0005](adr/0005-postgres-mode.md), decision 10.
- **Transactions.** Every adapter method runs inside one `store.transaction('read' | 'write', fn)`.
  On files a write holds the advisory `<workspace>/.lock`. On Postgres a write is a `READ COMMITTED`
  transaction that first takes a namespaced `pg_advisory_xact_lock` on the workspace, so the gates,
  the content guard, task claims and `VERSION_CONFLICT` checks run serialised exactly as on files; a
  read is `READ ONLY REPEATABLE READ`. The transaction travels in `AsyncLocalStorage`; a query
  outside it is a bug. Timeouts (`lock_timeout` → `LOCK_TIMEOUT`) are set per transaction, only
  transaction-level locks are used, and no session-level setting is made, so poolers (PgBouncer,
  Supavisor) work.
- **Identity.** The files store has one implicit identity (`me` + `local-agent`); a Postgres store
  reads its people when it opens, and `store.identity` says who acts. On Postgres the identity is
  the **database login**: `BEFORE` triggers stamp every actor column from `session_user` and every
  timestamp from the database clock, and an `AFTER` trigger appends before/after values to
  `changes`. The client declares only the agent-tool label (`orbitmap.client`). Entity code asks the
  identity (who holds a task, who else may hold it) and asks the store for capabilities it may lack
  (`documentAreas`, `now()`) instead of branching on the mode.
- **Schema.** The CLI owns it: migrations ship in the package (`migrations/`), `orbitmap db migrate`
  applies them explicitly (schema owner only), and a CLI never migrates on connect.
- **Parity.** The vendored golden rule cases are replayed on files (`tests/contract/`) and on
  `PgStore` (`npm run test:pg`, a Docker Postgres; a visible skip notice when none is reachable).

Why this shape rather than a separate Postgres adapter: [ADR 0005](adr/0005-postgres-mode.md).

### Rules layer (`src/rules/`)

The rules the hosted app enforces on a status change live in one storage-neutral layer, not in the
adapters: the status gates (log required on an intent or mission status change, open items on
close with `close_with_open_items=relocate|cancel|force`, outcomes required and verified, the
single active mission, issue and idea status maps), the work-log content guard (minimum length,
transition-line restatement, near-duplicate of recent entries), the outcomes-list parser, the
guidance texts returned after status changes and refusals, and the `status_change` /
`outcomes_change` entries the server writes itself. The layer reads state only through a
`RulesReader` (an intent with its tasks and issues, a mission with its intents, an item's log
entries, a task's work log) and never imports from `src/adapters/`; a test guards that boundary.
`LocalAdapter` implements the reader (`local/rules-reader.ts`), calls the layer before it writes,
and puts the guidance in the response's top-level `instructions` block — the same field the cloud
uses. Fragments of a guidance text that only make sense in the cloud are listed in
`CLOUD_ONLY_FRAGMENTS` (`src/rules/guidance.ts`) and replaced by local wording. Storage-bound
validation (enums, uniqueness, dependency cycles, the `start` order) stays in `local/rules.ts`.

Parity with the app is proven by golden rule cases (`tests/contract/fixtures/rules/`, vendored from
the app with their own manifest and `schema_version`), replayed end to end on a files workspace and
on Postgres. See [ADR 0003](adr/0003-rules-layer.md).

### Thin client (cloud mode)

In cloud mode the CLI is a **thin client**: every command is one or a few REST calls, and
validation, authorization and persistence are server-side. `CloudAdapter` never reimplements server
rules and never caches domain state; the only local copy is the document cache in
`<project>/.orbitmap/docs/`. See [ADR 0001](adr/0001-local-mode.md) for why this is a property of
`CloudAdapter` rather than of the whole CLI.

### Files workspace

Files mode stores every record as one Markdown file named by its number: YAML frontmatter carries
the fields, the body carries the long text, and relations are entity numbers and slugs. Intents and
missions are folders that hold their tasks, issues and work logs; work with neither sits in
`inbox/`; the area is a field. `LocalStore.canonicalPath` is the one record → path mapping, and
`writeEntity` moves a file whose canonical path changed, under the workspace lock. Entity codes are
random six-character codes, unique across kinds, so two branches creating items at once do not
collide on merge. Writes are atomic (temp file + rename); a stale lock (dead process on this host,
or older than 60 s) is broken automatically. `workspace.yml` carries `schema_version`; an older
workspace is migrated on the first command and a newer one is refused with `LOCAL_SCHEMA_TOO_NEW`.

The full on-disk format is in [files-format.md](files-format.md); the layout decision in
[ADR 0004](adr/0004-files-tree-layout.md).

## Domain Model

| Level | Prefix | Scope | CLI command group |
|-------|--------|-------|-------------------|
| Workspace | — | owns everything below | (implicit — via the project config) |
| Area | — | one product / repo / domain | `areas`, `create-area`, `map-area`, `members`, `overview` |
| Orbit | — | workspace-level grouping across areas (cloud only) | `orbit` |
| Intent | `IN-` | desired outcome, holds tasks and issues | `intent`, `intents` |
| Mission | `MS-` | the workspace's current focus | `mission`, `missions` |
| Task / Issue / Idea / Vibe | `TS-` / `IS-` / `ID-` / `VB-` | area-level work objects | `tasks`, `task`, `issue`, `idea`, `vibe` |
| Document | slug | workspace-level, linked to any number of areas | `docs`, `doc`, `doc-*` |

Tasks and vibes are area-scoped, issues are area-scoped with a nullable area, and missions, intents,
ideas and documents are workspace-scoped.

## Technology Stack

| Component | Technology | Purpose |
|-----------|-----------|---------|
| Runtime | Node.js 20+ | Cross-platform CLI execution |
| Language | TypeScript (strict, ES modules / NodeNext) | Type safety |
| CLI framework | Commander.js | Command parsing, help generation |
| HTTP client | Native `fetch` | Agent API calls |
| Build | `tsc` | Compilation to `dist/` |
| Tests | Vitest | Unit, contract and Postgres suites |

### Three runtime dependencies

`commander` for CLI parsing, `yaml` for the files mode's frontmatter (hand-rolling a YAML parser
for user-editable files was not an option), and `pg` for Postgres mode, imported lazily. HTTP uses
Node's built-in `fetch`.

## Authentication & Context Model

- **Files:** no authentication; filesystem access to the workspace directory is the credential.
  There is exactly one implicit user (`me`) and one implicit agent (`local-agent`).
- **Postgres:** each person's own database login. The connection URL comes from
  `ORBITMAP_DATABASE_URL` or from `~/.orbitmap/credentials.json` (`databases`, keyed by the
  project's non-secret `database` value); it is never written to a committable file or printed.
- **Cloud:** one Agent API key per agent (`Authorization: Bearer`), from `ORBITMAP_API_KEY` or a
  named agent profile in `~/.orbitmap/credentials.json` (`src/credentials.ts`). The area travels in
  the `X-Orbitmap-Area` header, the workspace in `X-Orbitmap-Workspace`, and the CLI version in
  `X-Orbitmap-Cli-Version` (a server may answer an old CLI with `426 CLI_UPGRADE_REQUIRED`).

Config files hold no secrets (ADR 0002).

**The area header does not narrow a list.** Every list spans every area the caller reaches and
every assignee; only an explicit `area_id` narrows one, and it accepts several refs
comma-separated. The CLI keeps the two apart: `resolveArea` returns the context area (the header,
used for writes and single-object reads) *and* the refs someone explicitly named with `--area` /
`ORBITMAP_AREA`, which the adapter sends as `area_id`. A directory-derived area never becomes a
filter: it would quietly hide a sibling area's work.

### Configuration resolution

Each field resolves on its own (per-field walk-up, [ADR 0002](adr/0002-project-scoped-config.md)).

**Area** — one ladder, `resolveArea` in `src/workspace-resolve.ts`:

1. Explicit `--area` flag
2. `ORBITMAP_AREA`
3. `.orbitmap/link.json` (`area`), found by walking up from the current directory
4. The nearest `.orbitmap/config.json` **that sets `area`** (a per-directory marker)
5. The current directory matched against the `areas` map of the nearest config that sets one, plus
   out-of-tree areas in `link.json`; the deepest mapping wins (`resolveAreaDirectoryMap`)
6. `default_area` in the files workspace's `workspace.yml`
7. `area` in `~/.orbitmap/config.json` — deprecated, warns when used
8. Files mode only: the workspace's single area, when it has exactly one

Rungs 6 and 8 read the workspace and live in `createLocalContext`
(`src/adapters/local/context.ts`). No area is **not** a global error: only area-scoped operations
raise `AREA_CONTEXT_REQUIRED`, whose `details` list the mapped directories.

**Workspace** — two independent questions:

- *Which directory on this disk* (files mode), `resolveWorkspacePath`: `--workspace <path>` →
  `ORBITMAP_WORKSPACE` → `.orbitmap/link.json` (`workspace`) → the nearest `.orbitmap/workspace.yml`
  → the `.orbitmap/` directory of the nearest config that sets `mode: "local"`, when it is a
  workspace → global `workspace_path` (absolute only).
- *Which workspace in the backend* (cloud), `resolveWorkspaceId`: `--workspace-id <slug-or-uuid>` →
  `ORBITMAP_WORKSPACE_ID` → the nearest `.orbitmap/config.json` that declares one → global config.
  A config declares it as `workspace_id` (the binding) with `workspace` beside it as a label; see
  D14.

The two never trade places: a path is never an identity, and `--workspace-id` does not switch
modes. `--workspace` takes an optional path (`--workspace [path]`) because Commander parses a
program-level option anywhere in argv, and the bare flag means "file at workspace level" on
`idea add`; `setWorkspaceFlag` in `src/index.ts` drops the bare boolean so it never reaches the
mode ladder.

**One workspace = one directory = one `.orbitmap`.** That directory holds the workspace's config and
the single copy of its documents, so "where is my workspace" has exactly one answer:
`findProjectOrbitMapDir` (`src/paths.ts`) follows an out-of-tree area's back-pointer when there is
one, and otherwise stops at the **first** ancestor that declares a workspace. `orbitmap init`
refuses to create a nested layout by accident (`--allow-nested` in a script). See
[ADR 0002 §9](adr/0002-project-scoped-config.md).

**API key / agent** — `resolveAuth` in `src/config.ts`: `ORBITMAP_API_KEY` → otherwise an agent
name (`ORBITMAP_AGENT` → nearest config that sets `agent` → global config `agent` → `"default"`)
looked up in `credentials.json`.

**API URL**: `ORBITMAP_API_URL` → the built-in default. There is no config-file override.

**Database URL** (Postgres): `ORBITMAP_DATABASE_URL` → the `credentials.json` entry named by the
nearest config that sets `database`. A URL for another database than the project's is refused
(`DATABASE_KEY_MISMATCH`) unless `ORBITMAP_ALLOW_DATABASE_MISMATCH=1`.

## Project Structure

```
src/
├── index.ts                # Entry point — Commander registration only
├── adapters/
│   ├── types.ts            # WorkspaceAdapter — the storage contract (= the Agent API shapes)
│   ├── factory.ts          # createAdapter(area) — Cloud, or Local on a files or Postgres store
│   ├── cloud.ts            # CloudAdapter — every Agent API call
│   ├── local/
│   │   ├── adapter.ts      # LocalAdapter — WorkspaceAdapter over a WorkspaceStore
│   │   ├── workspace-store.ts  # WorkspaceStore — the storage-neutral store interface (the seam)
│   │   ├── store.ts        # LocalStore: frontmatter, atomic writes, lock, entity codes, migration
│   │   ├── store-content.ts, markdown-sections.ts  # Record content ↔ Markdown body
│   │   ├── markdown-structure.ts  # Section parser behind `doc --section` and doc-patch
│   │   ├── context.ts      # Resolved workspace/area/identity for one invocation
│   │   ├── identity.ts     # Who acts and who else exists
│   │   ├── rules.ts        # Storage-bound validation (enums, uniqueness, cycles, start order)
│   │   ├── rules-reader.ts # RulesReader over the store (feeds src/rules/)
│   │   ├── shapes.ts, lists.ts  # Records → API-shaped responses and paged lists
│   │   ├── types.ts        # Record types (frontmatter schemas), LOCAL_SCHEMA_VERSION
│   │   └── entities/       # tasks, work-items (issues/ideas/vibes), planning, documents, logs
│   └── postgres/           # PgStore, connection, locks, migrations, identity, history, team, member access
├── rules/                  # Storage-neutral rules layer; no adapter imports
├── workspace-resolve.ts    # Mode, workspace directory, workspace id and area resolution
├── paths.ts                # Where every OrbitMap file lives; the walk-up discovery
├── project-config.ts       # Project config schema + per-field reads
├── config.ts               # Global config (load, migrate, save) + resolveAuth
├── credentials.ts          # ~/.orbitmap/credentials.json: agent keys and database URLs (0600)
├── postgres-config.ts      # Postgres mode: which database, no secrets in errors
├── write-target.ts         # The "→ creates in area X" announcement and confirmation of writes
├── id-resolve.ts           # Object-reference parsing (TS-x, bare code, uuid)
├── doc-cache.ts            # Document cache + .gitignore entries
├── agent-instructions.ts   # The thin block and the six skills — single source of truth
├── agent-presence.ts, install-health.ts, install-refresh.ts  # Which agents exist; skill health and auto-refresh
├── update-check.ts         # Daily "newer CLI" notice and the stale-setup guard
├── output.ts, errors.ts    # Formatting, OrbitMapAPIError and error normalisation
└── commands/               # One file per command (or command group)
    ├── init.ts, init-postgres.ts, pg-connect.ts  # Setup: files, cloud, Postgres
    ├── setup-agent.ts, uninstall.ts, off.ts      # Skills install; removal; off/on per folder
    ├── emit-instructions.ts                       # Hook relay for Claude Code and Codex
    ├── doctor.ts, db.ts, team.ts, history.ts      # Setup check; Postgres schema, people, audit trail
    ├── context.ts, scan.ts                        # Session context; first-proposal digest
    ├── areas.ts, create-area.ts, map-area.ts, agents.ts, overview.ts
    ├── tasks.ts, task.ts, task-update.ts, start.ts, status.ts, create.ts, subtask.ts (`split`),
    │   assign.ts, dep.ts, get.ts, log.ts
    ├── intent.ts, mission.ts, orbit.ts
    ├── issues.ts, ideas.ts, vibes.ts
    └── docs.ts, doc.ts, doc-import.ts, doc-update.ts, doc-patch.ts, doc-meta.ts,
        doc-status.ts, doc-share.ts, doc-errors.ts, docs-cache.ts

migrations/                 # Postgres schema (0001_init.sql, …), shipped in the package
tests/
├── contract/               # Offline contract suite pinned to the hosted API's recorded answers
│   └── fixtures/           # Vendored golden responses + rule cases (sha256-verified, never hand-edited)
├── pg/                     # Postgres suite (npm run test:pg)
├── rules/                  # Rules-layer unit tests
└── *.test.ts               # Unit and integration tests per command / behaviour
```

## Command → API Endpoint Mapping

The tables below are the **cloud** binding. In files and Postgres mode the same commands call the
corresponding `LocalAdapter` method, which returns the same envelope; the orbit rows (and, in files
mode, the document-sharing rows) reject with `NOT_SUPPORTED_IN_LOCAL_MODE`.

### Tasks
| Command | HTTP | Endpoint |
|---------|------|----------|
| `tasks` | GET | `/tasks` (`status`, `priority`, `area_id` (multi), `orbit_id`, `intent_id`, `mission_id`, `agent_id`, `unassigned`, `all`, `limit`, `cursor`) |
| `task <id>` | GET | `/tasks/{id}` or `/tasks/by-number/{num}` |
| `start [id]` | POST | `/tasks/{id}/start` or `/tasks/start` |
| `status <id> <s>` | PATCH | `/tasks/{id}/status` |
| `create <title>` | POST | `/tasks` |
| `split <pid> <title>` | POST | `/tasks/{pid}/split` |
| `task update <tid>` | PATCH | `/tasks/{tid}/content` |
| `dep add <tid> <target>` | POST | `/tasks/{tid}/dependencies` |
| `dep remove <tid> <target>` | DELETE | `/tasks/{tid}/dependencies/{target}` |

Every `{id}`/`{tid}`/`{pid}`/`{target}` above is a **resolved UUID**: a prefixed or bare task
reference is turned into one by `CloudAdapter.taskId()` via `/tasks/by-number/{num}` before the
request is built (see [D5](#d5-object-reference-resolution-in-the-adapter-layer)). `task <id>` needs
no second request — a by-number reference is answered by `/tasks/by-number/{num}` directly.

### Assignment
| Command | HTTP | Endpoint |
|---------|------|----------|
| `assign <tid> [aid]` | PATCH | `/tasks/{id}/assign` |
| `assign IS-… \| --type issue` | PATCH | `/issues/{id}/assign` |
| `assign ID-… \| --type idea` | PATCH | `/ideas/{id}/assign` |
| `assign IN-… \| --type intent` | PATCH | `/intents/{id}/assign` |

### Work Logs
| Command | HTTP | Endpoint |
|---------|------|----------|
| `log <tid> <msg>` | POST | `/tasks/{tid}/logs` |
| `log IN-… \| MS-… \| IS-… <msg>` | POST | `/intents/{id}/logs`, `/missions/{id}/logs`, `/issues/{id}/logs` |

### Documents
| Command | HTTP | Endpoint |
|---------|------|----------|
| `docs` | GET | `/documents` |
| `doc <id>` | GET | `/documents/{id_or_slug}` (`full`, `section`, `mode`) |
| `doc-import <title>` | POST | `/documents` — or `/documents/upload-url` + `/documents/confirm-upload` |
| `doc-update <id>` | PUT | `/documents/{id_or_slug}` — or `/documents/{id}/upload-url` + `/confirm-upload` |
| `doc-patch <id>` | PATCH | `/documents/{id_or_slug}` |
| `doc-meta <id>` | PATCH | `/documents/{id_or_slug}/metadata` (title/type/context; no version bump, slug immutable) |
| `doc-share <did> <aid>` | POST | `/documents/{did}/share` (body `area_id`) |
| `doc-unshare <did> <aid>` | DELETE | `/documents/{did}/share/{aid}` |
| `doc-visibility <did> <aid>` | PUT | `/documents/{did}/share/{aid}/visibility` |
| `docs pull [slug]` | GET | `/documents/{slug}` (download to cache) |
| `docs list-cache` | — | Local cache listing |
| `docs clean` | — | Remove stale cached docs |

### Issues
| Command | HTTP | Endpoint |
|---------|------|----------|
| `issues` / `issue list` | GET | `/issues` |
| `issue show <id>` | GET | `/issues/{id_or_number}` |
| `issue register` | POST | `/issues` (`intent_id` optional) |
| `issue edit <id>` | PATCH | `/issues/{id_or_number}/content` |
| `issue status <id> <s>` | PATCH | `/issues/{id_or_number}/status` |
| `issue resolve <id>` | PATCH | `/issues/{id_or_number}/status` (there is no `/resolve` route) |

### Vibes
| Command | HTTP | Endpoint |
|---------|------|----------|
| `vibes` / `vibe list` | GET | `/vibes` |
| `vibe show <id>` | GET | `/vibes/{id}` |
| `vibe log` | POST | `/vibes` |
| `vibe update <id>` | PATCH | `/vibes/{id}` |
| `vibe delete <id>` | DELETE | `/vibes/{id}` (hard delete; the CLI confirms first unless `--yes`/`--json`) |

### Ideas
| Command | HTTP | Endpoint |
|---------|------|----------|
| `ideas` / `idea list` | GET | `/ideas` |
| `idea show <id>` | GET | `/ideas/{id_or_number}` |
| `idea add` | POST | `/ideas` (`scope: workspace\|area`, always explicit) |
| `idea status <id>` | PATCH | `/ideas/{id_or_number}/status` |
| `idea update <id>` | PATCH | `/ideas/{id_or_number}/content` (title/content/priority; status stays on its own route) |

### Orbits (cloud only)
| Command | HTTP | Endpoint |
|---------|------|----------|
| `orbit list` | GET | `/orbits` (`area_id`, `workspace_id`) |
| `orbit show <id>` | GET | `/orbits/{id_or_slug}` |
| `orbit create <name>` | POST | `/orbits` |
| `orbit update <id>` | PATCH | `/orbits/{id_or_slug}` |
| `orbit items <id>` | GET | `/orbits/{id}/items` (`object_type`) |
| `orbit attach <id>` | POST | `/orbits/{id}/items` (`action: attach`) |
| `orbit detach <id>` | POST | `/orbits/{id}/items` (`action: detach`) |
| `orbit area link <id> <aid>` | POST | `/orbits/{id}/areas` |
| `orbit area unlink <id> <aid>` | DELETE | `/orbits/{id}/areas/{aid}` |
| `orbit dep <id> <target>` | POST | `/orbits/{id}/dependencies` |

### Intents
| Command | HTTP | Endpoint |
|---------|------|----------|
| `intents` / `intent list` | GET | `/intents` |
| `intent show <id>` | GET | `/intents/{id_or_number}` |
| `intent create <title>` | POST | `/intents` |
| `intent update <id>` | PATCH | `/intents/{id_or_number}` (`roadmap_priority` = the roadmap lane) |
| `intent link <id>` | POST | `/intents/{id}/items` |
| `intent unlink <id>` | DELETE | `/intents/{id}/items` |
| `intent orbit <id> [oid]` | PUT / DELETE | `/intents/{id}/orbit` |

### Missions
| Command | HTTP | Endpoint |
|---------|------|----------|
| `missions` / `mission list` | GET | `/missions` |
| `mission show <id>` | GET | `/missions/{id_or_number}` |
| `mission create <title>` | POST | `/missions` |
| `mission update <id>` | PATCH | `/missions/{id_or_number}` |
| `mission status <id> <s>` | PATCH | `/missions/{id}/status` (`move_target_mission_id`) |
| `mission link <id>` | POST | `/missions/{id}/items` |
| `mission unlink <id>` | DELETE | `/missions/{id}/items` |

### Areas, context and setup
| Command | HTTP | Endpoint |
|---------|------|----------|
| `context` | GET | `/context` (`area_id`) |
| `areas` | GET | `/areas` |
| `create-area <name>` | POST | `/areas` |
| `members <aid>` | GET | `/areas/{aid}/members` |
| `overview [aid]` | GET | `/areas/{aid}/overview` |
| `init --cloud` (key reuse, new workspace) | GET / POST | `/me`, `/workspaces` |
| `init --cloud` (empty folder) | POST | `/onboarding/scan` |

## Public Repository and Release

- **Licence.** Apache-2.0 (`LICENSE`, `NOTICE`). The licence does not cover the name and the logo:
  `TRADEMARKS.md`. Source files carry no licence headers.
- **Contributions** come in under the same licence with a DCO sign-off instead of a contributor
  agreement; `scripts/check-dco.sh` checks every commit of a pull request (`dco.yml`).
- **CI** (`ci.yml`) runs `npm run verify` on Node 20 and 24, the Postgres suite on the newest
  PostgreSQL (the version-dependent files also on 13, the supported floor), and the README quickstart with the packed package in an empty home directory. The README
  block is the test's input (`scripts/run-readme-quickstart.mjs`), so the two cannot drift apart.
- **Release.** A tag `vX.Y.Z` that matches `package.json` publishes to npm with provenance
  (`release.yml`), trusted over OIDC; no npm token exists.

---

## Design Decisions

### D1: Commander.js over alternatives
Commander.js was chosen for its maturity, zero-config help generation, and widespread familiarity.
Alternatives considered: yargs (heavier), clipanion (less known).

### D2: One bearer key per agent
Cloud requests authenticate with the agent's own key in the `Authorization: Bearer` header, the same
scheme the hosted service uses for every agent client, so the server needs no CLI-specific auth.

### D3: Project config first, global config as a fallback
`<project>/.orbitmap/config.json` says which mode, workspace, agent and areas a folder uses and is
meant to be committed; `~/.orbitmap/config.json` is a fallback for fields a project does not set.
Environment variables override both. See [ADR 0002](adr/0002-project-scoped-config.md).

### D4: `--json` flag for all commands
Every command supports `--json` for machine-readable output. Useful for scripting and for AI agents
that prefer structured data.

### D5: Object-reference resolution in the adapter layer
Every command that takes an object reference accepts the prefixed display ID the CLI prints
(`TS-abc123`), the bare 6-character code (`abc123`) or the UUID, interchangeably. One shared
predicate in `src/id-resolve.ts` — `isObjectNumber()`, `/^([A-Z]{2}-)?[a-z0-9]{6}$/` — makes the
number-vs-UUID decision; a UUID can never match it, so a UUID is never sent to the task by-number
endpoint.

The Agent API is asymmetric here: `/issues/{id_or_number}`, `/ideas/{id_or_number}`,
`/intents/{id_or_number}` and `/missions/{id_or_number}` resolve a prefixed ID server-side, so the
CLI passes the reference verbatim (there is no `by-number` variant of any of them) — but **tasks do
not**: a non-UUID task reference goes through `/tasks/by-number/{n}`. `CloudAdapter` absorbs that: a
private `taskId()` resolves the reference once per distinct value (memoised per adapter instance)
and returns a UUID untouched, so UUID input still costs one request. `LocalAdapter` resolves every
reference itself, so both sides behave identically.

Resolution does **not** live in the commands: a new task command inherits prefixed-ID support
instead of having to remember it. `assign` reads the prefix itself to detect the object type — a
routing decision, not resolution — and passes the reference on unstripped.

### D6: File-based document import/update
`doc-import` and `doc-update` read content from files (`--file`) rather than arguments or stdin,
which avoids shell escaping issues with long Markdown. In the cloud, large files go through the
presigned-upload flow, falling back to the inline endpoint on 404.

### D7: `doc-patch` with optimistic locking
`doc-patch` takes a JSON array of operations (`--operations`) or convenience flags
(`--replace-section`, `--insert-section`, `--delete-section`, `--append`) and checks
`--base-version` against the document's version. `replace_section` keeps the heading line and
replaces only the content below it. `CONTENT_UNAVAILABLE` (503) and `PATCH_RESULT_EMPTY` (422) get
friendly messages.

### D8: Consumer contract tests against recorded API answers
In cloud mode the only thing that silently breaks the CLI is the hosted API changing a response
shape under a field a command reads. `tests/contract/` pins that surface offline against **golden
fixtures**: responses recorded from the hosted API and vendored into `tests/contract/fixtures/` by
the maintainers, with a `manifest.json` carrying their `schema_version` and a sha256 per file. A
breaking change on the server bumps the version and trips the `PINNED_SCHEMA_VERSION` pin in
`tests/contract/fixtures.ts` before the drift reaches users. The same suite runs the real command
functions against both adapters. See `tests/contract/README.md`.

Because the goldens are sha256-verified, `.gitattributes` forces `eol=lf`; a Windows checkout would
otherwise corrupt them.

### D9: One area key
The area has one name everywhere: the `--area` flag, `ORBITMAP_AREA`, the `area` config key, the
`X-Orbitmap-Area` header and the `area_id` parameter. There is no second machine-wide key that could
redirect another project's commands; the place to pin an area is the project's own
`.orbitmap/config.json`.

### D10: Intents, missions and orbits follow the Agent API
The CLI mirrors the Agent API rather than inventing its own surface:

- **Intents** use `--outcome`, `--design` and `--plan` (not a description) and the status set
  `new / design / plan / build / done / cancelled`.
- **`intent create --orbit`** is *create* + *set orbit*. The attach is a soft failure: a failed
  attach leaves the created intent in place, reports the error, and does not retry — silently
  rolling back a created object would be worse than a reported partial success.
- **Missions** allow a single `active` mission; `--move-to` relocates unfinished work on
  completion or cancellation. Linking a task or issue to a mission clears its `intent_id`.
- **Orbits** (cloud only): the API has no orbit delete and no dependency remove, so the CLI exposes
  archiving via `orbit update --status archived` instead of a `delete` that would fail.

### D11: Generic `assign` with prefix auto-detection
`assign <id> [agent-id]` detects the type from the prefixed ID (`TS-`, `IS-`, `ID-`, `IN-`) and
routes to the matching endpoint; `--type` disambiguates bare UUIDs and defaults to `task`.

### D12: Billing/usage errors normalised in the client
Most API errors arrive in the envelope `{error: {code, message, status}}`. Billing and usage-limit
rejections (402/429) instead use a flat shape where `error` is a *string*. The client dispatches on
the type of `error` — not on the status code — and maps the flat shape to `PAYMENT_REQUIRED` (402),
`RATE_LIMITED` (429), or `USAGE_LIMIT` (anything else), keeping the remaining body fields as
`details`.

### D13: Several modes behind an adapter, not behind command branches
Files and Postgres mode could have been `if (mode === …)` branches inside the commands. They are
instead implementations of one interface, chosen once in `createAdapter()`. Commands stay
storage-agnostic, the contract suite runs against every backend, and unsupported features surface
as ordinary API-shaped errors. Where modes genuinely differ, an optional capability method on the
adapter answers the question (see above). The cost — the CLI contains domain rules that also live
on the server — is recorded in [ADR 0001](adr/0001-local-mode.md) and contained by the rules layer
and its golden cases ([ADR 0003](adr/0003-rules-layer.md)).

### D14: Binding the workspace by id, not by its slug
A slug is derived from a human-typed name and changes when the workspace is renamed, so a config
that named the workspace by slug stopped resolving after a rename. The committed shape is:

```jsonc
{
  "schema_version": 1,
  "mode": "cloud",
  "agent": "my-agent",
  "workspace_id": "019c9505-0000-7000-8000-000000000001", // the binding — sent upstream
  "workspace": "acme",                                    // a label, never the lookup key
  "areas": { ".": "web" }
}
```

`workspace_id` is what travels as `X-Orbitmap-Workspace`. `workspace` survives as a label for
whoever opens the committed file.

**The slug-only shape keeps working.** `resolveWorkspaceId` reads `workspace` when no
`workspace_id` is there and flags the result as legacy; `CloudAdapter` then rewrites the file into
the id shape after the first **successful** response — once per process, merged, so unknown keys
and the `areas` map survive. A call that fails for an unrelated reason changes nothing. There is no
`schema_version` bump: the field's presence is the shape marker.

**A wrong id has no safety net, by design.** The server may answer an unresolvable *slug* from the
key's pinned workspace, but never an unresolvable uuid, because falling back on an exact identity
would silently redirect a write; such an id fails with 404 `WORKSPACE_NOT_FOUND`. The CLI therefore
only writes an id it has just read back from `GET /areas` and matched exactly against the
configured ref. When the configured slug matches no visible workspace, the file is **left on the
slug**: a stale slug keeps working, a wrong id would not.
