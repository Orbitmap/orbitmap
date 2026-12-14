# ADR 0003 — A storage-neutral rules layer, proven equal to the app by golden cases

**Status:** accepted, implemented
**Supersedes:** [ADR 0001](0001-local-mode.md) decision 5 (domain rules re-implemented in
`src/adapters/local/rules.ts`) for the status gates, the work-log content guard, the outcomes
checks and the post-transition guidance. Storage-bound validation (enums, uniqueness, counters,
dependency cycles) stays in `local/rules.ts`. It also lifts the original files-mode exclusion of
work logs on intents, missions and issues, of `doc-patch`, and of the server's refusals.

## Context

ADR 0001 accepted that files mode re-implements server rules and named the cost: drift. Two
things made the cost real. Files mode refused the commands the bundled skills use on every
intent status change (`orbitmap log IN-…`, `--log` on status changes, `doc-patch`), so a files
user could not follow OrbitMap's own workflow. And the rules it did have lived inside the files
adapter, with no check that they matched the app: a status change the cloud refuses could pass
on files, and an agent got none of the guidance the cloud hands back after a status change.

A second account-free storage was planned (a team's own Postgres, [ADR 0005](0005-postgres-mode.md)).
Rules inside the files adapter would have become a third copy.

## Decision

1. **A rules layer in `src/rules/`, above storage.** It ports the app's status gates
   (`INTENT_STATUS_LOG_REQUIRED`, `INTENT_CLOSE_OPEN_ITEMS` with
   `close_with_open_items=relocate|cancel|force`, `INTENT_OUTCOMES_REQUIRED`,
   `INTENT_OUTCOMES_UNVERIFIED`, `MISSION_STATUS_LOG_REQUIRED`, the single active mission, the
   issue and idea status maps), the work-log content guard (too short, transition line,
   duplicate), the outcomes-list parser, the guidance texts returned after status changes and
   refusals, and the `status_change` / `outcomes_change` entries the server writes itself.
   `assertParentCompletable` moved in from the files adapter.
2. **Rules read through `RulesReader`, never through storage.** The layer asks a storage-neutral
   interface for an intent with its tasks and issues, a mission with its intents, an item's log
   entries and a task's work log. It never imports from `src/adapters/` (a test guards the
   boundary). Files mode implements `RulesReader` (`src/adapters/local/rules-reader.ts`) and only
   reads and writes around it. The Postgres store implements the same interface and reuses the
   layer unchanged.
3. **Parity is proven, not promised.** The hosted app generates golden rule cases from its own
   test suite, with their own manifest and `schema_version`. Each case is a storage-neutral state
   plus one request, and the verdict the real endpoint gave: the refusal code, or the guidance text
   and the authored log entries. The CLI vendors them into `tests/contract/fixtures/rules/` (a
   maintainer refreshes them; the version is pinned as `RULES_SCHEMA_VERSION` in
   `tests/contract/fixtures.ts`) and replays every case end to end on a fresh files workspace,
   through the `LocalAdapter` methods the commands call. A change to a rule in the app fails the
   CLI suite on the next fixture refresh; the fixture integrity test fails on a stale or
   hand-edited fixture. (A second, in-memory replay against the rules layer alone was dropped: the
   end-to-end replay covers the same verdicts through the real code path.)
   *Amended by [ADR 0005](0005-postgres-mode.md):* Postgres mode replays the same cases on
   `PgStore`.
4. **Per-item log files, additive.** Intents, missions and issues keep their work log in
   `logs/<DISPLAY-NUMBER>.md`, one append-only file per item, created on the first entry, in the
   existing `### <iso> · <type> · <author>` format, written under the workspace lock. Tasks keep
   their `## Work Log` section. Nothing existing changes, so there is no migration: a workspace
   written by an older CLI opens unchanged, and an older CLI ignores the log files (it does not
   lose them, but its own status changes write no logs there).
   *Amended by [ADR 0004](0004-files-tree-layout.md):* since local schema 3 the log sits beside
   its record as `<DISPLAY-NUMBER>.log.md` and `logs/` is migrated away.
5. **Guidance goes in the same field as the cloud.** The texts are returned in the top-level
   `instructions` block of the response, byte-identical to the app's except for the fragments
   listed in `CLOUD_ONLY_FRAGMENTS` (`src/rules/guidance.ts`), which are replaced by their
   files-mode wording.
6. **Files mode gains the commands the skills use.** `orbitmap log` on IN/MS/IS, `--log` on
   `intent update` and `mission update/status`, log metadata (`--meta`) stored instead of dropped,
   `doc-patch` (a port of the app's section parser, honouring `base_version` against the
   document's `version` counter), and `close_with_open_items`. Orbits, document sharing and
   visibility, presigned uploads and `doc-import --scope` stay refused with
   `NOT_SUPPORTED_IN_LOCAL_MODE`; the released skills do not use them.

### Declared differences

Each is an entry in the replay suite with a reason, so a difference is reviewable and cannot grow
silently.

- **Transition-line wording.** The app's refusal says the transition line is one "which the server
  writes itself"; files mode says it "is written automatically" (no server to name).
- **Actor name.** Authored entries name the implicit local agent (`local-agent`), not the app's
  agent.
- **No demo in files mode.** A files workspace seeds no demo workspace, so `demo_mission` is never
  emitted and a workspace with no work gets `first_intent`.
- **Cloud-only fragments in guidance.** Today one: the "orbit" in the list of containers a subtask
  split is retired for.

## Alternatives rejected

- **A `## Work Log` section inside intent, mission and issue files.** The intent body is the
  outcome with free headings, so the boundary is fragile, and an older CLI would treat the log as
  outcome text and could drop it on `intent update --outcome`.
- **Moving task logs to separate files too.** Needs a migration of existing workspaces, the risk
  that "an existing workspace keeps working" guards against.
- **Exporting guidance texts from the app build.** The conditions still need porting, and the
  open-source CLI would depend on an app artifact.
- **A manual port without parity tests.** Equality of refusals could not be shown.
- **Rules inside the files adapter.** A third copy would appear with the Postgres store.
- **Gaps first, rules later.** Files mode would temporarily allow what the cloud refuses, and the
  new commands would be rewired afterwards.
- **Vertical slices per skill.** The rules layer would grow piecemeal and be hard to test as one
  unit.
- **A walkthrough alone as proof that every skill runs.** It misses skill commands the script does
  not call; a static check over the skill texts covers them.

## Consequences

- **Drift is now detectable.** The duplicated logic ADR 0001 accepted still exists, but a change to
  a rule in the app regenerates goldens that the CLI must pass. The cost moves to a ritual on the
  maintainers' side: change the rule in the app, regenerate its golden cases, re-vendor them into
  the CLI, bump the rules `schema_version`.
- **Two contract sets, two versions.** `RULES_SCHEMA_VERSION` is independent of the Agent set's
  `PINNED_SCHEMA_VERSION`.
- **Adapters get thinner.** Both adapters answer the same status change with the same refusals;
  the files adapter keeps only storage.
- **Older CLI on a newer workspace** ignores the `logs/` files; accepted. (Since ADR 0004 an
  older CLI does not see the tree at all; see the legacy sweep there.)
