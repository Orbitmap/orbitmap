# ADR 0004 — Files mode lays the workspace out as a browsable tree

**Status:** accepted, implemented
**Amends:** [ADR 0003](0003-rules-layer.md) decision 4 (where an item's work log lives).

## Context

A files workspace is plain Markdown in the user's repository, and people read it in an editor or
on GitHub. Up to local schema 2 the layout was flat by kind and area (`areas/<slug>/tasks/`,
`areas/<slug>/issues/`, root `issues/`, `intents/IN-x.md`, `logs/`): nothing inside an intent
showed its tasks, because the link lived only in each task's frontmatter. Browsability matters
for a format people read directly, and every later layout change migrates other people's
repositories.

## Decision

1. **Intents and missions are folders.** `intents/IN-x/` holds `IN-x.md`, its log `IN-x.log.md`,
   and the `tasks/` and `issues/` linked to the intent. `missions/MS-x/` holds `MS-x.md`,
   `MS-x.log.md`, and the `tasks/` and `issues/` pinned to the mission directly. Work with neither
   an intent nor a mission sits in `inbox/tasks/` and `inbox/issues/`. *Amended (schema 4):* an
   intent linked to a mission lives inside it, as `missions/MS-x/intents/IN-x/` (same contents); an
   intent with no mission stays in `intents/`.
   Linking or unlinking an intent moves its whole folder in one rename, and a task finds its
   intent's folder on disk (`LocalStore.intentDir`), so task files never record the mission.
   When a git merge leaves `IN-x.md` in two folders, a copy whose folder contradicts its own
   `mission` loses; among the rest the latest `mission_changed_at` wins (an intent field set, in
   milliseconds, on every link, unlink and move), so a merge undoes neither a link nor an unlink.
   With no stamp to tell them apart (records written before the field existed), the copy inside a
   mission wins over the loose one. The stamp is wall-clock time: a
   machine whose clock runs ahead can win a later two-copy merge it should lose. The losing copies stay on disk, unread:
   a task or issue present in both folders is read and listed from the chosen one only.
   A real folder (not a symlink) in the way of a link or unlink move that holds no file at all is
   removed first; one holding any file, or a symlink, stops the move with an error and stays as it is.
2. **Every record and log file is named by its number**: `TS-x.md`, `IS-x.md` + `IS-x.log.md`
   beside it, `IN-x.log.md`, `MS-x.log.md`. No `intent.md`, `log.md` or `README.md`; no titles in
   names, so a rename never moves a file.
3. **Area is a field.** Tasks, issues and vibes carry `area: <slug>`; vibes sit in root `vibes/`.
   `areas/<slug>/` keeps only `area.yml`.
4. **The store owns every path and every move.** `LocalStore.canonicalPath` maps a record to its
   path from its own frontmatter (`intent`, else `mission`, else inbox). `writeEntity` moves a file
   whose canonical path changed — an issue together with its log — under the workspace lock, and
   prunes the emptied `tasks/`/`issues/` folder. Every link, unlink, split and relocate already
   ends in `writeEntity`/`createEntity`, so folder and link do not drift through commands. (A crash
   between an intent's folder move and its record write, or a hand edit of `mission`, can leave the
   folder and the link apart; nothing is lost, and the next write of that intent re-aligns them.)
5. **Migration, legacy sweep, schema guard.** `LOCAL_SCHEMA_VERSION` is 4 (schema 3 introduced the
   tree; the v3 → v4 step moves each mission-linked intent folder into its mission). `migrate()`
   moves an older workspace into the tree on the first command, idempotently (a target left by an
   interrupted run wins; a work log whose two copies differ is concatenated, never dropped). The
   same step runs whenever a schema-2 place holds a file, because an older CLI, used by a teammate
   on the same repository, cannot be stopped from writing there. A CLI refuses a
   workspace whose schema is newer than it understands with `LOCAL_SCHEMA_TOO_NEW` (409).

## Alternatives rejected

- **Intents beside, not inside, mission folders** — the first choice (intents outlive missions and
  move between them, so each move carries a whole intent tree through git), reversed in schema 4:
  seeing a mission's intents inside it was worth the folder renames.
- **Requiring an intent or a mission on every task and issue.** A new product rule: files mode
  would refuse what the cloud accepts, and the skills create loose issues and small tasks.
- **Task numbers listed in the intent file.** Two sources of truth without transactions; drift on
  link, unlink, split and close.
- **The flat layout plus a generated per-intent view.** The view is a copy that goes stale.
- **`README.md` / `intent.md` / `log.md` names, or titles in folder names.** Ambiguous editor
  tabs; titles change and would move the tree.
- **Move logic in each entity module.** Several call sites to keep in sync; drift by omission.
- **Symlinked views.** Not portable to Windows, which the store supports.
- **Refusing to open a workspace with stray schema-2 files.** It would strand the current CLI on a
  file someone else's older CLI wrote.

## Consequences

- Git shows a link or unlink as a rename of the task's file.
- "Tasks in area X" is a walk of the tree with a frontmatter read per file; "tasks of intent X"
  reads one folder.
- A CLI from before the tree layout sees none of it; everyone sharing a files workspace should run
  a current CLI. What an older one writes is folded in by the next current CLI.
- The cloud and Postgres data models are unchanged; command results are unchanged (the files-mode
  rules replay and the files-mode suites pass with the same expected results).
