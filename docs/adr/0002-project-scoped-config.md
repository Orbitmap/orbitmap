# ADR 0002 — Project-scoped config, profile-based credentials

**Status:** accepted, implemented
**Amended by:** [ADR 0005](0005-postgres-mode.md) — a third `mode`, `postgres`, with a non-secret
`database` key resolved against `credentials.json`.
**Supersedes:** the single machine-wide config file that held `mode`, `workspace_path`, `area` and
the API key for every project, and the files-mode `init` step that wrote the global `area`.
**Breaking:** yes, for installs that relied on the machine-wide file — see [Consequences](#consequences).

## Context

`~/.orbitmap/config.json` was a single, machine-wide file holding `api_url`, `api_key`, `area` and
a legacy `project_id`. `orbitmap init` wrote to it unconditionally — there was no flag to opt out
and no project-scoped alternative.

That is too narrow by construction. In OrbitMap one user has many agents, and an agent serves one
project; the API key is de facto per-project, not per-machine. The `area` is project data by
definition — it names *which* area this codebase's tasks live in — yet it was stored as if it were
a user preference.

The bug that exposed this: a files-mode `init` in one repository wrote its `area` into the global
config as a "first-run convenience". From then on, every cloud command in *every other project* on
the machine that did not pass `--area` resolved to that area and got `AREA_CONTEXT_REQUIRED` or a
404 against an area it had no business touching — including commands with no notion of "which repo
am I in" at all, like `orbitmap areas`.

A second problem in the same file: `loadConfig()` was a bare `JSON.parse` with no validation and no
`schema_version`, so a stale `api_url` could survive a default-host change indefinitely, because it
was checked before the built-in default.

Underneath both bugs is one root cause: files mode already had a project-scoped mechanism
(`<project>/.orbitmap/link.json`, `workspace.yml`'s `default_area`, the walk-up discovery that keeps
one project's choice out of another's). Cloud mode had nowhere of its own to keep a project's
`area`, so it fell back to the one global file every project shared.

## Decision

### 1. Config is project-scoped by default; identity is separate from credential

`orbitmap init` writes `<cwd>/.orbitmap/config.json` by default. A `--global` flag (modelled on
`git config --global`) opts into the machine-wide `~/.orbitmap/config.json` for a deliberate shared
default.

```jsonc
// <project>/.orbitmap/config.json — committable, no secrets
{
  "schema_version": 1,
  "mode": "cloud",
  "agent": "web-agent",
  "workspace": "acme",
  "areas": { ".": "web" }
}
```

The project says **which agent to use**; the agent's key is a machine-local secret that belongs to
whoever runs the CLI, not to the repository. So the project config never holds an API key — it
holds an `agent` **profile name**, resolved against:

```jsonc
// ~/.orbitmap/credentials.json — mode 0600, never committed, never leaves the machine
{
  "agents": {
    "web-agent": { "api_key": "orbitmap_…" },
    "cli-agent": { "api_key": "orbitmap_…" }
  }
}
```

Model: `aws` (`AWS_PROFILE` + `~/.aws/credentials`) and `git-credential` — the thing that says
*what* you are acting as travels with the project; the thing that proves *who* you are stays on the
machine and is looked up by name. Credential storage lives in `src/credentials.ts`.

Payoff: every project gets its own agent; `.orbitmap/config.json` can be committed safely — the
team gets area pinning for free, and each member plugs in their own agent's key locally. The
"someone committed a secret" failure mode disappears because there is nothing secret in the file
to commit. `init` also writes the `.gitignore` entries for the machine-local files instead of only
warning about their absence.

### 2. Per-field layering, not whole-file precedence

Each field is resolved independently (the `npm` / `git config` model). Every rung that reads
`.orbitmap/config.json` means **the nearest file that actually sets this field**; the walk keeps
going while the field is absent:

- **mode**: `--workspace` flag → `ORBITMAP_MODE` → nearest `.orbitmap/config.json` that sets
  `mode` → `.orbitmap/workspace.yml` / `link.json` auto-detect → global config `mode` (default
  `cloud`). See `resolveMode` in `src/workspace-resolve.ts`.
- **area**: `--area` → `ORBITMAP_AREA` → `.orbitmap/link.json` → nearest `.orbitmap/config.json`
  that sets `area` → (files mode) `workspace.yml` `default_area` → global config `area`
  (deprecated) → (files mode) single-area auto-select. See `resolveArea` in
  `src/workspace-resolve.ts` and `createLocalContext` in `src/adapters/local/context.ts`.
- **agent** / API key: `ORBITMAP_API_KEY` (bypasses the profile lookup) → otherwise resolve an
  agent name (`ORBITMAP_AGENT` → nearest `.orbitmap/config.json` that sets `agent` → global config
  `agent` → `"default"`) and look its key up in `credentials.json`. See `resolveAuth` in
  `src/config.ts`.
- **workspace directory** (files mode): `--workspace` → `ORBITMAP_WORKSPACE` → `.orbitmap/link.json`
  → nearest `.orbitmap/workspace.yml` → the `.orbitmap/` directory of the nearest config that sets
  `mode: "local"`, when it is itself a workspace → global config `workspace_path`. See
  `resolveWorkspacePath` and §6.

The monorepo case is what forces this. Root `.orbitmap/config.json` =
`{"mode": "local", "area": "platform"}`, package `packages/api/.orbitmap/config.json` =
`{"agent": "api-agent"}`. With "nearest file wins as a unit", running from `packages/api` would
resolve mode `cloud` (the global default) and no area at all — the root's settings vanish the
moment a package adds a config of its own. Per-field, the package overrides `agent` and inherits
the rest.

Each field walks the directory chain separately. This is not a hot path (one command = one HTTPS
round trip, or a small directory scan); a handful of `existsSync` calls per rung is not measurable
next to that.

### 3. Exactly one implementation of the walk-up, and one of each ladder

The discovery — walk up, collect every `.orbitmap/config.json`, hand them to a per-field reader —
lives in `src/paths.ts` (`findProjectConfigFiles`, `resolveProjectField`). `src/config.ts` and
`src/project-config.ts` layer field parsing on top, and `src/workspace-resolve.ts` calls that.
Nothing reimplements it, and the filename and directory constants exist once.

Two rules keep the *global* config out of a project walk-up:

- **Any candidate whose path equals a global config path is skipped**, wherever the global config
  lives — which also covers `ORBITMAP_CONFIG_HOME` / `XDG_CONFIG_HOME` relocating it into the
  middle of the walk.
- **The walk stops at `$HOME`**, compared canonically (`realpathSync.native`, case-folded on
  Windows) rather than as raw strings. A plain string compare normalises neither symlinks nor
  Windows case, and would walk past home and return the global config as if it were an explicit
  project setting.

Likewise there is exactly one **area** ladder, `resolveArea`. `resolveAuth` resolves credentials
only, and the adapter factory hands the area it resolved to the adapter rather than letting it
re-derive one.

The mode ladder puts the project config **above** the files-mode auto-detect on purpose: a project
that explicitly declares `mode: "cloud"` must win over a stray `link.json` / `workspace.yml` in the
same directory.

### 4. `resolveMode` needs an explicit `mode` field

`link.json`'s mere *presence* forces files mode — it cannot double as "declare cloud mode" for a
project that wants to opt out of auto-detection. `.orbitmap/config.json`'s `mode` field can say
`"cloud"` out loud. A `mode` value this CLI does not know is refused with `UNSUPPORTED_MODE`, never
read as `cloud`.

### 5. `.gitignore` gets scoped entries, not a blanket `.orbitmap/`

A single `.orbitmap/` line would also hide the committable `config.json` in the same directory.
`ensureGitignore()` (`src/doc-cache.ts`) writes `.orbitmap/docs/` and `.orbitmap/link.json` (both
machine-local: the doc cache and the external-workspace pointer), and returns the entries it
actually wrote, so a caller cannot announce an edit that a re-run did not make.

`init` detects a pre-existing blanket entry and prints a note rather than silently leaving the
config file untracked. "Blanket" covers the shapes git treats the same way — `.orbitmap`,
`.orbitmap/`, `.orbitmap/*`, `**/.orbitmap/` and their leading-slash variants — with trailing
whitespace and comments stripped first; an explicit `!.orbitmap/config.json` negation suppresses
the note.

### 6. A project config that only says `mode: "local"` has to be usable

`workspace_path` is global-only by design, so a committed `{"mode": "local"}` needs a workspace
directory of its own: the `.orbitmap/` directory holding the config file that declared files mode,
when that directory is itself a workspace (`workspace.yml` present). It anchors on the file that
made the project local rather than on the current directory.

The global `workspace_path` must be **absolute**. A relative value would mean a different directory
in every project — the same cross-project leak this ADR removes from `area` — so it is ignored with
a one-time warning naming it. `--workspace` and `ORBITMAP_WORKSPACE` remain the per-invocation
overrides.

### 7. `schema_version` is the migration gate, and a save never destroys data

Both save functions stamp `CURRENT_SCHEMA_VERSION` into every file they write, and `loadConfig()`
skips the migration for a file already carrying it.

Both save functions also **merge into what is already on disk** rather than replacing it. The
config interface lists the fields the CLI *understands*, not the set of keys a file may hold;
writing back only the recognised subset would destroy a key from a newer version or a hand-written
note. It matters just as much for the project file: a repository commits `.orbitmap/config.json`
with `mode: "local"`, a teammate runs `orbitmap init --key …`, and a replace would drop `mode` and
propagate the loss through git. The one key deliberately removed on every write is `api_key`. The
write is temp-file-plus-rename, so two CLI processes racing cannot leave a half-written file.

### 8. Related hygiene

- `loadConfig()` validates the parsed shape field by field instead of casting.
- The legacy `project_id` fallback (`config.project_id`, `ORBITMAP_PROJECT_ID`) is not read: it
  had the same wrong-project leak as the global `area`.
- The deprecation warning for the global `area` fires from the rung itself (when `resolveArea`
  actually uses it), not on every config load, so it does not nag users whose global `area` is
  already shadowed.
- `init` never prints an API key.
- `~/.orbitmap` is resolved through a function, not a constant captured at import, and can be
  relocated: `ORBITMAP_CONFIG_HOME` (exclusive) or `XDG_CONFIG_HOME` (as `$XDG_CONFIG_HOME/orbitmap`;
  reads fall back to `~/.orbitmap` while the new location is empty).
- **`api_url` is not part of the config file schema.** The built-in URL is the default;
  `ORBITMAP_API_URL` is an env-only override for the cases that need another host per invocation.
  An env var has to be set fresh to take effect, so it cannot silently outlive a default-host
  change the way a persisted value did.

### 9. One workspace = one directory = one `.orbitmap`; nesting only on request

`.orbitmap/config.json` is workspace-first: it records the `workspace` this tree belongs to plus an
`areas` directory map, and the workspace directory is the one place its documents are cached
(exactly one copy, in `<workspace>/.orbitmap/docs/`). That only holds if "where is my workspace" has
one answer.

**Identity is not location.** Two different questions, two different files:

| Question | Field | File | Committable |
|---|---|---|---|
| *Which* workspace is this? | `workspace` | `.orbitmap/config.json` | yes |
| *Where* is that workspace's directory? (docs, `.gitignore`) | `workspace` | `.orbitmap/link.json` | no — machine-specific path |

An area directory outside the workspace tree carries **both**: the slug, because it has no root
config to inherit it from, and a back-pointer to the root, because walking up from it leads
nowhere. Without the back-pointer that directory would keep a second copy of the workspace's
documents.

A config that pins an `area` is a *marker*, never a root. A root is what maps `areas` — or names a
`workspace` without claiming to be an area.

**Reading never searches.** `findProjectOrbitMapDir` follows a back-pointer if there is one,
otherwise stops at the **first** ancestor that declares a workspace. Taking the furthest one would
pool two side-by-side workspaces' documents into a third one above them.

**Writing asks instead of silently creating the layout.** `init` declines to extend a foreign
workspace root and will not quietly found a rival root inside (or above) one. Nesting is
**permitted with explicit consent**: a workspace checked out inside an umbrella directory that
happens to be one is a real layout, and the resolver handles it (innermost wins). It costs a typed
`yes` interactively and `--allow-nested` in a script, where the default is to stop with a non-zero
exit and write nothing.

Both directions are checked. The downward scan is bounded to the subdirectories `init` already
inspects for areas, two levels deep — never a walk of a disk. The two directions are deliberately
**not** symmetric about the *same* workspace: running `init` inside a tree that already belongs to
the workspace being set up is the incremental flow (the existing root is adopted and only an area
marker is written), while a root below would be a second root for one workspace, and so a conflict
whichever workspace it names.

**One containment helper.** `isWithin` (`src/workspace-resolve.ts`) is used by both sides; it
case-folds on Windows and compares drives correctly.

## Migration

On the first `loadConfig()` call — the first command of any kind, not only `init`:

- A global config `api_key` is moved into `credentials.json` under the **`"default"`** agent
  profile and deleted from `config.json`, so the agent ladder ("no agent named anywhere → use
  `"default"`") picks it up with no user action. When `ORBITMAP_CONFIG_HOME` / `XDG_CONFIG_HOME`
  moved the written file elsewhere, the legacy file the key was read from is rewritten without it
  too. **If the write fails** (read-only `$HOME`, a `credentials.json` owned by another user, a full
  disk) the CLI says so and uses the key still in the config file for that run, rather than locking
  the user out.
- A global config `area` is still read, with a deprecation warning once per process: move it to the
  `.orbitmap/config.json` of the project it belongs to.
- An old `api_url` is ignored.

## Consequences

### Accepted costs

- **Per-field resolution walks the directory chain once per field.** §2 explains why the
  alternative is worse and why the cost does not matter on this path.
- **A relative global `workspace_path` stops working** (§6). It was already ill-defined.
- **Breaking for scripted `init` that assumed a global write.** A scripted cloud `init` run from a
  project directory writes `.orbitmap/config.json` there. A CI step that runs `init` once and
  expects every later checkout to inherit it needs `--global`, or `init` per checkout.
- **Two places a key can come from** (`credentials.json` profiles and `ORBITMAP_API_KEY`). `agent`
  defaults to `"default"` when nothing more specific is configured, so a single-agent user never has
  to think about profile names.
- **The area ladder has a project-config rung** between `link.json` and the global config. Code
  that branches on the area source needs to know it exists.

### Gains

- A files-mode `init` corrupting cloud area resolution for unrelated projects is structurally
  impossible: no code path writes an `area` to a file two projects both read, except `--global`,
  which is opt-in and named for what it does.
- `.orbitmap/config.json` is safe to commit: a team shares `mode`, `agent` name, `workspace` and
  the area map through version control, and each member supplies their own key locally.
- A stale `api_url` can no longer silently survive a default-host change.

## Alternatives considered

- **Whole-file precedence** (the nearest `.orbitmap/config.json` wins as a unit). Simpler in
  isolation, but it discards a parent config the moment a subdirectory adds one of its own (the
  monorepo example in §2), and loses a machine-wide default `agent` for a project that only wanted
  to pin its `area`.
- **One API key per project, stored in the project config** (and the file gitignored). Reproduces
  the failure mode this ADR removes: a secret-bearing file one `git add -A` away from a commit.
- **An `orbitmap profile` command to manage `credentials.json`.** Out of scope: `init` covers the
  write path end to end (validate → save agent profile → save project config).
- **Keep `api_url` configurable in the file, validated against an allowlist.** A second thing to
  keep in sync with the default host. Dropping the field removes the bug class instead of
  narrowing it.
