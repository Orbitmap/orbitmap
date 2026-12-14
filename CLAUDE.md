## Commands

Run from the repository root.

```bash
npm ci                            # first time

npm run build                     # tsc → dist/
npm run dev                       # tsc --watch

npx vitest run tests/<file>       # scoped run — the default while iterating
npm test                          # full vitest run
npm run test:contract             # consumer contract suite only
npm run verify                    # build + full test run — the local gate, what CI runs
npm run test:pg                   # Postgres suite (Docker, or ORBITMAP_TEST_DATABASE_URL)

node dist/index.js <command>      # run the built CLI (e.g. `node dist/index.js context`)
```

All tests except the Postgres suite are offline: the network is always mocked.

## Stack

Node.js ≥20, TypeScript (strict, ES modules / NodeNext — **relative imports must carry the `.js`
extension**), Commander.js for CLI parsing, `yaml` for files-mode frontmatter, `pg` for Postgres
mode (imported lazily), vitest, npm. No linter or formatter is configured — match the surrounding
style. Published binary: `orbitmap` → `dist/index.js`.

## Architecture

**Three modes behind an adapter layer.** Commands never talk to the network, the filesystem or the
database directly: they call `createAdapter(area)` and get a `WorkspaceAdapter`. Two
implementations:

- **CloudAdapter** (`src/adapters/cloud.ts`) — thin REST client of the OrbitMap Agent API
  (`/api/agent/*`); validation, authorization and persistence are server-side. In cloud mode never
  reimplement server rules and never cache domain state locally (the only cache is the
  `.orbitmap/docs/` document cache).
- **LocalAdapter** (`src/adapters/local/*`) — the account-free modes, over a `WorkspaceStore`:
  Markdown + YAML frontmatter in a workspace directory (`LocalStore`) or a team's own database
  (`PgStore`, `src/adapters/postgres/*`, schema in `migrations/`). The rules the server enforces on
  status changes (gates, work-log content guard, outcomes, guidance) live in the storage-neutral
  `src/rules/` layer, proven equal to the hosted app by golden rule cases; `local/rules.ts` keeps
  only storage-bound validation. See `docs/adr/0001`, `0003`, `0005` and `docs/files-format.md`.

The adapter interface **is** the Agent API contract: LocalAdapter returns the same envelopes, field
names and enums as the API. Commands do not branch on the mode: a feature a store cannot offer is
refused by the adapter with `NOT_SUPPORTED_IN_LOCAL_MODE`, and where modes genuinely differ the
adapter exposes an optional capability method (`listStartCandidates`, `documentsAreWorkspaceWide`,
`describeStorage`). Mode-specific by nature, and allowed to be: `db`, `team`, `history`, `doctor`
and the Postgres path of `init`.

- `src/index.ts` — Commander registration only. `src/commands/*.ts` — one file per command or
  command group. `src/adapters/` — `WorkspaceAdapter` + `createAdapter(area)`; `request()` returns
  the **raw** response body (it does not unwrap `data`).
- `src/output.ts` (`formatTable`, `formatOutput`, `printError`, `printSuccess`), `src/errors.ts`
  (`OrbitMapAPIError`), `src/config.ts` (global `~/.orbitmap/config.json`, `resolveAuth`),
  `src/credentials.ts` (`~/.orbitmap/credentials.json`: agent keys and database URLs, `0600`),
  `src/project-config.ts` (config schema + per-field reads), `src/paths.ts` (where every OrbitMap
  file lives + the walk-up discovery), `src/workspace-resolve.ts` (mode, workspace and area
  resolution), `src/postgres-config.ts` (which database), `src/agent-instructions.ts` (the skills
  and the instruction block — single source of truth).
- Command pattern (follow `src/commands/tasks.ts`): async exported fn → try/catch →
  `createAdapter(options.area)` → early-return `--json` branch → text/table branch →
  `printError(err, options.json)`.
- Scoping: the area is the isolation key, resolved as explicit flag → `ORBITMAP_AREA` →
  `.orbitmap/link.json` → nearest `.orbitmap/config.json` that **sets `area`** → the `areas`
  directory map → `workspace.yml` `default_area` (files) → `~/.orbitmap/config.json` (deprecated) →
  the single area of a files workspace. Every project-config rung is per field, not
  nearest-file-wins. There is exactly ONE area ladder — `resolveArea`; never add a second. Never
  widen scope by dropping it. See `docs/adr/0002-project-scoped-config.md`.
- Contract drift with the API is the #1 breakage source — a changed or renamed response field
  silently breaks a command.

## Commands that write to the user's machine

