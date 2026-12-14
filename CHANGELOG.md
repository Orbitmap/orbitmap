# Changelog

## 1.0.0

The first release from the public repository, under Apache-2.0. Earlier versions were published
under MIT from a private repository.

### Added

- **Postgres mode** for teams: `orbitmap init --postgres` keeps a workspace in your own PostgreSQL
  (13 or newer), every person connecting with their own database login. New commands: `team`,
  `db`, `history`, `doctor`. Open source, no account.
- `orbitmap init --postgres` in a project with local files offers to move that work to Postgres, with
  its numbers, links and dates; `--import-files` does it without the question. The files stay
  unchanged. Cloud setup says that local files cannot be moved there and what to do instead.
- `orbitmap init` asks where the data should live — local files, your own Postgres or the OrbitMap
  cloud — and puts the storage you already use first. `--local`, `--postgres` and `--cloud` answer
  up front.
- Files mode lays the workspace out as a browsable tree; older workspaces move to it by themselves.

### Changed

- **Node.js 20 or newer** is required.
- A bare `orbitmap init` without a terminal (a script, CI, piped stdin) no longer assumes the
  cloud. It uses what the folder or the computer is already set up for and otherwise stops and
  asks for a flag. A script that pipes an API key passes `--cloud`:
  `printf '%s\n' "$KEY" | orbitmap init --cloud`. `--key`, `--token` and `ORBITMAP_API_KEY` in the
  environment still mean the cloud.
- `orbitmap init --cloud` no longer replaces the saved key of another agent with the same name: the
  new key gets its own profile name, such as `claude-2`.
- Files and Postgres mode refuse a new task or issue in a closed intent (`INTENT_CLOSED`), like the
  cloud.
- `dep add` and `dep remove` show the references you typed instead of UUIDs, and lists in error details are readable.
- Files and Postgres mode: completing or cancelling a mission takes the unfinished work out of it, to
  the mission named by `--move-to` or to the backlog, and leaves the finished items in place.
- Files and Postgres mode: `create --from-issue` links the issue to the new task and moves an open
  issue to `investigating`.
- Files mode: a `## Work Log` heading in a task description stays part of the description.
- Ctrl-C or Ctrl-D at a question of `orbitmap init` stops it (exit code 130). Before, it was taken as
  Enter and the setup ran to the end.
- Re-running `orbitmap init --local` in an existing files workspace keeps its area and directory
  mappings.
- In a folder that was never set up, commands say so and point at `orbitmap init` instead of
  asking for an API key.

### Removed

- `orbitmap login` and `orbitmap logout`. The CLI authenticates to the cloud with an
  agent API key (`orbitmap init --cloud`); a leftover OAuth section in
  `~/.orbitmap/credentials.json` is ignored.
- Deprecated aliases: `subtask` (use `split`), `task-edit-content` (use `task update`),
  `issue register --title`, `vibe log --content`, `idea add --content` (pass the text as the
  argument) and `orbit list --workspace` (use `--workspace-id`).

### Security

- Files mode: a document's stored slug must be a plain file name, a symbolic link in `docs/` is
  not read as a document, and a new document never replaces another document's file.
- The stale-CLI notice no longer echoes a database URL passed on the command line.
- The agent hook passes on only the instructions printed by `orbitmap intent update`.
