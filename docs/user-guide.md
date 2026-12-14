# OrbitMap CLI — User Guide

## Installation

OrbitMap CLI requires **Node.js 20+**.

```bash
# Run directly with npx (no install needed)
npx orbitmap --help

# Or install globally
npm install -g orbitmap
```

To try it without an account, run `orbitmap init --local` in a project folder; the
[quickstart](../README.md#quickstart) goes from there to your first intent. The CLI is open source
under Apache-2.0.

This guide is the full reference. The [README](../README.md) is the short tour;
[files-format.md](files-format.md) describes the on-disk format of local mode, and
[Reference](#reference) at the end collects the command summary, configuration files,
environment variables and resolution order.

## Concepts: workspace, area, orbit, intent, mission

Before the commands, the object model — the CLI mirrors it 1:1:

| Level | Prefix | What it is |
|-------|--------|-----------|
| **Workspace** | — | Top-level container owning areas, orbits, intents, missions |
| **Area** | — | One product / repo / domain — the default scope of most commands |
| **Orbit** | — | Cross-area grouping (a theme or initiative); any object type can be attached |
| **Intent** | `IN-` | A desired outcome; tasks and issues link to it |
| **Mission** | `MS-` | A time-boxed workspace focus; only one can be `active` |
| **Task** | `TS-` | The unit of work agents execute |
| **Issue** | `IS-` | A reported problem |
| **Idea** | `ID-` | A future possibility |
| **Vibe** | `VB-` | Ad-hoc context outside the task lifecycle |

Orbits are a cloud feature; files and Postgres mode refuse them (use an intent instead).
Documents are a workspace-level object linked to any number of areas (see
[Working with Documents](#working-with-documents)).

## Initial Setup

Run the interactive setup wizard:

```bash
npx orbitmap init
```

A bare `init` in a terminal first asks where your OrbitMap data lives:

- **Local files (open source, no account)**: plain Markdown files in a directory you choose, for one
  person ([Local setup](#local-setup));
- **Your own Postgres (open source, no account; for teams)**: a database your team runs
  ([Postgres mode](#postgres-mode-team));
- **OrbitMap cloud (account)**: the hosted product with the web app; it asks for your API key next
  ([Cloud setup](#cloud-setup)).

The first option on the list, which Enter takes, is the one you already use: the mode this folder is
set up in; otherwise the cloud when an OrbitMap key is saved on this computer, or Postgres when a
Postgres connection is. When nothing is saved, or both are, local files come first.

`init --local`, `init --postgres` and `init --cloud` skip the question, and so does any cloud-only flag
(`--key`, `--token`, `--workspace-id`, `--new-workspace`, `--allow-nested`, `--advanced`, `--global`).
With an OrbitMap account use `npx orbitmap@latest init --cloud`, as the app shows it.

**Without a terminal** (a script, CI, an agent's shell, piped stdin) a bare `init` never guesses.
When this folder is already set up, or this computer has exactly one kind of saved connection (an
OrbitMap key, or a Postgres connection), it uses that and says so. Otherwise it stops with exit
code 1 and asks for `--local`, `--postgres` or `--cloud`. `--key` / `--token`, a cloud-only flag, or
`ORBITMAP_API_KEY` in the environment still mean the cloud. Piped stdin is never read as the mode
answer, so a script that pipes a key passes `--cloud`:

```bash
printf '%s\n' "$ORBITMAP_KEY" | orbitmap init --cloud
```

A folder already set up for Postgres is never re-initialised by a plain `init`; use
`init --postgres` (see [Postgres mode](#set-up-as-the-owner)).

### Local setup

Choose "Local files" at the mode question, or pass `--local` to skip it. `--local` never prompts —
anything you don't pass falls back to a default (workspace directory `./.orbitmap`, workspace name and first area both the current
directory name):

```bash
npx orbitmap init --local --workspace ~/orbits/personal \
  --workspace-name "My Orbit" --area "My App" --no-skills
```

Everything is stored as Markdown with YAML frontmatter under the workspace directory; see
[files-format.md](files-format.md) for the layout. If the workspace *is* `./.orbitmap`, nothing is
gitignored: the data is meant to be committed. If the directory sits outside the project, `init`
writes a pointer at `<project>/.orbitmap/link.json` (`{"workspace": "…", "area": "…"}`) and adds
`.orbitmap/link.json` and `.orbitmap/docs/` to `.gitignore`. The pointer is found by walking up from
the current directory, like `.git`, so commands work from any subdirectory. Either way `init` also
writes `<project>/.orbitmap/config.json` with `mode: "local"` and an `areas` map naming this
directory's area — committable, so the choice travels with the repository. Running
`init --local` again in an existing files workspace keeps its areas and the folder's other
directory mappings.

**Change the files through commands.** A hand edit (yours or an agent's) skips validation and the
status rules; [files-format.md](files-format.md#editing-by-hand) says which edits are harmless. Several people can share a files workspace through git, but the CLI does
not merge or sync between machines; for a team, use [Postgres mode](#postgres-mode-team).

**A workspace written by an older CLI** is moved to the current layout by itself on the first
command, with every record and log kept. A CLI that meets a workspace written by a newer one
refuses it with `LOCAL_SCHEMA_TOO_NEW` and asks to be updated (`npm i -g orbitmap@latest`). Everyone
sharing a files workspace should run the same CLI version.

**Not available in files mode.** These fail with `NOT_SUPPORTED_IN_LOCAL_MODE` and exit 1 (the
installed skills do not use them):

- orbits (`orbit *`, `intent orbit`) — group work with an intent instead;
- document areas and sharing: `doc-import --scope`, `doc-share`, `doc-unshare`,
  `doc-visibility` — a files workspace keeps documents in one flat set; `docs`, `doc`,
  `doc-import`, `doc-update`, `doc-patch`, `doc-meta` and `doc-status` work;
- document history: `doc-update`, `doc-patch`, `doc-meta` and `doc-status` rewrite the file and do
  not keep `--changelog`; the file and git are the audit trail;
- presigned document uploads;
- people: there is exactly one implicit user (`me`) and one implicit agent (`local-agent`);
  `members` returns them and `assign` accepts only them;
- moving data out of a files workspace to the cloud, or into one from another mode. Moving to
  Postgres is part of `init`: see [Moving local files to Postgres](#moving-local-files-to-postgres).

Files mode keeps the same discipline as the cloud: work logs on tasks, intents, missions and issues
(`orbitmap log`, `--log` on status changes; an intent, mission or issue keeps its log in
`<DISPLAY-NUMBER>.log.md` beside its record), the same refusals (log required on a status change, open items on
close with `--close-with-open-items`, outcomes required and verified, the work-log content guard),
the same guidance block after a status change, and `doc-patch` with `--base-version`. See
[ADR 0003](adr/0003-rules-layer.md).

**Where files mode works.** Files mode is for a single user (solo): one person, one workspace, no
sync between machines. Keep the workspace on a local disk. Folders synced by iCloud Drive, Dropbox,
OneDrive or Google Drive, and network shares (SMB/UNC paths), are discouraged: files mode keeps a
`.lock` file and rewrites files in place, and a sync service or network share can create
conflicting copies or hold files open. `init` prints a warning when it sees such a location; it is
not an error. A lock left behind by a crash or `kill -9` heals itself: the next command removes it
when its process is gone (same machine) or when it is older than 60 seconds, so you never need
to delete `.lock` by hand. `init` also gitignores `.lock` and `*.tmp` in the workspace and writes a
`.gitattributes` that keeps line endings as LF.

All modes accept the same commands; unless stated otherwise, everything below works in each of
them. For a team on its own database, see [Postgres mode (team)](#postgres-mode-team), which also
lists how Postgres differs.

### Cloud setup

In a folder that holds a files workspace, `init` first says that no script can move that work to the
cloud today. The files stay as they are; after connecting you can ask your agent to save the work in
the cloud, or write to hello@orbitmap.ai.

Setup is **workspace-first**: you name the workspace once, and `init` works out which
directory holds which of its areas.

1. **API Key** — your agent's API key from the OrbitMap dashboard (starts with `orbitmap_`).
   It is validated with `GET /areas`, which also lists everything the key can see. A key
   already saved on this machine may be reused instead — see
   [A second project](#a-second-project-key-reuse-and-a-new-workspace).
2. **Workspace** — asked only when the key can see more than one, or when `Create a new
   workspace` is offered (`--workspace-id <slug>` or `--new-workspace [name]` answers it in a script).
3. **What this directory is** — a parent directory whose subdirectories are the areas, one
   area's own directory, or neither.
4. **Directories for the areas** — guessed from the directory name, the `origin` git remote
   (matched against the area's repository URL) or the slugified name; anything left over is
   asked about, and can be skipped.

Add `--advanced` to also be prompted for a custom API URL. For non-interactive/CI setup:

```bash
npx orbitmap init --key orbitmap_xxx                              # map what can be proven
npx orbitmap init --key orbitmap_xxx --area my-area-slug          # "this directory is that area"
npx orbitmap init --key orbitmap_xxx --workspace-id my-workspace  # several workspaces visible
npx orbitmap init --key orbitmap_xxx --new-workspace "Billing"    # create a workspace for this folder
```

What gets written:

| File | Contents |
| --- | --- |
| `<root>/.orbitmap/config.json` | `mode`, `agent`, `workspace_id` (with `workspace` as a label) and the `areas` directory map — committable, no secret |
| `<area-dir>/.orbitmap/config.json` | the marker `{"area": "<slug>"}` for each mapped subdirectory |
| `<root>/.orbitmap/link.json` | `areas`: slug → absolute path, for areas **outside** the tree (machine-local, gitignored) |
| `<out-of-tree-area>/.orbitmap/link.json` | `workspace`: the path back to the workspace directory, so that area shares its documents instead of caching a second copy (machine-local) |
| `<root>/.gitignore` | `.orbitmap/docs/`, `.orbitmap/link.json` |
| `~/.orbitmap/credentials.json` | the API key, under a named agent profile |

Re-running `init` **merges**: entries the run does not touch survive. So the incremental
case works — clone another area's repository later, run `init` inside it, and it is added to
the workspace map that already exists above it instead of starting a rival one.

The config records the workspace and a directory map rather than a single `area`, because one
root can hold several areas — see [ADR 0002](../docs/adr/0002-project-scoped-config.md). Use
`--global` to write that config to `~/.orbitmap/config.json` instead.

**One workspace per directory.** A workspace directory owns one `.orbitmap` — one config and
one copy of the documents. If another workspace's root already sits above or below the
directory you run `init` in, it says so, names that workspace and its directory, and asks
before going on; a scripted run stops instead and writes nothing. Pass `--allow-nested` when
the nesting really is what you want (a workspace checked out inside an umbrella directory that
happens to be one). Extending the workspace you are already in is not nesting and is never
questioned — that is the incremental case above.

### A second project: key reuse and a new workspace

Both need a server that answers `GET /me`. A server that answers it with 404 gets the behaviour
described above.

- **Key reuse.** In an interactive run without `--key`, `init` checks the keys saved in
  `~/.orbitmap/credentials.json` with `GET /me` before it asks for one. Every saved key that
  answers on this server is offered, labelled so keys from different accounts can be told apart
  (an account has no name, so an all-workspaces agent shows its first workspace):

  ```
    Saved keys for this server:

    [1] AI Agent (all workspaces · acme-web)
    [2] AI Agent (all workspaces · acme-lab)
    [3] Docs-Agent (workspaces: acme-web, test3, portfolio-main +2)
    [k] Enter or paste a new key

    Choice [1-3, k, Enter = k]
  ```

  All-workspaces keys come first ("All workspaces, including new ones" in the agent's settings
  in the app; the agent the onboarding wizard creates for the account owner starts in that
  mode), then keys limited to selected workspaces (first three names, `+N` for the rest). A key
  that fails `GET /me` is left out. Enter is `k`: a saved key is never the default, because it
  can belong to another account. Picking a selected-workspaces key works too — the workspace
  question then lists only its workspaces and never offers `Create a new workspace`. With exactly one
  saved key, `init` asks once — `Agent API Key (Enter = use the saved key of <agent> (<label>))`
  — Enter reuses it, a pasted key is used instead. A piped `init --cloud` has nobody to ask: it
  reuses a single all-workspaces key and prints
  `Using the saved key of <agent> (all workspaces · <workspace>). Run with --key to use another.`
  `--key`/`--token` never reuse. With no usable key, `init` asks for the key as before.
- **A new workspace.** When that agent may also create workspaces, the workspace question
  offers `Create a new workspace` beside one `Use existing: <name>  (areas: …)` line per
  workspace the key reaches:

  ```
    Which workspace is this project part of?
    [1] Create a new workspace   (default)
    [2] Use existing: acme-web  (areas: app, web)
    [3] Use existing: test3   (areas: api)
    Choice [1-3, Enter = 1]

    Name for the new workspace:
  ```

  It is listed first, and is the Enter default, when the folder is outside every connected
  workspace; otherwise the existing workspaces come first (the first one is the default) and
  it is listed last. Picking it asks for a name, which has no default: an empty answer is
  asked again, and after three empty answers `init` stops with nothing written. The workspace
  is created (`POST /workspaces`) only after you confirm the write
  manifest, where it appears as `Workspace to create: "<name>"`. If the server refuses, nothing
  is written. In a script, `--new-workspace [name]` (default name: the folder's) is the only way
  to create one. It cannot be combined with `--workspace-id`, and it fails up front when the
  agent cannot create workspaces.

### Agent skills — part of `init`, not a second command

Whichever mode you pick, the last step of `init` installs the **agent skills**: the thin hook in
your agent's config file (`CLAUDE.md`, `AGENTS.md`, …) plus the on-demand instructions that
actually describe the workflow. The CLI without them is a set of commands nobody told your agent
about, so `init` installs them by default — including in a directory that has no agent config
yet, where it creates one.

Which agents it installs for:

- **By default, both Claude Code and Codex, plus Cursor when it is installed** — `init` never
  asks which coding agent you use, and it does not inspect the directory to guess. Cursor joins
  when it is found on this machine (`cursor` or `cursor-agent` on PATH, the Cursor app, or
  Cursor's app-data folder; `~/.cursor` does not count, since OrbitMap creates it). The skills are a few small files per agent, and the
  question was the step most likely to lose a new user. Neither agent has to be installed yet:
  if neither is found on the machine, `init` ends with a notice saying where to get one, and the
  skills are already waiting for it.
- **`--agent <type>`** — `claude`, `gemini`, `codex`, `cursor`, `windsurf` or `generic` installs
  for exactly that one agent — for example Cursor on a machine where it was not detected, or to
  commit Cursor's skills to a repository. Gemini, Windsurf and the generic fallback are only
  reached this way: they have no skill ecosystem, so installing them means inlining ~86 KB of instructions
  into one file, which is not what a first run should hand a new signup.
- **`--no-skills`** — skips the step entirely.
- **`--skip-update-check`** — skips the stale-CLI check described under
  [Staying current](#staying-current); needed only for a non-interactive run from an older CLI.

```bash
npx orbitmap init --key orbitmap_xxx --area my-area                  # Claude Code and Codex (+ Cursor when installed)
npx orbitmap init --key orbitmap_xxx --area my-area --agent claude   # one agent only
npx orbitmap init --local --no-skills                                # opt out entirely
```

`init` asks one question about it — where the skills should go, once for every agent:

```text
Where should the OrbitMap skills be installed?
  [1] Global (~/.claude and ~/.codex) — every session and subagent sees them, in any directory;
                                        writes into your home directory  (recommended)
  [2] Project (this dir)              — only sessions started in this directory can load them
```

- **Global** (recommended, and what Enter picks) — the six skills as files under `~/.claude/skills/`
  and `~/.codex/skills/` (or `$CODEX_HOME/skills/` when `CODEX_HOME` is set to an absolute path),
  with only the thin hook in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`; Gemini has no skills
  to load, so it gets everything inlined into `~/.gemini/GEMINI.md`. Every session and subagent can
  load them regardless of which directory it started in — a project-level `.claude/skills/`
  cannot be seen from a sibling or child repo, while `CLAUDE.md` *is* inherited downwards. This
  writes into your home directory; the one project file it touches is `.claude/settings.json`,
  where it allows `Bash(orbitmap *)` so Claude Code does not ask before every `orbitmap` command
  (`uninstall` removes the entry).
- **Project** — this directory only: `./.claude/skills/` and `./CLAUDE.md` for Claude Code,
  `./.agents/skills/`, `./AGENTS.md` and `./.codex/hooks.json` for Codex. See
  [Agent Instructions](agent-instructions.md) for the per-agent paths.

Pass `--scope user` or `--scope project` to answer up front; a scripted run takes global without
asking and names the scope in its output.

```bash
npx orbitmap init --agent claude --scope project      # this directory only
```

**An older project-scope install.** Skills in `./.claude/skills/` (or `./.agents/skills/` for
Codex) silently win over the user-scope copy in that directory. A user-scope install detects them
and names the paths; it offers to clean up when run interactively, and otherwise tells you to run
`npx orbitmap setup-agent --scope user --clean-project`. Cleanup removes only the six OrbitMap skill
directories and OrbitMap's own marker block and hook entry — never your own skills, never unrelated
`CLAUDE.md` content. A Codex install that once inlined all skill bodies into `~/.codex/AGENTS.md`
is replaced in place, between its markers, by the thin block plus real skill files.

**Cursor** (2.4+) loads skills too. Install it explicitly for Cursor Cloud Agents on a machine
without Cursor, or to commit the skills to a repository:

```bash
npx orbitmap setup-agent --agent cursor                   # ~/.cursor/skills/ + ~/.cursor/rules/orbitmap.mdc
npx orbitmap setup-agent --agent cursor --scope project   # ./.cursor/skills/ + ./.cursor/rules/orbitmap.mdc
```

Cloud Agents see only `~/.cursor/skills/` after you turn on Settings → Agents → Sync Skills, or
skills committed to the repository (`.cursor/`). The project-scope install removes an OrbitMap
block found in `.cursorrules`. Cursor also reads `~/.claude/skills/` and `~/.codex/skills/`, so on
a machine with all three installs it may list each OrbitMap skill more than once.

**`CODEX_HOME`.** When it is set to an absolute path, Codex reads `$CODEX_HOME/skills` and
`$CODEX_HOME/AGENTS.md`, and so does the installer: a user-scope Codex install, its `hooks.json`
and the refresh checks all follow it. A relative value is ignored.

**Two layers.** Every install has a thin always-on block (about 20 lines, between
`<!-- ORBITMAP_START v<version> -->` and `<!-- ORBITMAP_END -->`) in the agent's config file, so the
agent knows the project uses OrbitMap and the workflow skeleton, and the on-demand skills
(`orbitmap`, `orbitmap-execute`, `orbitmap-plan`, `orbitmap-brainstorm`, `orbitmap-design`,
`orbitmap-docs`) that cost no context until loaded. Gemini, Windsurf and generic have no skill
ecosystem, so the same content is inlined into their config file. The skills reference CLI commands
only, so they work the same in every mode.

One step stays manual, for Codex only. Codex never runs a freshly written hook until you trust it,
so when Codex is on the machine the install prints:

```text
Codex: approve the OrbitMap hook once — run /hooks inside Codex and trust `orbitmap emit-instructions`.
```

Run `/hooks` once inside Codex and approve it. Claude Code needs nothing. When Claude Code is found
and Codex is not, the install prints `Codex not found (looked for codex on PATH, ~/.codex,
Codex.app and ChatGPT.app). If you use Codex, its skills are installed anyway — run /hooks inside
Codex and trust orbitmap emit-instructions.` instead; `orbitmap context` also reports (once per
day) a missing skills directory, instructions block or hook entry for the agent that called it,
and a Codex hook that was never approved. When at least one of
Claude Code, Codex or Cursor is found, cloud `init` also closes with a **Next** block naming only
the ways this machine can open the folder (a terminal line, a desktop-app line and/or a `Cursor:`
line).

A skill is not always a single file. `orbitmap-execute` installs `SKILL.md` **plus**
`references/worker-contract.md` — the rules a dispatched worker subagent follows when the
skill runs a whole intent (see [Executing work: two flows](#executing-work-two-flows)).
`init` and `setup-agent` install every file a skill carries and refresh them all together.

`orbitmap setup-agent` is not a required second step: use it to
**repair** an install or add one of the other four agents. After upgrading the CLI you do not need
it — the skills refresh themselves (see [Staying current](#staying-current)). Like `init` it
installs Claude Code and Codex by default, plus Cursor when it is installed; `--agent <type>`
adds one of the other agents.

#### Staying current

- **Skills refresh themselves.** `orbitmap context` — the first command of an agent session —
  refreshes the skills, instructions block and hook entry that OrbitMap wrote earlier (Claude Code,
  Codex and Cursor, user and project scope) whenever their `<!-- ORBITMAP_START v<ver> -->` marker is
  older than the CLI you run. No `setup-agent` run is needed after an upgrade. It prints one stderr line:

  ```text
  [orbitmap] Updated the OrbitMap skills to v<new> (were v<old>): ~/.claude, ~/.codex
  ```

- **A daily notice.** At most once per calendar day, a command ends with one stderr line:

  ```text
  [orbitmap] A newer CLI is available: <latest> (you run <current>). Update: <command>
  ```

  `<command>` is `npm i -g orbitmap@latest` for a global install and `npx orbitmap@latest` for
  npx. The registry is asked at most once per 24 hours, for at most 1.5 seconds, and the check is
  silent when you are offline. Set `ORBITMAP_NO_UPDATE_NOTIFIER=1` to turn it off; it is also
  skipped when `CI` is set. The installed skills tell the agent to relay `[orbitmap]` notices to you
  once per session.
- **`init` and `setup-agent` refuse a stale CLI.** They check the registry live and, when a newer
  version exists, print:

  ```text
  This is orbitmap <cur>; the latest is <latest>.
  Update first: <command>
  Continue with <cur> anyway? [y/N]
  ```

  Enter stops with nothing written. A non-interactive run (`--key`, no terminal) exits with code 1
  and suggests `--skip-update-check`, which skips the check. `uninstall` never checks.
- **A server minimum.** The CLI sends `X-Orbitmap-Cli-Version` on every Agent API request. When
  the server sets a minimum version and your CLI is older, it answers `426 CLI_UPGRADE_REQUIRED`;
  the CLI prints `Error [CLI_UPGRADE_REQUIRED] (426): <message>` followed by `Update: <command>`
  for the way it was installed, and `init` prints the same `Update:` line when its key validation
  hits the 426. The gate is off until the server sets a minimum.

### Switching OrbitMap off for one folder

A machine-wide install applies in every folder. To keep a coding agent from using OrbitMap in
one of them (a scratch or client repository):

```bash
npx orbitmap off   # in that folder
npx orbitmap on    # undo, from the folder or any sub-folder
```

`off` writes a short `## OrbitMap is off in this folder` block (between
`<!-- ORBITMAP_OFF_START -->` / `<!-- ORBITMAP_OFF_END -->`) into the folder's `CLAUDE.md` and
`AGENTS.md`, telling the agent to ignore its global OrbitMap instructions there. It also writes
`"disabled": true` into the folder's `.orbitmap/config.json`, which sub-folders inherit. Every
command there except `on`, `off`, `init`, `uninstall`, `setup-agent` and `help` then exits 1
with:

```
Error: OrbitMap is off in this folder. Run `orbitmap on` to turn it back on.
```

`on` removes both, and deletes a file only when OrbitMap's addition was all of it. `init` in an
off folder first asks `OrbitMap is off here. Turn it back on? [y/N]`; a scripted `init` refuses.
`off` is refused in the home directory that holds the machine-wide config. Use
`orbitmap uninstall --all` there instead.

### Removing OrbitMap

```bash
npx orbitmap uninstall            # asks: this repository only, or also the machine-wide install
npx orbitmap uninstall --project  # this repository's .orbitmap/ config and .gitignore lines
npx orbitmap uninstall --all      # also ~/.orbitmap/, the skills, the instruction blocks and hooks
```

It lists what it will remove and asks first (`--yes` skips the confirmation). It makes no network
call and never touches your data: a cloud workspace stays on the server, a Postgres workspace stays
in its database, and a directory that holds a files workspace (`workspace.yml`) is kept and listed
as kept. Its closing notice says what you need to set up again: your API key (which the web app can
show again) and/or your saved database connection.

### Verify Setup

```bash
npx orbitmap context
```

This shows your agent identity and current area, followed by the workspace's matching
material: the missions worth knowing about, intents with their TL;DR summaries (closed
ones included and marked), standalone mission workitems, the areas you can work in, and
document metadata with when-to-use hints. If everything is configured correctly, you'll
see your agent name and area details at the top.

`orbitmap doctor` checks the setup itself: the mode, and in Postgres mode the database, schema and
person. In a folder with no workspace, it and every other command say so and exit 1:

```text
There is no OrbitMap workspace in this folder. Run `orbitmap init` to set one up: local files or your own Postgres (both open source, no account), or the OrbitMap cloud (account).
```

## Postgres mode (team)

### Which mode do I want?

| | **Files** | **Postgres** | **Cloud** |
|---|---|---|---|
| For | one person | a team on its own database | a team on the hosted product |
| Licence | open source | open source | hosted service |
| Storage | Markdown files on your disk | a PostgreSQL database you run | an OrbitMap cloud workspace |
| Account / server | none | none — the CLI talks to the database directly | account, Agent API |
| People | one (`me`) | everyone with their own database login | accounts and agents |
| Web app | no | no | yes |

Choose **Postgres** when several people (each with their own agent) should share one workspace and
you want to keep the data in a database you control. Choose **files** when you work alone, and the
**cloud** when you want the hosted product and its UI. Starting on files does not tie you to them:
[`init` moves a files workspace to Postgres](#moving-local-files-to-postgres). No other move between
modes is supported.

**Requirements:** PostgreSQL 13 or newer (managed or self-run; Neon, RDS and Supabase work), a
database login for every person, and — for every member — a CLI release that includes Postgres mode
(see [Upgrading](#upgrading-the-schema)).

### Set up as the owner

The first person creates the workspace in an empty database. The login needs `CREATE` on the
database; creating the workspace's member role needs `CREATEROLE` (see
[Managed Postgres](#managed-postgres-neon-rds-supabase) if you do not have it).

```bash
export ORBITMAP_DATABASE_URL='postgres://ann:…@db.example.com:5432/team'
orbitmap init --postgres --name "Ann" --email ann@example.com --workspace-name "Acme" --area web
```

A bare `orbitmap init` at a terminal offers the same path as the option "Your own Postgres",
and asks for what it needs: the connection URL (hidden), the workspace name and slug, your name and
e-mail, and the first area. Without a terminal, `--name` and `--email` are required for a new
workspace; the workspace name defaults to the directory name, `--workspace-slug` to the slugified
name. `--postgres` cannot be combined with `--local`, `--cloud` or `--key`.

Give the URL through `ORBITMAP_DATABASE_URL` rather than `--postgres <url>` (or `--database-url
<url>`, its alias): an argument shows in the process list and the shell history, and `init` warns
when you pass one. TLS with certificate verification is the default; `sslmode=` or `sslrootcert=` in
the URL override it (a local Docker Postgres without TLS needs `?sslmode=disable`; a provider that
signs with its own CA, such as RDS or Supabase, needs its CA certificate through `sslrootcert`). A
server that does not answer is given up on after 15 seconds.

`init` connects first and writes files only after the database side succeeded. A database with no
workspace is migrated (schema `orbitmap`, see below), you are registered as its first person, the
workspace and the first area are created, and then:

| Where | What |
|---|---|
| `<project>/.orbitmap/config.json` (committable) | `mode: "postgres"`, `database` (`host[:port]/dbname`, no secret) and the area map |
| `~/.orbitmap/credentials.json` (mode `0600`, never committed) | the connection URL, under `databases["<host[:port]/dbname>"]` |
| `.gitignore` | the same machine-local entries as the other modes |
| the agent skills | installed as in every mode (`--no-skills`, `--agent`, `--scope` work as usual) |

**No secret ever goes into the project.** The URL is read from `ORBITMAP_DATABASE_URL` first, else
from the `credentials.json` entry that the project's `database` key names. A `database` key that
carries a password is refused. `context`, `doctor` and every error show host, database name and
your name only — never the URL or the password. If `ORBITMAP_DATABASE_URL`, or the stored entry,
points at a different database than the project's key, nothing is connected
(`DATABASE_KEY_MISMATCH`): a URL exported for one team must not write another team's work. When the two
addresses are the same database (a pooler, a tunnel), set `ORBITMAP_ALLOW_DATABASE_MISMATCH=1`; the
CLI then uses the environment variable and warns.

Running `init --postgres` again in a Postgres folder refreshes credentials and skills for the same
database; it never switches a folder to another one (`INIT_REFUSED_POSTGRES`), and a plain
`orbitmap init` in a Postgres folder is refused for the same reason. At a terminal it takes the
Postgres path instead when the folder also holds local files.

### Moving local files to Postgres

Run `orbitmap init --postgres` in the project that holds the files workspace: in the folder with
`.orbitmap/`, not in a subfolder, which would leave the rest of the project on the files. After
connecting it shows what it found and asks:

```
  This folder holds the files workspace "Acme": 12 tasks, 3 intents, 1 mission, 2 issues, 4 documents.
  Move this work to Postgres? Everyone in that workspace will see it; your files stay as they are. [y/n]
```

- **Yes** moves all tasks, intents, missions, issues, ideas, vibes, documents and work logs, with
  their numbers, links and dates. A new workspace gets the name of the files workspace by default,
  and the project keeps its area mappings. An area that exists in the database under the same slug is
  shared.
- **No** sets up Postgres without that work. `init --postgres` asks again on later runs, until the work
  has been moved. The setup then maps only this directory; map other directories again with
  `orbitmap map-area`.
- **Without a terminal** nothing is moved unless you pass `--import-files`, which is the yes in a
  script. It fails in a folder without a files workspace, and for a login that may not move it.

**Everything or nothing.** The files are checked first: an unknown status, a missing title, a link to
a record that does not exist or an unreadable date stops the move with a list of all such places, and
nothing is written. Correct them in the files and run `init` again. If a record number or a document
slug is taken in the database, the move stops and lists them (`FILES_IMPORT_CONFLICT`). If somebody
adds to the files while the question is open, nothing is moved either (`FILES_IMPORT_CHANGED`).
Stop other commands and agents in the project during the move: `init` names files that changed while
it ran, and those changes have to be entered again.

**Only the workspace owner can move work**, that is the login that owns the `orbitmap` schema, because
keeping the original dates means switching off the triggers that stamp them, for that one
transaction. A teammate's `init` names that login and goes on without the move. A database on schema 1
needs `orbitmap db migrate` first.

What changes on the way:

- The person who runs the move becomes the author of everything moved: files know only one person.
  `orbitmap history` shows who moved the work and when.
- Tasks in `backlog` and `todo` arrive unassigned, so that anyone can take them. Other assigned
  records go to the person who runs the move.
- A workspace has one active mission. When there is a second one, it arrives as `new`, with a note in
  its work log.
- Text written by hand above the `## Description` heading of a task or an issue moves to the top of its
  description.

What to know afterwards:

- The files stay where they are, unchanged, and are no longer read. Work continued in them later is
  not picked up, and nothing syncs the two.
- Another project linked to the same files workspace stays on the files until you run
  `orbitmap init --postgres` there too.
- Fields without a place in the database stay in the files: those somebody added by hand,
  `source_issue` (the issue a task was created from), and the description and settings in
  `workspace.yml`.
- `docs pull` in a Postgres folder writes into `.orbitmap/docs/`, where the files workspace keeps its
  documents. Commit or copy the old files first if you want to keep them.

### Managed Postgres (Neon, RDS, Supabase)

- **`CREATEROLE` missing.** Providers often give the admin login no `CREATEROLE`. `init` and
  `db migrate` then change nothing and print the exact SQL for a database administrator (superuser
  or `CREATEROLE`) to create the workspace's member role (`POSTGRES_ROLE_BOOTSTRAP_REQUIRED`). After
  the administrator ran it, repeat the command with the role name it printed:

  ```bash
  orbitmap init --postgres --member-role orbitmap_m_0123456789abcdef …
  ```

  The name must be `orbitmap_m_`
  followed by 16 lower-case hex characters. `team add` and `team remove` print their SQL the same
  way when they lack the rights (`POSTGRES_ADMIN_REQUIRED`).
- **Neon** is reported to accept only clear passwords in `CREATE ROLE`, and the CLI never sends one. If
  your server refuses the hashed password, `team add` changes nothing and says so: create the login in
  the provider's console or SQL editor, then run the same `team add` again.
- **Supabase.** With certificate verification on (the default), download the CA certificate from the
  project's database settings and add `sslrootcert=/path/to/prod-ca.crt` to the URL. The workspace lives in its own schema, `orbitmap`, never in `public`, and its
  tables are granted to the workspace's member role only — the Supabase API roles (`anon`,
  `authenticated`) get nothing, so nothing of OrbitMap is exposed through the REST API. A database
  that already holds other tables can host a workspace. A pooler URL (PgBouncer, Supavisor) works:
  the CLI uses transaction-level locks and settings only, so nothing it does stays on a pooled session.
- **`CONNECT` notice.** A database lets every login on the server connect by default (`CONNECT`
  granted to `PUBLIC`). The workspace's data stays closed to non-members regardless, so
  restricting it is optional hardening — and OrbitMap never does it itself, because on a shared
  database it can lock other applications out. `orbitmap doctor` and `db migrate` print a notice
  with the SQL (`REVOKE CONNECT … FROM PUBLIC; GRANT CONNECT … TO <member role>;`) for the database
  owner; remember to grant `CONNECT` to every other login that must keep access.

### Adding and removing people

Every person is a database login plus a row in the workspace. The commands run on the database
directly, as the login you connected with:

```bash
orbitmap team add bob --name "Bob" --email bob@example.com            # a generated password, shown once
orbitmap team add bob --name "Bob" --email bob@example.com --password-prompt
orbitmap team list                                                     # number, name, e-mail, login, active; you are marked
orbitmap team remove bob                                               # a login or the number from `team list`
orbitmap team remove bob --disable-login                               # also turn the login off on the whole server
```

- **Password.** For a login that does not exist yet, `--password-prompt` reads it (typed twice at a
  terminal, or one line on piped stdin). Without the flag, a terminal gets a generated password
  printed **once**; with `--json` or no terminal there is no safe way to show one, so the command
  refuses (`POSTGRES_PASSWORD_REQUIRED`) instead. The password is stored as a SCRAM-SHA-256
  verifier — the CLI never sends a clear password — so it must be printable ASCII; anything else is
  refused. An existing login (one an administrator created) needs no password: `team add` grants it
  the member role and registers it.
- **Login names**: start with a letter or underscore, then letters, digits, `_ . $ -`, at most 63
  characters; `pg_` and `orbitmap_m_` prefixes are reserved.
- **Remove.** `team remove` revokes the member role, deactivates the person (their past entries stay
  attributed to them) and tries to end their open sessions in this database. The login itself keeps
  working for other databases on the server; `--disable-login` sets it to `NOLOGIN`, which closes
  **every** database on the server to it. When access would remain (from PostgreSQL 16 a grant made by
  another administrator, or a membership through a group role or in the role that owns the workspace), nothing is changed and the SQL that
  ends it is printed. Ending the sessions is best effort: when
  your login may not terminate them, the command prints the SQL instead (revoking the member role
  already cuts their access to the tables). You cannot remove
  yourself or the login that owns the workspace. On managed PostgreSQL 16+ the person whose login
  created the owner's login cannot be removed either: the server keeps them an administrator of that
  login and nobody there can revoke it, so they could let themselves back in. Avoid it by creating the
  owner's login with an administrative login that is nobody's personal one. A removed person cannot be added back with
  `team add`; the refusal prints the SQL for the owner.
- **Who may run them.** Registering a person (`orbitmap.users`) is for the workspace owner; creating
  or disabling a database login needs `CREATEROLE` (or a superuser). Anyone else gets nothing
  changed and the SQL to hand to a database administrator (`POSTGRES_ADMIN_REQUIRED`).

### Joining as a teammate

The owner sends you your login and password (or the URL). Then, in your clone of the project:

```bash
export ORBITMAP_DATABASE_URL='postgres://bob:…@db.example.com:5432/team'
orbitmap init --postgres --area web
```

Joining migrates nothing. Your login must be a registered, active person — otherwise `init` stops
with `POSTGRES_NOT_REGISTERED` and tells you to ask a teammate to run `team add` (a deactivated
person is told so). `--area` names this directory's area (created when the workspace has no such
area yet); the URL goes to your own `credentials.json`, and the project config is written exactly as
for the owner, so a committed one is simply refreshed.

### Upgrading the schema

The CLI owns the schema; it ships its migrations and records the level in the workspace. A CLI
**never migrates on connect** — one member updating their CLI must not change the whole team's
database.

```bash
orbitmap db status     # state: current / older / newer / empty, versions, whether this login can migrate
orbitmap db migrate    # bring the database up to this CLI
```

- **Only the owner migrates** — the login that owns the `orbitmap` schema, exactly that role. A
  superuser who is not the owner connects as the owner login for `db migrate`. A pre-existing `orbitmap` schema owned by somebody else is refused.
- **A different level does not have to stop anyone.** Migrations that only add things are marked as
  compatible: the CLI keeps working on a database one such step older or newer, and `doctor` and
  `db status` say who should catch up. Only a step that is not compatible refuses:
  `POSTGRES_SCHEMA_OUTDATED` (the owner runs `orbitmap db migrate`) or `POSTGRES_SCHEMA_TOO_NEW`
  (update the CLI: `npm i -g orbitmap@latest`).
- **Every member must run a CLI with Postgres mode.** A CLI that does not know `mode: "postgres"`
  refuses the project (`UNSUPPORTED_MODE`), and a very old one may treat it as a cloud project.
  Tell your team to update before they run anything in the project.
- `db migrate` on a database with no workspace is refused — create it with `init --postgres`.

### Backup and restore

`pg_dump` copies the whole workspace, but **not the roles**: logins and the member role belong to the
server.

On the **same server** a restored or copied database starts out sharing the member role with the
original, so adding or removing a person in one would change their access to the other. OrbitMap
therefore refuses `team add` and `team remove` in both (`POSTGRES_MEMBER_ROLE_SHARED`) until the
workspace owner separates them once:

```bash
orbitmap db own-role    # once, in the copy
```

The database you run it in gets a new member role and the people who had access keep it; somebody the
copy lists who had none (removed from the original after the backup) is named, not let in. Run
`team remove` for them in the copy, because the next `db migrate` gives access to every active person. The other
database keeps the old role with all its members, which is why the copy is the right place: run it in
the original, and people who joined there after the backup can still read the copy (`doctor` in the
copy lists such logins, with the SQL). `doctor` and `db status` also say when a role is shared, and
`db migrate` leaves access as it is while a role is shared. A login that cannot create roles gets the SQL for an
administrator and the `--member-role` to continue with.

On **another server**:

1. Create the logins of your people there (`CREATE ROLE bob LOGIN PASSWORD '…';`) with the names they
   had. Restore the dump with `--no-owner` as the login that shall own the workspace; use the login
   that owned it before, because the owner must be a registered person. The `role "orbitmap_m_…" does
   not exist` errors are expected.
2. As that owner, run `orbitmap db migrate`. It creates the member role again, restores its rights and
   gives access back to every active person whose login exists. It is safe to run at any time.
3. `orbitmap doctor` lists who still has no login.

A login with the name of a registered person gets that person's access, so check that the names on
the new server belong to the same people (`orbitmap team list`).

### Who changed what: `history`

```bash
orbitmap history TS-abc123      # one record: task, issue, intent, idea, vibe, mission or document slug
orbitmap history --limit 100    # the whole workspace, newest first, people changes included
```

Every entry names the person, the agent tool when one was set (`ORBITMAP_AGENT`), and the old and new
values. Work logs show the same: `[note] 2026-12-10 14:02 · Bob (codex)`. Files mode and the cloud
refuse the command: files have git, the cloud shows activity in the app.

### Checking the setup: `doctor` and `db status`

```bash
orbitmap doctor        # mode, agent label, database host/name, schema version, who you are, notices
orbitmap db status     # schema state and whether this login can migrate
```

`doctor` connects and reports `Database: host/name (schema N, connection from env|credentials)`,
`Person: <name> <email> (#n)`, and the operator notices (for example the `CONNECT` hardening SQL), or
"No problems found". It never prints the URL or the password. `orbitmap context` shows the same host,
database and person in its output.

### What differs from the cloud and from files

Postgres speaks the same commands with the same output; the rules (status gates, work-log guard,
outcomes, close checks) are the same code as in files mode and are proven equal to the app's by the
same golden cases. The differences:

- **People, not agents.** Everyone is a person (their database login); there are no agent accounts.
  `assign` takes a person (number, `user:<n>`, e-mail, name or login — an ambiguous name is refused
  with the candidates); assigning to an agent is refused. The `agent` setting
  (`ORBITMAP_AGENT` / config) is only a label recorded with each change, e.g. `claude-code`.
- **New tasks are unassigned**, as in a cloud team account; `start` claims them.
- **Claim rules, as in the cloud.** A task held by somebody else answers `TASK_NOT_OWNED` (with the
  current owner) on `start <TS-…>`, status changes, content edits, `split` and `assign`. `start`
  asks you before taking it over and `--yes` does not answer for you; `assign … --confirm-reassign`
  is the answer for taking a task over **to yourself**. When only a colleague's work is left, the
  auto-pick answers `REASSIGN_CONFIRMATION_REQUIRED` instead of an empty queue. A takeover leaves a
  `note` in the task's work log. Work logs, reads and dependencies are not gated.
- **Documents.** Areas work: `doc-import --scope`, `doc-share`, `doc-unshare` (the same codes as the
  cloud, e.g. `LAST_AREA_DETACH`). Every content change keeps a version, with the changelog you pass
  (defaults as in the cloud: `Initial import`, `Updated by <person>`, `Patched by <person>`); there is
  no command that lists versions yet. Still refused: per-agent visibility (`--agents`,
  `doc-visibility`).
- **Still refused with `NOT_SUPPORTED_IN_LOCAL_MODE`** (the code is shared by every non-cloud mode;
  the message names the real one): orbits (`orbit *`, `intent orbit`; use an intent), presigned
  uploads, per-agent document visibility and assigning to an agent.
- **Postgres-only commands.** `db migrate`, `db status`, `db own-role`, `team add|list|remove` and
  `history` exist only here; `doctor` checks the database connection, schema and person.
- **Time and order** come from the database clock, so entries of people with different laptop
  clocks are comparable. Timestamps have millisecond precision.
- **No demo mission** is seeded in a new workspace.
- **Lists of links** (`depends_on`, `related`, areas) read back sorted rather than in insertion
  order.
- Every write is one transaction under a workspace lock; a lock held too long returns
  `LOCK_TIMEOUT`.

### Security: what the database login protects — and what it does not

The login is the identity (ADR [0005](adr/0005-postgres-mode.md)). Triggers in the database stamp
every author and every timestamp from the connected login and the database clock, so:

- **Protected against members: attribution and time.** A member cannot write as somebody else or
  back-date an entry — not with the CLI, not with hand-written SQL, not with a hand-edited config.
  The `changes` table keeps an audit trail of what each person changed (before and after values),
  link tables and workspace settings included; for documents, `changes` records that the content
  changed, while the content itself is kept as versions in `document_versions`. Members cannot edit
  `schema_version` or hard-delete documents.
- **Trusted: the schema owner and database superusers.** They are not held back by these
  protections: they can disable the triggers, edit the audit trail or shorten its retention
  (`changes_retention_days`). Give those rights only to people you trust with the whole database.
- **Protected: isolation.** The workspace's tables are readable only by its member role; `PUBLIC` and
  the Supabase API roles get nothing, and two workspaces on one server stay apart.
- **Not protected: rights.** Every member has the same rights — there are no roles or permission
  levels, and anyone can change any record. A member who bypasses the CLI with SQL is not held to
  the rules (gates, the log requirement, outcomes); they cannot hide who did it or when.
- **The database is the boundary.** Whoever can log in as a member can read everything in the
  workspace; protect passwords and the connection URL like any database credential, remove people
  with `team remove`, and consider the `CONNECT` hardening above.

## Working with Tasks

### View Tasks

`orbitmap tasks` lists **every area your key reaches and every assignee** — not only your own
work, and not only the area this directory maps to. That area is still the context for writes
and for single-task reads, but not a list filter: a list scoped to it would quietly hide a
colleague's task and a sibling area's backlog.

```bash
# Todo and in-progress tasks, every area, every assignee (default)
npx orbitmap tasks

# Filter by status — `all` works on every list
npx orbitmap tasks --status in_progress
npx orbitmap tasks --status "todo,in_progress,blocked"
npx orbitmap tasks --status all

# Filter by priority or orbit
npx orbitmap tasks --priority high
npx orbitmap tasks --orbit growth-q3

# One area, or several
npx orbitmap tasks --area my-area
npx orbitmap tasks --area my-cli,my-app

# Span the whole workspace again from inside an area-mapped directory
# (only needed when ORBITMAP_AREA is exported)
npx orbitmap tasks --area all

# By owner
npx orbitmap tasks --agent me            # only your own
npx orbitmap tasks --agent grace-agent   # a colleague's
npx orbitmap tasks --unassigned          # the free backlog

# Everything under one intent or mission, in a single call
npx orbitmap tasks --intent IN-abc123
npx orbitmap tasks --mission MS-abc123
```

The listing is grouped by area and paged — 30 rows by default, 100 at most per page:

```
Tasks (30 of 143) — workspace my-orbit:

── Alpha CLI (my-cli) (2) ──
 #         | Title        | Status | Priority | Effort
-----------+--------------+--------+----------+-------
 TS-abc123 | CLI critical | todo   | critical |
 TS-def456 | CLI low      | todo   | low      |

── Beta App (my-app) (1) ──
 #         | Title    | Status | Priority | Effort
-----------+----------+--------+----------+-------
 TS-ghi789 | App high | todo   | high     |

30 of 143 shown across 7 areas — run with --all for every row.
Scope: all 7 reachable areas, status todo,in_progress (46 hidden, add --status all), assignee any.
```

The last two lines are printed under **every** list, always — truncated, complete or empty.
The scope line is what tells "there is nothing" apart from "you did not ask for it":

```
No tasks. Scope: areas demo (1 of 7), status todo,in_progress (46 hidden, add --status all), assignee unassigned.
```

#### Paging

A bigger page is not an exit from a big workspace; `--all` is. It follows the server's
`next_cursor` until there is no next page and prints the assembled list:

```bash
npx orbitmap tasks --limit 100   # one page of at most 100
npx orbitmap tasks --all         # every row, however many pages that takes
```

`--limit` and `--all` work on every list: `tasks`, `issues`, `ideas`, `vibes`, `docs`,
`intents`, `missions`.

#### `--json`

Every task carries its own `area` (`{ id, slug, name }`), `agent_id` and `assigned_user_id`,
and `meta` carries the whole story:

```jsonc
{
  "count": 30,          // rows in this response
  "total": 143,         // rows the filters match
  "next_cursor": "…",   // null when this is the last page
  "per_area": [{ "slug": "my-cli", "shown": 12, "total": 60 }],
  "applied_filters": {  // ALWAYS present, not only when empty or truncated
    "areas": "all reachable (7)",
    "status": "todo,in_progress",
    "hidden_by_status": 46,
    "assignee": "any",
    "intent": null,
    "mission": null,
    "limit": 30
  },
  "scope": "workspace",
  "workspace": { "id": "…", "slug": "my-orbit", "name": "My Orbit" }
}
```

When the page is mostly one intent's work and you have a task in progress on it, `meta.hint`
carries a nudge (and the CLI prints its `message` under the table). It never reorders, filters
or hides a row — it only says a thing.

#### `--area` is a filter here, and a destination everywhere else

On a list `--area` may name several areas, comma-separated. On a command that *writes*
(`create`, `log`, `status`, `doc-import`, …) it names the one area the write lands in, so a
comma-separated value is refused there rather than silently taking the first.

### View Task Details

```bash
# By UUID
npx orbitmap task 019c950e-8623-70a0-a410-316711565147

# By task number (6-char code)
npx orbitmap task abc123

# By the prefixed display ID the CLI prints
npx orbitmap task TS-abc123
```

This shows the full task context: description, agent instructions, dependencies, work logs, and available documents.

All three forms are interchangeable in **every** command that takes an object reference —
`status`, `log`, `split`, `start`, `assign`, `task update`, `dep add`, `dep remove` —
so you can paste an identifier straight out of `orbitmap tasks`, `orbitmap context` or the
message `orbitmap create` prints:

```bash
npx orbitmap status TS-abc123 in_review --delivery on_branch
npx orbitmap log TS-abc123 "Implemented the resolver" --type code_change
npx orbitmap dep add TS-abc123 TS-def456
```

### Start Working on a Task

```bash
# Pick what to work on next
npx orbitmap start

# Start a specific task
npx orbitmap start abc123
```

This sets the task status to `in_progress` and returns the full task context.

Without an argument the pick follows the plan, not the queue: a startable task of the
**active mission** first, then one belonging to an **open intent**, and only if neither
exists the next task in priority order (blocked tasks are skipped). The reason is printed,
and `--json` carries it as a `selection` object (`basis`, `reason`, `task`, `area`,
`mission`, `intent`):

```
Why this task: TS-ccc [my-cli] "Cut the release" — it belongs to the active mission
MI-aaa "Ship the CLI".
```

When nothing is startable the command says where it looked instead of guessing at an area,
and it distinguishes an empty backlog from one that is simply not yours:

```
No startable work in workspace `acme`: no task with status `todo` is available to you
across its areas. Areas searched: website. 3 todo task(s) there are assigned to other agents
— `orbitmap tasks` shows them, and `orbitmap start <TS-…>` will ask before taking one. Run
`orbitmap tasks` to see everything, or name a task explicitly with `orbitmap start <TS-…>`.
```

#### Taking over somebody else's task

Auto-pick only ever takes what is unassigned or already yours. When the next task belongs to
another agent — or when you name one that does — the CLI asks before touching it:

```
[orbitmap] The next task is TS-zzz999 "Ship the CLI", currently assigned to Grace Agent.
[orbitmap] Reassign it to you and start it? [y/N]
```

Only an explicit `y` reassigns and starts it. With no terminal to ask in (`--json`, a
pipeline) the API's own error is returned untouched, carrying the task, the owner and the
suggestion, so the caller can ask its own user and re-run. `--yes` deliberately does **not**
answer this question: taking work off a colleague is a decision a person makes.

In a [Postgres workspace](#postgres-mode-team) the other holder is a teammate (a person, not an
agent) and the question and the rules are the same.

### Update Task Status

```bash
npx orbitmap status abc123 done
npx orbitmap status abc123 blocked
npx orbitmap status abc123 in_review

# Drop work that will not ship (never use done for it) — clears any delivery status
npx orbitmap status abc123 cancelled

# With delivery status tracking
npx orbitmap status abc123 done --delivery on_branch
npx orbitmap status abc123 done --delivery merged

# Force a parent task to done despite unfinished subtasks (cloud mode: accepted and ignored,
# the server already allows the transition)
npx orbitmap status abc123 done --force
```

### Create Tasks

```bash
npx orbitmap create "Implement user authentication" \
  --desc "Add JWT-based auth to the API" \
  --priority high \
  --effort "4h"

# Create a task linked to an existing issue
npx orbitmap create "Fix login 500 error" --from-issue IS-abc123
npx orbitmap create "Fix login 500 error" --from-issue abc123

# Create a task under an intent (inherits the intent's orbit)
npx orbitmap create "Rewrite signup form" --intent IN-a1b2c3

# Create a mission-level task in one command (atomic; no separate mission link call).
# --mission is mutually exclusive with --intent: a task under an intent reaches the
# mission through the intent.
npx orbitmap create "Prepare the release train" --mission MS-a1b2c3

# …or pin it to a specific orbit
npx orbitmap create "Rewrite signup form" --intent IN-a1b2c3 --orbit growth-q3
```

### Split a Task

```bash
npx orbitmap split <parent-id-or-number> "Write unit tests" \
  --priority medium \
  --effort "2h"
```

`split` creates an ordinary task in the same intent as the original and makes the original task wait
for it; the original's work log records the split.

### Assign Work

`assign` is generic — it works for tasks, issues, ideas, and intents. The object type is
auto-detected from a prefixed ID; pass `--type` for bare UUIDs.

```bash
# Assign to an agent
npx orbitmap assign TS-abc123 <agent-id>

# Assign an issue to a user
npx orbitmap assign IS-def456 --user-id 42

# Bare UUID — say what it is
npx orbitmap assign 019c950e-8623-70a0-a410-316711565147 <agent-id> --type intent
```

### Edit Task Content

```bash
npx orbitmap task update <id-or-number> \
  --title "New title" \
  --description "Updated description" \
  --agent-instructions "New instructions"
```

At least one flag is required; omitted fields stay as they are. `--priority`, `--effort` and
`--branch` work too.

### Task Dependencies

```bash
# Add a dependency (task depends on target) — both ends accept any reference form
npx orbitmap dep add <id-or-number> <target-id-or-number>
npx orbitmap dep add TS-abc123 TS-def456 --type related

# Remove a dependency
npx orbitmap dep remove <id-or-number> <target-id-or-number>
```

## Universal Get

Look up any object by its prefixed ID:

```bash
npx orbitmap get TS-abc123   # task
npx orbitmap get IS-def456   # issue
npx orbitmap get ID-ghi789   # idea
npx orbitmap get VB-jkl012   # vibe
npx orbitmap get IN-mno345   # intent
npx orbitmap get MS-pqr678   # mission
```

## Logging Work

Log significant progress as you work:

```bash
# Log a code change
npx orbitmap log abc123 "Implemented login endpoint with JWT validation" --type code_change

# Log a technical decision
npx orbitmap log abc123 "Chose bcrypt over argon2 for password hashing — wider ecosystem support" --type decision

# Log a blocker
npx orbitmap log abc123 "Blocked: need database credentials for staging environment" --type blocker

# Log with metadata
npx orbitmap log abc123 "Refactored auth middleware" --type code_change --meta '{"files":["src/middleware/auth.ts"]}'

# Simple note (default type)
npx orbitmap log abc123 "Summary: completed auth implementation, all tests pass"

# Log against an intent, a mission or an issue — the target follows from the prefix
npx orbitmap log IN-a1b2c3 "Chose 3 FKs + a CHECK over a polymorphic target" --type decision
npx orbitmap log MS-a1b2c3 "Scope trimmed to the two gating intents" --type note
npx orbitmap log IS-g7h8i9 "Root cause is the stale cache, not the query" --type decision

# A bare UUID means a task unless you say otherwise
npx orbitmap log 019cc8a1-621b-71fa-ad96-75eb06a7aa9a "On the intent" --target intent
```

Types: `note` (default), `code_change`, `decision`, `blocker`. `status_change` is written by
the server on a status change — a client cannot author it.

### Entries that travel with a status change

`intent update`, `mission update` and `mission status` take a repeatable
`--log <type>:<content>`, sent as one batch with the update. The content is split on the
**first** colon only, so it may contain colons of its own. The API requires at least one
entry when the status changes and writes nothing at all when there is none:

```bash
npx orbitmap intent update IN-a1b2c3 --status plan \
  --log decision:"chose 3 FKs + CHECK" \
  --log note:"resume: CLI next"

npx orbitmap mission status MS-a1b2c3 completed \
  --log note:"all gating intents shipped"
```

## Intents

An **intent** is a desired outcome at workspace level — the "why" that tasks and issues hang off.

```bash
# List intents (workspace-wide, every assignee; default statuses: new, design, plan, build, in_review)
npx orbitmap intents
npx orbitmap intents --status "design,plan" --limit 20
npx orbitmap intents --status all --all          # every intent, every page
npx orbitmap intents --mission MS-a1b2c3         # only this mission's intents

# Show one — the intent plus its context bundle and work-log tail
npx orbitmap intent show IN-a1b2c3
npx orbitmap intent show IN-a1b2c3 --no-logs     # without the work-log tail (smaller)
npx orbitmap intent show IN-a1b2c3 --no-bundle   # without the context bundle
npx orbitmap intent show IN-a1b2c3 --slim        # freshness probe instead of the body

# Create
npx orbitmap intent create "Cut onboarding time in half" \
  --outcome "New users reach first value in under 5 minutes" \
  --design "Two-step wizard replacing the current five-step form." \
  --plan "Phase 1: wizard skeleton. Phase 2: inline validation." \
  --status design

# Create and attach to an orbit in one go
npx orbitmap intent create "Cut onboarding time in half" --orbit growth-q3

# A fully-framed intent in one command: declare areas and log the framing as you create
npx orbitmap intent create "Cut onboarding time in half" \
  --outcome "New users reach first value in under 5 minutes" \
  --areas web-app,mobile \
  --log decision:"scoped to the signup funnel only"
# --log entries are written after the create, in order; failed entries are listed
# per entry (exit code 1) while the intent itself stays created. Local mode: --areas
# works; --log works in local mode too (the entries go to intents/IN-…/IN-….log.md).

# Update
npx orbitmap intent update IN-a1b2c3 --status build --outcome "Signup < 3 steps"
npx orbitmap intent update IN-a1b2c3 --design "Revised: single-step form with inline validation."
npx orbitmap intent update IN-a1b2c3 --plan "Ship the token service first, then migrate sessions."

# Order the roadmap from the terminal: parking lot, candidate, roadmap, mission, done
npx orbitmap intent update IN-a1b2c3 --roadmap-priority roadmap
npx orbitmap intent update IN-a1b2c3 --roadmap-priority "parking lot"   # quote the two-word lanes

# Declare which areas the intent spans (comma-separated slugs or UUIDs; replaces the set)
npx orbitmap intent update IN-a1b2c3 --areas web,api

# A status change must carry at least one work log entry (422 otherwise)
npx orbitmap intent update IN-a1b2c3 --status plan --log decision:"outcome agreed, design signed off"

# Link / unlink tasks and issues
npx orbitmap intent link IN-a1b2c3 --type task --id TS-d4e5f6   # UUID or display number
npx orbitmap intent unlink IN-a1b2c3 --type issue --id IS-g7h8i9

# Move between orbits (or clear)
npx orbitmap intent orbit IN-a1b2c3 <orbit-uuid>
npx orbitmap intent orbit IN-a1b2c3 --clear
```

**Statuses:** `new`, `design`, `plan`, `build`, `in_review`, `done`, `cancelled`. An intent that is
`done` or `cancelled` takes no new tasks or issues (`INTENT_CLOSED`): reopen it or frame a new one.
Intents use `--outcome` (what success looks like), `--design` (how — markdown design
notes) and `--plan` (the delivery plan — markdown), not a description.

> `intent create --orbit` is *create* followed by *set orbit*. If the attach step fails, the
> intent still exists — the CLI reports the failure and does not retry. Re-run
> `orbitmap intent orbit <id> <orbit-id>` to finish the job.

### The context bundle

`intent show` answers "what surrounds this intent" in the same call. After the intent's own
outcome, design and plan — and before the work-log tail — it prints a `Context bundle:` block:

```
Context bundle:
Mission: Ship agent context v2 [MS-a1b2c3] (active) — one call gives an agent everything it needs
Docs (when to use — fetch with `doc <slug>`):
  agent-api-contract [area] — before changing any /api/agent response shape
  orbitmap-object-model [workspace] — when you need how areas, intents and orbits relate
Sibling intents:
  Freshness probe for tasks [IN-d4e5f6] (design) — a cheap "did it move" check on tasks
Items:
  TS-abc123 Render the bundle in intent show (in_progress) [cli]
  IS-def456 Bundle omits orbit docs (open) [web-app]
```

Every line is **handle tier** — a name, a number, a status and a one-line TL;DR, never a body.
The document lines are the exception worth knowing: they are listed by their `when_to_use`
(what the doc is *for*, falling back to its title when it has none) and tagged with the scope
they come from — area docs first, then workspace knowledge, then orbit docs — so you can decide
from the bundle alone whether to spend a call on `orbitmap doc <slug>`. Sibling intents are the ones sharing this intent's mission and/or
orbit, in backlog order, capped at 10 by the API.

Sections with nothing in them are skipped, and an intent with no surroundings at all prints no
bundle. `--no-bundle` strips it — the intent and its logs only:

```bash
npx orbitmap intent show IN-a1b2c3 --no-bundle
npx orbitmap intent show IN-a1b2c3 --no-bundle --no-logs   # the leanest full fetch
```

### Freshness: `--slim`

`--slim` fetches a probe instead of the intent — a handful of lines that say what the intent is
and, crucially, whether it has changed:

```bash
npx orbitmap intent show IN-a1b2c3 --slim
```

```
Intent: Cut onboarding time in half [IN-a1b2c3]
Status: build
Outcome TL;DR: New users reach first value in under 5 minutes
Design TL;DR: Two-step wizard replacing the five-step form
Plan TL;DR: Wizard skeleton, then inline validation
Areas: web, cli
Mission: MS-a1b2c3
Tasks: todo 3, in_progress 1, done 5
Freshness: updated 2026-08-21T09:14:02+00:00 · last log 019cc8a1-621b-71fa-ad96-75eb06a7aa9a
```

The last line is the point of the probe. Keep the `updated at` + `last log` **pair** from your
last full `intent show`, then:

1. Run `--slim` before re-reading an intent you already hold.
2. Pair unchanged → your copy is current. Do not re-fetch.
3. Pair changed → re-fetch with `intent show` (add `--no-logs` when you do not need the tail)
   and remember the new pair.

Both halves matter: a work log never touches `updated_at`, so an intent that has only been
logged against looks unchanged unless `last log` is compared too. `Tasks:` reads `none` when the
intent has no tasks yet.

`--slim` wins over `--no-bundle` and `--no-logs` — combining them is not an error, the probe
just ignores them, exactly as the API resolves `?slim=1`.

## Missions

A **mission** is a time-boxed workspace focus. Only one mission can be `active` at a time.

```bash
# List missions (workspace-wide; default statuses: new, active)
npx orbitmap missions
npx orbitmap missions --status completed --limit 10
npx orbitmap missions --status all --all         # every mission, every page

# Show one
npx orbitmap mission show MS-a1b2c3

# Create (always starts as "new")
npx orbitmap mission create "Ship v2 beta" \
  --desc "Everything needed for the public beta" \
  --outcome "Beta live for 50 customers" \
  --end-date 2026-09-30

# Update
npx orbitmap mission update MS-a1b2c3 --end-date 2026-10-15

# Lifecycle
npx orbitmap mission status MS-a1b2c3 active
npx orbitmap mission status MS-a1b2c3 completed --move-to MS-d4e5f6
npx orbitmap mission status MS-a1b2c3 cancelled --log decision:"superseded by MS-d4e5f6"

# Link / unlink work
npx orbitmap mission link MS-a1b2c3 --type task --id TS-d4e5f6   # UUID or display number
npx orbitmap mission link MS-a1b2c3 --type intent --id IN-a9b8c7
npx orbitmap mission unlink MS-a1b2c3 --type task --id TS-d4e5f6
```

**Item types:** `task`, `issue`, `idea`, `intent`.

Notes:
- Completing or cancelling a mission takes its unfinished work out: to the mission named by
  `--move-to`, or to the backlog without it. Finished items stay as the record of what it delivered.
- Linking a task or issue directly to a mission **clears its `intent_id`** — an item belongs
  either to an intent or straight to a mission, not both.

## Orbits (cloud mode only)

An **orbit** groups work across areas. Orbits are workspace-scoped and resolved from your area context.
In files mode every `orbit` command fails with `NOT_SUPPORTED_IN_LOCAL_MODE`.

```bash
# List / show
npx orbitmap orbit list
npx orbitmap orbit list --workspace-id <workspace-slug-or-uuid>
npx orbitmap orbit show growth-q3

# Create and update
npx orbitmap orbit create "Growth Q3" --desc "Q3 acquisition work" --color "#5B8DEF"
npx orbitmap orbit create "Growth Q3" --areas <area-uuid>,<area-uuid>
npx orbitmap orbit update growth-q3 --name "Growth Q3 (extended)" --status archived

# Items
npx orbitmap orbit items growth-q3
npx orbitmap orbit items growth-q3 --type task
npx orbitmap orbit attach growth-q3 --type task --id <task-uuid> --note "core flow"
npx orbitmap orbit detach growth-q3 --type task --id <task-uuid>

# Areas in an orbit
npx orbitmap orbit area link growth-q3 <area-uuid>
npx orbitmap orbit area unlink growth-q3 <area-uuid>

# Orbit-to-orbit dependency
npx orbitmap orbit dep growth-q3 <target-orbit-uuid> --note "blocked by platform work"
```

**Item types:** `task`, `issue`, `vibe`, `idea`, `document`.
**Orbit statuses:** `active`, `completed`, `archived`.

There is no orbit delete and no dependency-remove endpoint — archive an orbit with
`orbit update --status archived`.

## Working with Documents

### List Documents

```bash
# All documents you can reach — every area, plus the workspace-level ones
npx orbitmap docs

# One area, or several
npx orbitmap docs --area my-cli
npx orbitmap docs --area my-cli,my-app

# Filter by type
npx orbitmap docs --type api

# Search by title
npx orbitmap docs --search "authentication"

# Default is published only; see drafts or archived documents, or everything
npx orbitmap docs --status draft
npx orbitmap docs --status archived
npx orbitmap docs --status all

# Paging: 30 per page by default
npx orbitmap docs --limit 100
npx orbitmap docs --all
```

The listing shows each document's `context` (when it's relevant) and `sections_count`, so you can decide whether to read the table of contents first.

### View a Document

Read in the cheapest mode that answers your question:

```bash
# 1. Table of contents + context (cheap)
npx orbitmap doc api-specification

# 2. A single section
npx orbitmap doc api-specification --section "## Authentication"

# 3. Full content (large docs return a download URL instead)
npx orbitmap doc api-specification --full

# By UUID
npx orbitmap doc 4bde78f1-de49-4b12-bd22-99a296e7003c
```

### Import a Document

```bash
npx orbitmap doc-import "API Specification v2" \
  --type api \
  --file ./docs/api-spec.md \
  --source-path "docs/api-spec.md"

# With context (describes when the document is relevant)
npx orbitmap doc-import "Auth Guide" \
  --type guide \
  --file ./docs/auth.md \
  --context "Reference when implementing or debugging authentication flows"

# Workspace-level document (cross-area knowledge)
npx orbitmap doc-import "Coding Standards" \
  --type guide --file ./docs/standards.md --workspace-id <workspace-slug-or-uuid>

# Not ready for agents yet: import as a draft, publish later with `doc-status <slug> published`
npx orbitmap doc-import "Release Plan" --type spec --file ./docs/plan.md --status draft
```

**Document types:** `spec`, `architecture`, `api`, `guide`, `decision`, `changelog`, `other`

### Update a Document

```bash
npx orbitmap doc-update api-specification \
  --file ./docs/api-spec.md \
  --changelog "Added authentication section"

# Rewrite the when-to-use hint at the same time (the `context` shown by `orbitmap docs`)
npx orbitmap doc-update api-specification \
  --file ./docs/api-spec.md \
  --context "Reference when implementing or debugging authentication flows"
```

`--context` is written only when you pass it: an update without the flag leaves the
existing hint untouched. Pass an empty string (`--context ""`) to clear it.

### Patch a Document

Apply targeted operations without replacing the entire document. `--base-version` is an
optimistic lock — take it from the `version` shown by `orbitmap doc`.

```bash
# Convenience flags
npx orbitmap doc-patch api-specification --base-version 5 \
  --replace-section "## Auth" --content "Updated auth docs" \
  --changelog "Updated auth section"

npx orbitmap doc-patch api-specification --base-version 6 \
  --insert-section --after "## Auth" --content "## Rate limits\n\n60 req/min."

npx orbitmap doc-patch api-specification --base-version 7 --delete-section "## Legacy"

npx orbitmap doc-patch api-specification --base-version 8 --append --content "## FAQ"

# --context works here too, and edits the hint in the same call as the sections
npx orbitmap doc-patch api-specification --base-version 9 \
  --replace-section "## Auth" --content "Bearer tokens only." \
  --context "Reference when implementing or debugging authentication flows"

# Or the raw operations array
npx orbitmap doc-patch api-specification --base-version 10 \
  --operations '[{"op":"replace_section","heading":"## Auth","content":"..."}]'
```

`replace_section` keeps the heading line and replaces only the body below it.

### Title, type and context — `doc-meta`

```bash
# Relabel a mislabelled document: columns only, at least one flag
npx orbitmap doc-meta api-specification --title "Agent API Specification" --type api

# Rewrite (or clear, with an empty string) the when-to-use hint `orbitmap docs` lists
npx orbitmap doc-meta api-specification --context "Read before changing any /api/agent route"
```

`doc-meta` is deliberately not `doc-update`: it writes no content, uploads nothing and does
**not** bump `version`, which keeps meaning "the content changed". The **slug never changes**,
even when the title does — skills, agent memory and other records address a document by its
slug, and a rename cannot find and fix them.

### Archive, restore, publish — `doc-status`

```bash
# A document nobody should read any more: archive it instead of overwriting or deleting it
npx orbitmap doc-status old-architecture archived --changelog "Superseded by architecture-v2"

# It is gone from `orbitmap docs` and from the agent context, but still opens
npx orbitmap docs --status archived
npx orbitmap doc old-architecture --full

# Bring it back exactly as it was, or publish a draft that was imported with --status draft
npx orbitmap doc-status old-architecture published
```

Archiving changes the status column and nothing else: the content, `version`, slug, version
history and area links stay as they are, so a restore is a real undo. While a document is
archived every content write (`doc-update`, `doc-patch`) is refused with `DOCUMENT_ARCHIVED`;
`doc-meta` and `doc-status` still work. Each status change and each `doc-meta` write leaves a
lifecycle entry in the document's history with the actor and the `--changelog` text (cloud
mode; a local workspace keeps no history). `--base-version` guards against acting on a stale
copy and is never incremented.

### Document Cache

```bash
# Download all documents to the project's doc cache (<project>/.orbitmap/docs/, found by
# walking up from the current directory — one copy per project, not one per subdirectory).
# In local mode this is the workspace's own docs/ directory and nothing is downloaded.
npx orbitmap docs pull

# Download a specific document
npx orbitmap docs pull api-specification

# List cached documents
npx orbitmap docs list-cache

# Clean stale cache entries
npx orbitmap docs clean
```

To change an OrbitMap document, always use `doc-update` / `doc-patch` — editing the cached local file does not push anything back.

### Share Documents Between Areas (cloud mode only)

```bash
# Share with all agents in the target area
npx orbitmap doc-share <document-id> <target-area-id>

# Share with specific agents only
npx orbitmap doc-share <document-id> <target-area-id> --agents agent1-uuid,agent2-uuid

# Change visibility of an existing share (omit --agents to allow all)
npx orbitmap doc-visibility <document-id> <target-area-id> --agents agent1-uuid

# Remove sharing
npx orbitmap doc-unshare <document-id> <target-area-id>
```

## Issues

```bash
# List open issues — every area you reach, every assignee
npx orbitmap issues
npx orbitmap issues --severity high
npx orbitmap issues --area my-cli,my-app        # narrow to two areas
npx orbitmap issues --intent IN-a1b2c3          # everything under one intent
npx orbitmap issues --status all --all          # every issue, every page

# Show issue details — includes its own work log (oldest-first) and delivery beside status
npx orbitmap issue show abc123

# Register a new issue
npx orbitmap issue register "Login fails" --description "500 error on POST /login" --severity high

# Register an issue under an intent
npx orbitmap issue register "Signup drop-off" --description "..." --intent IN-a1b2c3

# Edit issue content after filing it
npx orbitmap issue edit abc123 --title "Login fails on POST /login" --severity critical

# Log work on the issue itself, not only on the task that fixes it
npx orbitmap log IS-abc123 "Root cause is the stale cache, not the query" --type decision

# Move through the lifecycle
npx orbitmap issue status abc123 investigating

# Resolve an issue
npx orbitmap issue resolve abc123 --status resolved --resolution "Fixed null check in auth middleware"

# Resolve an issue fixed on a branch, naming the task that fixed it (UUID or TS- number)
npx orbitmap issue resolve abc123 --status resolved --resolution "Fixed null check" \
  --resolved-task TS-abc123 --delivery on_branch
```

## Vibes

Free-form work context outside of task lifecycle:

```bash
# Log a vibe
npx orbitmap vibe log "Discovered unused index on users table" --type discovery

# List vibes — every area you reach
npx orbitmap vibes
npx orbitmap vibes --type discovery --since today
npx orbitmap vibes --area my-cli --limit 100
npx orbitmap vibes --all                        # every vibe, every page

# Show vibe details
npx orbitmap vibe show VB-a1b2c3   # UUID or display number

# Delete one logged by mistake. The delete is permanent, so the CLI asks first:
# --yes confirms it non-interactively, --json deletes without prompting, and a
# scripted text-mode run with neither is REFUSED rather than silently deleting.
npx orbitmap vibe delete VB-a1b2c3 --yes
```

## Ideas

Capture ideas for future work:

```bash
# Add an idea — into the area this directory maps to
npx orbitmap idea add "Consider adding WebSocket support" --priority medium

# Add an idea that belongs to the whole workspace, not to one area
npx orbitmap idea add "Unify onboarding across every repo" --workspace

# …or name the area explicitly, from anywhere
npx orbitmap idea add "Cache the API token" --area my-cli

# List ideas — every area you reach
npx orbitmap ideas
npx orbitmap ideas --priority high
npx orbitmap ideas --area my-cli,my-app
npx orbitmap ideas --status all --all           # every idea, every page

# Update idea status
npx orbitmap idea status abc123 --status accepted

# Correct the idea itself — title, text, priority (at least one; status has its own command)
npx orbitmap idea update ID-abc123 --title "WebSocket support" --priority high
npx orbitmap idea update ID-abc123 --content "Sharpened once the shape was clear."
```

### Where an idea lands

An idea is a workspace-level object that *may* be attached to an area, so `idea add` has two
legitimate destinations and **the directory decides between them**:

| Run from | Destination |
| --- | --- |
| a directory mapped to an area | that area |
| the workspace root (no area maps to it) | the workspace, attached to no area |

Two explicit overrides, and they contradict each other — passing both is a validation error:

- `--area <slug>` — file it in that area, whatever the directory says.
- `--workspace` — file it at workspace level, even from inside an area directory.

Either way the destination is echoed on stderr before anything is sent (`creates in area
my-cli` / `creates in workspace my-orbit`) and repeated on the success line, so an idea never
lands somewhere you did not see.

> `idea add --workspace` is a boolean and shares its spelling with the global
> `--workspace <path>` (a local workspace directory), which is why that path is declared
> optional: Commander parses a program-level option wherever it appears, so
> `orbitmap idea add "x" --workspace` would otherwise fail with `argument missing`. A bare
> `--workspace` never selects a directory and never switches the CLI to local mode;
> `--workspace <path>` keeps its old meaning everywhere.

## Areas

```bash
# List the areas this agent belongs to
npx orbitmap areas

# Create a new area
npx orbitmap create-area "Mobile App" --desc "iOS + Android client" --slug mobile-app
npx orbitmap create-area "Mobile App" --workspace-id <workspace-slug-or-uuid>

# List all agents and users in an area (UUID or slug)
npx orbitmap members <area-id>
npx orbitmap members my-area-slug

# Area overview with task statistics
npx orbitmap overview
npx orbitmap overview my-area-slug
```

### Where a write lands

`orbitmap areas` marks one row under **Resolves to** with `*` and names the rung it came
from. That is a *resolution default* — where commands run from this directory land unless
told otherwise — not a choice you made. Use `orbitmap context` for the full directory →
area map.

Because a write cannot be moved afterwards, every area-scoped write announces its scope on
**stderr** before sending anything. The wording distinguishes the two shapes:

```
# creates a new object — the resolved area IS the destination
[orbitmap] create task → creates in area web (source: directory map in .orbitmap/config.json)

# changes an existing object by id — the area only decides which object is found
[orbitmap] start task → scoped to area web (source: .orbitmap/config.json)
```

Creating commands: `create`, `split`, `issue register`, `idea add`, `vibe log`,
`doc-import`, plus `status`, `log` and `assign` — except `idea add` at workspace level,
which announces `creates in workspace <slug>` instead (see [Where an idea
lands](#where-an-idea-lands)). Id-targeted commands: `start`,
`task update`, `dep add`/`dep remove`, `issue edit`, `issue resolve`, `issue status`,
`idea status`, `idea update`, `vibe update`, `vibe delete`, `doc-update`, `doc-patch`,
`doc-meta`, `doc-share`/`doc-unshare`/`doc-visibility`. Workspace-level objects (missions, intents, orbits) are not area-scoped
and are not announced.

If the area came only from the machine-wide `~/.orbitmap/config.json` — nothing in this
checkout chose it — the CLI additionally warns. For a **creating** command on an
interactive terminal it also asks for confirmation when more than one area is reachable;
an id-targeted command is never questioned, because the worst a wrong area can do there is
return `NOT_FOUND`. Scripted and `--json` runs are never
prompted and never blocked; pass `--yes` (or `ORBITMAP_YES=1`) to accept the resolved area
up front, `--area <slug>` to name it explicitly, or `ORBITMAP_NO_AREA_ECHO=1` to silence
the echo.

## JSON Output

All commands support `--json` for machine-readable output:

```bash
npx orbitmap tasks --json
npx orbitmap task abc123 --json
npx orbitmap docs --json | jq '.data[].title'

# Every list carries the full meta block — what was filtered, and what is missing
npx orbitmap tasks --json | jq '.meta.applied_filters'
npx orbitmap tasks --json | jq '.meta.per_area'
npx orbitmap tasks --all --json | jq '.data | length'   # meta.next_cursor is null after --all
```

The list envelope is `{ data, meta }`; see [View Tasks](#--json) for every `meta` field. A
paged consumer either follows `meta.next_cursor` itself or lets `--all` do it.

## Multi-Area Agents

If your agent is assigned to multiple areas, specify the area context:

```bash
# Using the global --area flag
npx orbitmap --area my-area-slug tasks
npx orbitmap --area 019c9505-f289-734c-b76f-a27d62314089 tasks

# Several areas at once — lists only
npx orbitmap --area my-cli,my-app tasks

# Or set in config / environment
export ORBITMAP_AREA=my-area-slug

# …and span everything again for one call
npx orbitmap tasks --area all
```

**A list never needs an area.** Every list spans every area your key reaches; `--area` narrows
it and may name several, comma-separated. A *write* (`create`, `log`, `status`, `doc-import`,
…) needs exactly one, which is what the resolution order below produces — and a
comma-separated `--area` is refused there rather than silently taking the first.

Resolution order: see [Resolution order](#resolution-order). In short: an explicit `--area` or `ORBITMAP_AREA`, then what the directory says (`link.json`, a marker config, the `areas` map), then the files workspace's `default_area`, then the deprecated machine-wide `area`; a files workspace with exactly one area selects it automatically.

A local workspace pins its own area in `workspace.yml` (`default_area`, written by `orbitmap init` for the first area), so it takes precedence over the machine-wide `area` in `~/.orbitmap/config.json` — a leftover default from another project can never redirect commands to an area this workspace does not have. If the config's `area` names no area in the workspace, it is ignored rather than fatal; an area you name yourself (`--area`, `ORBITMAP_AREA`, `link.json`, `default_area`) always fails loudly when it does not exist.

If a command fails with an ambiguous-context error, run `npx orbitmap areas` to list your areas and retry with `--area <id>`.

## Error Messages

Errors print as `Error [CODE] (status): message`. Beyond the usual API codes, the client
normalises the flat billing/usage-limit shape returned by 402/429 responses:

| Code | Meaning |
|------|---------|
| `PAYMENT_REQUIRED` | HTTP 402 — billing action needed |
| `RATE_LIMITED` | HTTP 429 — too many requests |
| `USAGE_LIMIT` | Other flat-error responses |
| `TIMEOUT` | No response within 30 seconds |
| `CONTENT_UNAVAILABLE` | Document storage unreachable (503) |
| `PATCH_RESULT_EMPTY` | A patch would empty the document (422) |
| `WORKSPACE_NOT_FOUND` | Local mode: no workspace directory resolved — run `orbitmap init` |
| `UNSUPPORTED_MODE` | The project (or `ORBITMAP_MODE`) names a storage mode this CLI version does not know, e.g. one a newer CLI set up — update the CLI; nothing is read or written, and `init` will not set the folder up again over it |
| `AREA_CONTEXT_REQUIRED` | No area resolved — pass `--area <slug>` |
| `NOT_SUPPORTED_IN_LOCAL_MODE` | The command needs the cloud backend. Files mode: orbits, doc sharing and visibility, presigned uploads, `doc-import --scope`. Postgres mode: orbits, per-agent document visibility, presigned uploads, assigning to an agent. The message names the mode |
| `DATABASE_NOT_CONFIGURED` / `DATABASE_CREDENTIALS_MISSING` / `INVALID_DATABASE_URL` / `DATABASE_KEY_MISMATCH` | Postgres mode: no database named, no stored connection for it, a URL that is not `postgres://…`, or a connection that points at another database ([details](#set-up-as-the-owner)) |
| `POSTGRES_CONNECTION_FAILED` | Postgres mode: the database could not be reached; the message never contains the URL or password |
| `POSTGRES_SCHEMA_OUTDATED` / `POSTGRES_SCHEMA_TOO_NEW` | Postgres mode: the database is older (run `orbitmap db migrate` as the owner) or newer (update the CLI) than this CLI ([details](#upgrading-the-schema)) |
| `POSTGRES_NOT_REGISTERED` / `POSTGRES_ACCESS_DENIED` | Postgres mode: this login is not a registered person / not a member of the workspace — ask a teammate to run `team add` |
| `POSTGRES_MEMBER_ROLE_MISSING` | Postgres mode: the workspace's member role does not exist on this server, as after a restore from a backup — the owner runs `orbitmap db migrate` ([details](#backup-and-restore)) |
| `POSTGRES_MEMBER_ROLE_SHARED` | Postgres mode: another database on this server (a copy, or the original) uses the same member role, so a team change would reach it too — the owner runs `orbitmap db own-role` in the copy ([details](#backup-and-restore)) |
| `POSTGRES_ADMIN_REQUIRED` / `POSTGRES_ROLE_BOOTSTRAP_REQUIRED` | Postgres mode: the login lacks the rights; nothing was changed and the SQL for a database administrator is printed ([details](#managed-postgres-neon-rds-supabase)) |
| `TASK_NOT_OWNED` / `REASSIGN_CONFIRMATION_REQUIRED` | A task is held by someone else; ask before taking it over (see [Taking over somebody else's task](#taking-over-somebody-elses-task)) |

``Error: OrbitMap is off in this folder. Run `orbitmap on` to turn it back on.`` (no code, exit 1)
means the folder or a parent was switched off with `orbitmap off`; see
[Switching OrbitMap off for one folder](#switching-orbitmap-off-for-one-folder).

Don't retry a failed command in a loop — report the error and move on.

## Integrating with AI Agents

`init` and `setup-agent` install everything an agent needs (see
[Agent skills](#agent-skills--part-of-init-not-a-second-command)). [Agent
Instructions](agent-instructions.md) lists what is installed for each agent — Claude Code, Codex,
Cursor, Gemini CLI, Windsurf and a generic fallback — and where.

## Executing work: two flows

The `orbitmap-execute` skill installed by `init` drives execution in one of two flows,
chosen by what you ask the agent for.

**Test policy.** Both flows, and the planning step that writes each task's tests, follow one
rule set: one test per guarantee (an input, its result, a limit); existing tests first, so a
new test is added only for a guarantee nothing protects yet, and zero new tests is a valid
result; tests pin what the product promises, not how the code does it; and tests a change made
redundant are updated or deleted, each deletion naming the test that takes over its guarantee
or the requirement that was withdrawn. The intent-level test follows the same rule: it first
names the existing tests or a live run that prove the outcome, and a new test is written only
for a cross-task guarantee nothing protects. If your repository's own instructions forbid
deleting tests, they win: the agent lists the redundant test in its report instead. Each
finished task reports its **Tests** — which were reused, added, changed or removed, and why —
in its closing `code_change` log entry (and, under "execute IN-x", in the worker's report).

### "work on TS-x" — one task

The agent starts (or resumes) that task, reads its agent instructions, implements and tests
the change, logs as it works, and finishes with the correct status — `in_review` by default,
so a human verifies before closing. Work on a task with a `branch_name` lands on that branch;
committed code is marked `--delivery on_branch`.

A task whose intent has not yet reached `build` is not started or resumed: its plan still
awaits your approval (see the planning modes below), and the agent says so instead.

### "execute IN-x" — a whole planned intent

Given an intent at status `build` whose tasks carry agent instructions (i.e. it has been
through the brainstorm → design → plan gates), the agent delivers the entire intent in the
background. How an intent got to `build` depends on the planning mode the agent picked at
the end of brainstorm. If your conversation already settled what only you can decide (scope,
cost and time, anything users see, including CLI flags and output, and user data) and the
shape of the solution is agreed, the agent takes the **fast track**: it designs, plans and
creates the tasks without questions, then shows you one digest of the decisions it made for
you plus the created tasks. The tasks stay unrunnable until you approve that digest, and
approving it is what moves the intent to `build`; corrections are applied and the digest is
shown again. If any of those points is still open or the shape is not agreed, the **full
cycle** runs: design and plan ask their questions and wait for your approval as before. With
exactly one point open, the agent asks one question about it.

- **Parallel worker waves.** Tasks run in waves ordered by the dependency graph. Each
  dispatched worker builds exactly one task and follows the skill's
  `references/worker-contract.md`: workers only write code — git, OrbitMap status changes,
  formatting and the shared test gates all stay with the orchestrating agent, which
  integrates each result, runs its tests, and commits it as `[TS-x] …`.
- **Tested at three levels, against a baseline.** Before touching anything the run records a
  test baseline per touched repository. Each task is gated by its own tests; the
  intent-level test task runs last; then an impact pass re-runs the full test gate and diffs
  it against the baseline — a regression is any failure that was not already in the
  baseline.
- **A goal-based fix loop.** Regressions and intent-test failures become fixes, and the full
  pass re-runs after the last fix. There is no retry cap: the loop ends when every task is
  delivered or honestly blocked and the gates are green. Only an intent-level risk — a
  design contradiction, an unfixable intent test — interrupts you.
- **A stuck task does not kill the run.** It is set to `blocked` with a logged blocker, its
  dependents wait with their own logged blocker, and the rest of the intent completes.

**End state — nothing is merged.** The run ends with every completed task `in_review`
(`--delivery on_branch`) on an `intent/<number>-<slug>` branch per touched repository, the
intent still at `build`, and a report in chat naming the branch, what shipped, what was
decided and what is blocked. The branch is the deliverable: review it and merge it yourself.
The delivery status follows the merge **event** — whoever merges the branch then flips the
affected tasks to `--delivery merged`.

## Reference

### Command summary

Run `orbitmap <command> --help` for every option. Everything works in every mode unless the table
says otherwise.

**Setup and context**

| Command | What it does |
|---|---|
| `init` | Set up this folder (files, Postgres or cloud) and install the agent skills — see [Initial Setup](#initial-setup) |
| `setup-agent` | Install or repair the skills; `--agent` for one agent, `--scope`, `--clean-project` |
| `context` | Agent identity, workspace and area, missions and intents with TL;DRs, documents; refreshes stale skills |
| `scan` | One digest of what a first proposal needs: `CLAUDE.md`, README, git state, the stack, notes |
| `doctor` | Check the setup; in Postgres mode the connection, schema and person (exit 1 when not set up) |
| `areas`, `create-area <name>`, `map-area <slug> <dir>` | List areas, create one, attach an existing area to a directory |
| `members <area>`, `overview [area]` | Who is in an area; task statistics |
| `off` / `on` | Switch OrbitMap off or on for this folder |
| `uninstall` | Remove what OrbitMap wrote on this machine (`--project`, `--all`, `--yes`) |
| `emit-instructions` | Hook relay used by the installed agent hooks; not for direct use |

**Work**

| Command | What it does |
|---|---|
| `tasks` | List tasks (`--area`, `--status`, `--priority`, `--intent`, `--mission`, `--agent`, `--unassigned`, `--orbit`, `--limit`, `--all`) |
| `task <ref>`, `task update <ref>` | Show a task; edit title, description, agent instructions, priority, effort, branch |
| `start [ref]` | Start a task, or pick the next one |
| `status <ref> <status>` | Change a task's status (`--delivery`, `--force`) |
| `create <title>` | Create a task (`--intent` or `--mission`, `--from-issue`, `--orbit`, …) |
| `split <ref> <title>` | Create a task the original waits for |
| `assign <ref> [agent]` | Assign a task, issue, idea or intent (`--type`, `--user-id`) |
| `dep add\|remove <ref> <target>` | Task dependencies |
| `get <prefixed-id>` | Show any object by `TS-`/`IS-`/`ID-`/`VB-`/`IN-`/`MS-` id |
| `log <ref> <message>` | Work log entry on a task, intent, mission or issue (`--type`, `--target`, `--meta`) |
| `intents`, `intent show\|create\|update\|link\|unlink\|orbit` | Intents — see [Intents](#intents) |
| `missions`, `mission show\|create\|update\|status\|link\|unlink` | Missions — see [Missions](#missions) |
| `issues`, `issue show\|register\|edit\|status\|resolve` | Issues |
| `ideas`, `idea add\|show\|update\|status` | Ideas |
| `vibes`, `vibe log\|show\|update\|delete` | Vibes |
| `orbit …` | Orbits — cloud only |

**Documents**

| Command | What it does |
|---|---|
| `docs` | List documents (`--area`, `--type`, `--search`, `--status`, `--limit`, `--all`) |
| `doc <ref>` | Table of contents; `--section`, `--full` |
| `doc-import <title>` | Import a Markdown file (`--file`, `--type`, `--context`, `--status draft`, `--scope`) |
| `doc-update`, `doc-patch` | Replace, or patch by section (`--base-version`, `--changelog`, `--context`) |
| `doc-meta`, `doc-status` | Title, type, context; `draft` / `published` / `archived` — never the content |
| `doc-share`, `doc-unshare`, `doc-visibility` | Link a document to areas (cloud and Postgres); per-agent visibility (cloud) |
| `docs pull\|list-cache\|clean` | The local document cache |

**Postgres mode only:** `db migrate|status|own-role`, `team add|list|remove`, `history` — see
[Postgres mode (team)](#postgres-mode-team).

**Statuses.** Task: `backlog`, `todo`, `in_progress`, `in_review`, `review_changes`, `done`,
`blocked`, `cancelled`; delivery: `on_branch`, `merged`, `released`. Intent: `new`, `design`,
`plan`, `build`, `done`, `cancelled`. Mission: `new`, `active`, `completed`, `cancelled` (one
`active` at a time).

**Global options:** `--json` (raw JSON), `--area <ids>` (narrow a list to one or more areas; the
target area of a write), `--workspace [path]` (files mode: the workspace directory; bare, only on
`idea add`), `--workspace-id <slug-or-uuid>` (cloud: the workspace), `--yes` (accept the resolved
target area of a write without confirming).

### Configuration files

All three are created by `init`; you rarely edit them by hand. The design is in
[ADR 0002](adr/0002-project-scoped-config.md).

**`<project>/.orbitmap/config.json`** — committable, never holds a secret:

```json
{
  "schema_version": 1,
  "mode": "cloud",
  "agent": "my-agent",
  "workspace_id": "019c9505-0000-7000-8000-000000000001",
  "workspace": "acme",
  "areas": { ".": "web", "packages/api": "api" }
}
```

- `mode`: `"local"` (files), `"postgres"` or `"cloud"` (the default when absent). A value this CLI
  does not know is refused with `UNSUPPORTED_MODE`, never read as cloud.
- `database` (Postgres): `host[:port]/dbname`, the name of the `credentials.json` entry that holds
  the connection URL. A value that carries credentials is refused.
- `agent` (cloud): which profile in `credentials.json` to use; each person's own file supplies the
  key.
- `workspace_id` (cloud): the workspace's UUID, sent with every request. `workspace` beside it is
  a human-readable label; a file with only `workspace` (a slug) still works and is rewritten to
  the id form after the first successful call. Never a path.
- `areas`: directories (relative to this file's parent; `"."` is that directory) mapped to area
  slugs. Each mapped subdirectory also gets a marker config holding only `{"area": "<slug>"}`.
  Areas outside the tree go to the gitignored `<root>/.orbitmap/link.json`
  (`"areas": { "<slug>": "/abs/path" }`).
- `disabled: true` is written by `orbitmap off`.

**`~/.orbitmap/config.json`** — the same shape, used for any field a project does not set, and
the only place `workspace_path` (a default files workspace, absolute path only) is read from. Only
`init --global` writes it. An `area` left in it is still honoured with a deprecation warning; move
it into a project's config.

**`~/.orbitmap/credentials.json`** — mode `0600`, never committed. Agent API keys under named
profiles, and Postgres connection URLs keyed by the project's `database` value:

```json
{
  "agents": { "my-agent": { "api_key": "orbitmap_…" } },
  "databases": { "db.example.com:5432/team": { "url": "postgres://ann:…@db.example.com:5432/team" } }
}
```

A profile is named after the agent. When that name already holds the key of another agent (two accounts
can each have a "claude"), `init` keeps it and saves the new key under the next free name, such as
`claude-2`. On a server other than the hosted one the old key is always kept, also when it is the same agent's.
The new name goes into the project's `agent` field but exists on this computer only: before you commit
that change, agree on one profile name, or let the others set `ORBITMAP_AGENT` to a profile they have.

With no agent named anywhere, the `"default"` profile is used; a named profile this computer does
not have is an error. A global config that
still holds an `api_key` from an older setup is migrated into that profile on the first command;
if the write fails, the CLI says so and keeps using the key.

`~/.orbitmap` can be relocated with `ORBITMAP_CONFIG_HOME`, or with `XDG_CONFIG_HOME` (as
`$XDG_CONFIG_HOME/orbitmap`, falling back to `~/.orbitmap` for reads while the new location is
empty). An explicit `ORBITMAP_CONFIG_HOME` is exclusive.

### Environment variables

Environment variables win over every config file.

| Variable | Meaning |
|---|---|
| `ORBITMAP_MODE` | `local` (or `files`), `postgres` or `cloud`, case-insensitive; any other value is refused (`UNSUPPORTED_MODE`) |
| `ORBITMAP_AREA` | Area slug or UUID |
| `ORBITMAP_WORKSPACE` | Files mode: the workspace directory |
| `ORBITMAP_WORKSPACE_ID` | Cloud: the workspace slug or UUID |
| `ORBITMAP_API_KEY` | Cloud: the agent API key (skips the profile lookup) |
| `ORBITMAP_AGENT` | The agent profile in `credentials.json`; in Postgres mode, the label recorded with each change |
| `ORBITMAP_API_URL` | Cloud: the API base URL |
| `ORBITMAP_DATABASE_URL` | Postgres: the connection URL (a secret); wins over `credentials.json` and is read by `init --postgres`. Must name the project's `database` |
| `ORBITMAP_ALLOW_DATABASE_MISMATCH` | Postgres: `1` lets `ORBITMAP_DATABASE_URL` use another address for the same database (a pooler, a tunnel) |
| `ORBITMAP_CONFIG_HOME` / `XDG_CONFIG_HOME` | Relocate `~/.orbitmap` |
| `ORBITMAP_YES` | `1` works like `--yes` |
| `ORBITMAP_NO_AREA_ECHO` | `1` silences the `[orbitmap] … → creates in area …` line on stderr |
| `ORBITMAP_NO_UPDATE_NOTIFIER` | `1` turns off the daily "newer CLI available" notice (also off when `CI` is set) |
| `CODEX_HOME` | Codex's own directory; the installer follows it (absolute paths only) |

### Resolution order

First match wins at every step; each field of `.orbitmap/config.json` resolves on its own, so a
subdirectory config that sets only `agent` does not hide an `area` set at the repository root.

- **Mode:** `--workspace` (means files) → `ORBITMAP_MODE` → the nearest `.orbitmap/config.json`
  that sets `mode` → a `.orbitmap/workspace.yml` or `.orbitmap/link.json` found walking up → `mode`
  in the global config → `cloud`.
- **Area:** `--area` → `ORBITMAP_AREA` → `.orbitmap/link.json` (`area`) → the nearest
  `.orbitmap/config.json` that sets `area` (a per-directory marker) → the current directory in the
  `areas` map (deepest mapping wins) → `default_area` in `workspace.yml` (files mode) → the global
  config `area` (deprecated, warns) → the only area of a files workspace with exactly one. No area
  is not an error by itself: only area-scoped writes need one (`AREA_CONTEXT_REQUIRED`).
- **Files workspace directory:** `--workspace` → `ORBITMAP_WORKSPACE` → `.orbitmap/link.json`
  (`workspace`) → the nearest `.orbitmap/workspace.yml` → the `.orbitmap/` directory of the nearest
  config that sets `mode: "local"`, when it is a workspace → `workspace_path` in the global config
  (absolute only; a relative one is ignored with a warning).
- **Database URL** (Postgres): `ORBITMAP_DATABASE_URL` → the `credentials.json` `databases` entry
  named by the nearest config that sets `database`.
- **API key** (cloud): `ORBITMAP_API_KEY` → the profile named by `ORBITMAP_AGENT` → the nearest
  config that sets `agent` → the global config `agent` → `"default"`.

### Authentication

- **Files:** none; access to the workspace directory is the only credential.
- **Postgres:** each person's own database login, from `ORBITMAP_DATABASE_URL` or
  `credentials.json`. The login is the identity; there are no API keys.
- **Cloud:** one API key per agent (`Authorization: Bearer`), created in the web app under
  Settings → Agents & API keys and stored under a profile in `credentials.json`. The area travels
  in the `X-Orbitmap-Area` header, and every request carries `X-Orbitmap-Cli-Version`.