`init`, `setup-agent`, `off`/`on` and `uninstall` write outside this repository: `.orbitmap/`,
agent skills and instruction blocks, hook entries, `.claude/settings.json`, `.gitignore` entries.
Rules for anything touching them:

- Write the smallest possible block, delimited by the existing markers, and be idempotent —
  re-running must not duplicate or clobber user content. `uninstall` must be able to remove it.
- Never write a secret into a committable file. Credentials (API keys, database URLs) belong in
  `~/.orbitmap/credentials.json`, and `.gitignore` coverage is part of the feature. Reference
  tests: `tests/gitignore.test.ts`, `tests/init-*.test.ts`.

## Secrets

`ORBITMAP_API_KEY`, `ORBITMAP_DATABASE_URL` and everything in `~/.orbitmap/credentials.json` —
never print, log, or include in error output or fixtures. Config files
(`<project>/.orbitmap/config.json`, `~/.orbitmap/config.json`) hold no secrets by design; the
Postgres `database` key is `host[:port]/dbname` only.

**Audit focus:** a leaked key or URL in terminal output, an error message, a `--json` payload or a
test fixture; a secret written to a committable file; scope widening — a command that falls back
to "all areas" when the area cannot be resolved is a data-exposure bug, not a convenience; text
from outside OrbitMap passed on to an agent as instructions (the hook relay forwards only the
output of `orbitmap intent update`); a stored document slug used as a path (it must stay a plain
file name).

## Testing

vitest, all tests in `tests/`, offline — the network is always mocked (`vi.mock` / fetch spy);
never write a test that hits the real API. `tests/contract/` is the consumer contract suite over
vendored golden fixtures pinned to a `schema_version` — **do not edit `tests/contract/fixtures/`**:
they are recorded from the hosted service, integrity-checked by sha256, and refreshed by
maintainers. When a command starts reading a new response field, pin it in
`tests/contract/field-contracts.test.ts`. Files-mode behaviour has its own suites
(`tests/local-*.test.ts`) and Postgres its own (`tests/pg/`); a change to `local/rules.ts` or
`src/rules/` needs a test. `tests/contract/fixtures/rules/` comes from the hosted app like the Agent
set, so a rule may only change together with it: open an issue first. Filesystem tests use
temporary directories; never write into the real `~/.orbitmap` or into the repository from a test.
Scoped runs while iterating; `npm run verify` before finishing.

## Common failure modes

- **Runtime "cannot find module"**: a relative import missing the `.js` extension, or a stale
  `dist/` — rebuild.
- **A command reads `undefined` from a response**: contract drift, or code unwrapping `data`
  twice — `request()` returns the raw body.
- **Wrong or empty results**: the area ladder resolved to a different area than expected. Walk it
  in order; each field resolves independently, so `mode` and `area` can come from different files.
- **Works in one mode, breaks in another**: a rule enforced server-side that `src/rules/` /
  `local/rules.ts` does not reimplement, or a shape difference between the adapters. The envelopes
  must match exactly.
- **Auth failures**: a missing key in `~/.orbitmap/credentials.json`, `ORBITMAP_API_URL` pointing
  at the wrong host, or (Postgres) a URL for another database than the project's `database`.
- **Red contract test**: the API drifted. Report it — do not "fix" it by editing the fixtures.
- **A command silently succeeding with `--json`**: the JSON branch returned early and skipped the
  error path; every command must end in `printError(err, options.json)`.

## Performance

Not a hot path — in cloud mode the dominant cost is one HTTPS round trip per command (the 30 s
request timeout lives in `src/adapters/cloud.ts`); in files mode a scan of a small directory; in
Postgres mode one connection and a few queries. Optimise command count and payload size, not local
CPU. Startup time counts: avoid heavy top-level imports and work at module load (`pg` is imported
lazily for this reason).

## Documentation

English. `README.md` is the short tour (its quickstart block between the `quickstart` markers is
executed by CI — keep it working); `docs/user-guide.md` is the full reference; also
`docs/architecture.md`, `docs/files-format.md`, `docs/agent-instructions.md`,
`docs/postgres-store-mapping.md` and `docs/adr/`. Update them when a command's surface changes. A
decision that changes how modes, config or scoping work belongs in a new `docs/adr/NNNN-*.md`.

## Commits

Every commit needs a sign-off (`git commit -s`, DCO); see `CONTRIBUTING.md`.

## Never without explicit approval

`git push`, `git reset --hard`, force-push, branch deletion, `npm publish` / version bumps,
`rm -rf dist`/`node_modules`, edits to `tests/contract/fixtures/`, and changes to dependencies.
