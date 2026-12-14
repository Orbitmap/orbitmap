# ADR 0001 — Local mode: storing domain state on disk

**Status:** accepted, implemented
**Amended by:** [ADR 0003](0003-rules-layer.md) — the domain rules moved into a storage-neutral
layer; [ADR 0004](0004-files-tree-layout.md) — the on-disk layout; [ADR 0005](0005-postgres-mode.md)
— the account-free adapter also runs on a Postgres store.
**Supersedes:** the earlier "thin client — never store domain state locally" rule.

## Context

Originally the CLI had exactly one job: turn a shell command into one REST call against the OrbitMap
Agent API. The architecture rule was blunt and useful — *the CLI holds no business logic; never
reimplement server rules; never add a local database or cache of domain state (the only cache is
the `.orbitmap/` doc cache)*. It kept the client honest: no divergent validation, no stale mirror of
the server's truth, one source of authority.

That rule also made an entire class of user impossible to serve:

- A solo developer who wants the OrbitMap working methodology (missions → intents → tasks, the
  logging discipline, `in_review` by default) but does not want an account, a network dependency, or
  their project's task list living on somebody else's server.
- Open-source adoption: the value of the CLI plus the agent skills should be testable with
  `npx orbitmap init` and nothing else.
- Offline and air-gapped work.

The methodology, not the hosting, is the product's core. Requiring a server to exercise it was an
accident of the implementation.

## Decision

**The CLI becomes dual-mode, and in local mode it does own domain state.**

1. A `WorkspaceAdapter` interface (`src/adapters/types.ts`) captures the whole storage surface. Its
   method signatures are copied 1:1 from the former `OrbitMapClient`, including the **raw API
   envelope return shapes**.
2. `createAdapter(area)` (`src/adapters/factory.ts`) resolves the mode per-project (`--workspace`
   flag → `ORBITMAP_MODE` → local auto-detect by walking up from cwd → config `mode`, default
   `cloud`) and returns either `CloudAdapter` — the old client, moved without behaviour change — or
   `LocalAdapter`.
3. `LocalAdapter` persists missions, intents, tasks, issues, ideas, vibes and documents as Markdown
   files with YAML frontmatter in a workspace directory (format in [files-format.md](../files-format.md)).
4. **The adapter interface is the Agent API contract.** LocalAdapter returns the same envelopes,
   field names, enums and error shapes as the API. Commands must never branch on the mode; features
   the local backend cannot provide are rejected *by the adapter* with `OrbitMapAPIError` code
   `NOT_SUPPORTED_IN_LOCAL_MODE`.
5. The domain rules the hosted server enforces are re-implemented, on purpose, in the CLI — enum
   validation, the intent-exclusive mission rule, single active mission,
   parent-done-with-open-subtasks, dependency cycles, uniqueness, and the `start`-next selection
   order. (They first lived in `src/adapters/local/rules.ts`; [ADR 0003](0003-rules-layer.md) moved
   the storage-neutral ones to `src/rules/`.)

The cloud rule survives, scoped down: **`CloudAdapter` is still a thin client and must stay one.**
The prohibition on caching domain state applies to cloud mode; it never applied to the files that
*are* the source of truth in local mode.

## Consequences

### Accepted costs

- **Duplicated domain logic.** Rules that live in the server now also live in `rules.ts`. They can
  drift. Mitigation: the rules are few, pure, individually unit-tested, and each carries the spec
  reference it implements. Anything not on that short list is deliberately absent locally rather
  than approximated.
- **A second thing to keep in contract shape.** A LocalAdapter response that drifts from the API
  envelope silently breaks a command in exactly the way provider drift does. Mitigation: the golden
  fixture suite in `tests/contract/` runs against both adapters, with a normaliser for values only a
  server can know (uuids, timestamps, random numbers); the fixtures themselves stay untouched.
- **A file format to version.** `workspace.yml` carries a `schema_version`; changing the on-disk
  shape means migrating real user data, which the API never required of us. The CLI migrates an
  older workspace automatically on first use and refuses a newer one (`LOCAL_SCHEMA_TOO_NEW`).
- **One runtime dependency added** (`yaml`) — user-editable frontmatter is not something to
  hand-parse.

### Gains

- No account, no network, no server for the whole methodology; `npx orbitmap init --local` →
  working task tracking in a git-committable directory.
- The workspace is plain Markdown: reviewable in a PR, greppable, portable.
- The contract-shape discipline would make a **local → cloud import** a data copy rather than a
  translation layer. Entity-number format, field names and enums already match; only server-assigned
  identities would need re-minting.
- Commands, output formatting and the agent skills are written once and are mode-agnostic. The
  skills reference CLI commands only — never the API, never the files.

### Scope

Deliberately unsupported in files mode: orbits; document sharing between areas and presigned
uploads; human team members beyond the implicit `me` / `local-agent`; and any sync or merge between
machines (users may sync the directory with git themselves — the CLI does not mediate conflicts).
Import/export between local and cloud is not part of this decision. (Document section-patching was
on this list at first; it works in files mode today.)

## Alternatives considered

- **Keep cloud-only.** Cheapest and safest, and it keeps the single-source-of-truth guarantee — but
  it leaves the open-source, offline and solo use cases unserved, which was the point of the work.
- **A local HTTP server that speaks `/api/agent/*`.** Perfect contract fidelity (the CLI would stay
  literally unchanged) at the cost of a process to start, a port to manage, and a second deployable
  to ship. Far too heavy for a single-user CLI.
- **SQLite instead of Markdown files.** Better for queries and atomicity, worse on every axis that
  motivated local mode: not human-readable, not diffable, not reviewable in a PR, not editable by
  the user when something goes wrong. The workspaces here are small; a directory scan is fast enough.
- **`if (mode === 'local')` branches inside the command modules.** No new abstraction, but the mode
  would leak into every command file, output formatting would fork, and the contract suite could not be reused
  as the local backend's oracle. Rejected in favour of the adapter seam (see D13 in
  `docs/architecture.md`).
- **A local mirror/cache of a cloud workspace.** Rejected outright: that *is* the thing the old rule
  forbade, and for good reason — it needs conflict resolution and creates two writers for one truth.
  Local mode is an alternative source of truth, not a copy of one.
