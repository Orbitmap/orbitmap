# OrbitMap CLI — Agent Instructions

OrbitMap teaches your agent in two layers:

1. **A thin always-on block** (about 20 lines) in your agent config (`CLAUDE.md`, `AGENTS.md`, …),
   so the agent always knows the project uses OrbitMap and knows the workflow skeleton.
2. **Deep, on-demand instructions**: six skills covering the whole command surface and the
   workflow (brainstorm, design, plan, execute, documents). Installed two ways depending on the
   agent.

Claude Code and Codex also get a **relay hook**: after a Bash call it runs
`orbitmap emit-instructions`, which lifts the `Instructions (…)` block that OrbitMap prints after a
status change and hands it to the agent as instructions rather than as tool output. It relays only
the output of a single plain `orbitmap intent update …` invocation, so text that another command
printed (a `cat` of a file, say) can never be passed off as OrbitMap guidance.

## Install (recommended)

Normally you do not run anything for this: **`orbitmap init` installs both layers as its last
step**, in cloud, local (files) and Postgres mode alike. It does not ask which agent you use: by default it installs
for **Claude Code and Codex together**, and for Cursor when Cursor is installed on the
machine, and it creates the config file when there is none.
`--agent <type>` installs for exactly one agent instead (any of the six types), `--no-skills`
opts out.

```bash
npx orbitmap init                  # Claude Code and Codex (+ Cursor when installed), no agent question
npx orbitmap init --agent claude   # one agent only
```

`setup-agent` performs the identical install standalone — use it to refresh the content after
upgrading the CLI, or to install one of the four agents outside the default pair:

```bash
npx orbitmap setup-agent                  # Claude Code and Codex (+ Cursor when installed), like init
npx orbitmap setup-agent --agent gemini   # one agent only
```

Gemini, Windsurf and generic are not in the default pair because they have no skill
ecosystem: installing them inlines ~86 KB of instructions into one file. They stay fully
supported through `--agent`. Cursor loads skills and joins the default install only
when Cursor is detected on the machine (`cursor` / `cursor-agent` on PATH, the Cursor
app, or Cursor's app-data folder — never `~/.cursor`, which OrbitMap itself creates). Otherwise
`--agent cursor` covers Cloud Agents (via Cursor's Sync Skills) and committing the skills to a
repository.

### Install scope

`--scope user` installs into the agent's personal configuration directory; `--scope project`
installs into the current directory. Both flags exist on `init` and on `setup-agent`, and mean
the same thing on both.

Because a user-scope install writes into your **home directory** — a real side effect outside the
project — the choice is never made silently:

- **Interactive** — both commands ask once, for every agent being installed (`Global (~/.claude
  and ~/.codex)` vs `Project (this dir)`), recommending global (Enter takes it); project is one
  keystroke away.
- **`--scope` given** — wins outright, never prompted over.
- **Scripted (no TTY)** — user scope, no prompt, no blocking; the output states the scope it used
  so a scripted run is never silent about having written to `~`.

| Agent | `--scope user` (default) | `--scope project` |
|-------|--------------------------|-------------------|
| **Claude Code** | `~/.claude/skills/<name>/SKILL.md` × 6 + the hook in `~/.claude/CLAUDE.md` | `./.claude/skills/<name>/SKILL.md` × 6 + the hook in `./CLAUDE.md` |
| **Codex** | `~/.codex/skills/<name>/SKILL.md` × 6 + the hook in `~/.codex/AGENTS.md` + the relay hook in `~/.codex/hooks.json` (all under `$CODEX_HOME` instead of `~/.codex` when that is set to an absolute path) | `./.agents/skills/<name>/SKILL.md` × 6 + the hook in `./AGENTS.md` + the relay hook in `./.codex/hooks.json` |
| **Cursor** | `~/.cursor/skills/<name>/SKILL.md` × 6 + the hook in `~/.cursor/rules/orbitmap.mdc` (`alwaysApply: true`); no relay hook | `./.cursor/skills/<name>/SKILL.md` × 6 + the hook in `./.cursor/rules/orbitmap.mdc`; an old OrbitMap block in `./.cursorrules` is removed |
| Gemini | `~/.gemini/GEMINI.md` | `./GEMINI.md` |
| Windsurf / generic | *no user-level location exists* — falls back to project scope, and says so | `./.windsurfrules`, `./AGENTS.md` |

User scope is the default because **skills do not traverse directories**: a project-level
`.claude/skills/` is invisible to a session started in a sibling or child repository, whereas
`CLAUDE.md` *is* inherited downwards. A project-scope install would hand every sub-directory a
block instructing it to load skills it cannot see, and one workspace often spans several area
directories, while one `init` covers only one of them. Codex has the same split: it reads skills
from `<repo>/.agents/skills/` in a project and from `~/.codex/skills/` (or `$CODEX_HOME/skills/`)
for the user, so each scope gets real skills.

Consequences, all deliberate:

- A **user-scope install leaves no skills in the project directory.** The one project file it
  writes is `.claude/settings.json`, where it allows `Bash(orbitmap *)` so Claude Code does not ask
  before every `orbitmap` command; `uninstall` removes that entry.
- A **project-scope hook carries an extra sentence** naming the scope and telling an agent that
  cannot load the skills to re-run `orbitmap setup-agent --scope user`. The hook never outlives
  the skills' visibility.
- **Codex needs one manual approval.** Codex never runs a freshly written hook until you trust it,
  so when Codex is on the machine the install prints "Codex: approve the OrbitMap hook once — run
  /hooks inside Codex and trust `orbitmap emit-instructions`." Claude Code needs nothing.

Writes into the home directory are idempotent: the marker block is replaced in place, the skill
files are rewritten byte-identically, and unrelated files in `~/.claude` (your own skills,
`settings.json`, your own memory text outside the markers) are never touched.

### Migrating off an older project-scope install

If a directory has skills in **both** `./.claude/skills/` and `~/.claude/skills/`, the project
copy silently wins in that directory, so upgrading the CLI would refresh only the copy that is not
being read.

A user-scope install detects this and says so, naming the exact paths:

- **Interactive** — it offers to remove the project-level copy, defaulting to yes.
- **Non-interactive** — it removes nothing (a CI run must not delete files the repo may have
  committed) and prints the command to do it deliberately:

```bash
npx orbitmap setup-agent --scope user --clean-project
```

Cleanup only ever touches what this CLI wrote: the six OrbitMap skill directories by name, and
its own `<!-- ORBITMAP_START/END -->` block. Your own skills in `.claude/skills/`, your
`settings.json`, and any text outside the markers in `CLAUDE.md` all survive. The config file is
deleted only if our block was its entire content; `.claude/` directories are pruned only while
already empty. `init` never deletes anything on its own initiative — it only reports and asks.

What it does, per agent type:

| Agent | Thin hook | Deep instructions |
|-------|-----------|-------------------|
| **Claude Code / Codex / Cursor** | written to `CLAUDE.md` (Claude Code), `AGENTS.md` (Codex) or `.cursor/rules/orbitmap.mdc` (Cursor), between `<!-- ORBITMAP_START/END -->` markers | installed as six loaded-on-demand skills — `orbitmap` (core), `orbitmap-execute`, `orbitmap-plan`, `orbitmap-brainstorm`, `orbitmap-design`, `orbitmap-docs` — **zero per-turn context cost**, at both scopes |
| Gemini / Windsurf / generic | — | full markdown block (hook + all six skill bodies concatenated) inlined into the agent's config file |

A Codex install that inlined all six bodies into `~/.codex/AGENTS.md` carries around 86 KB of
markdown in every turn. Re-running the install at user scope
(a plain `orbitmap setup-agent`) replaces that block in place with the thin hook and writes the
real skill files, so the shrink needs no manual cleanup.

Re-running the command updates the block in place (it never duplicates) — and so does re-running
`init`: identical input leaves the tree byte-identical whether the file was created by `init` or
by `setup-agent`.

### Mode-agnostic by design

The instructions reference **CLI commands only** — never the API, never the workspace files. The
same content therefore drives an agent whether the data lives in local Markdown files, in a
team's Postgres database or in the OrbitMap cloud, and agents are told explicitly never to edit
files inside an OrbitMap workspace directly.

What the skills say about the modes is deliberately small, because the CLI answers the rest:

- **Refusals.** `NOT_SUPPORTED_IN_LOCAL_MODE` is the one code for "this mode does not offer it" (orbits
  outside the cloud; per-agent document visibility, presigned uploads); the skill tells the agent not
  to retry. Files mode also refuses document scope and sharing (`doc-import --scope`, `doc-share`);
  Postgres supports both and keeps a document version history.
- **Someone else holds the task.** `TASK_NOT_OWNED` / `REASSIGN_CONFIRMATION_REQUIRED` mean another
  agent holds it (in a Postgres team workspace, a teammate): the skill tells the agent to ask the
  user and take the task over only on their yes. At a terminal `start` asks the person itself (and
  `--yes` does not answer for them); `assign … --confirm-reassign` is the explicit form.
- Postgres workspaces have no agents: new tasks are unassigned, and `start` claims them.

## Single source of truth

All of this text lives in exactly one place: [`src/agent-instructions.ts`](../src/agent-instructions.ts).
It exports both thin hooks (`THIN_HOOK_SKILLS` for the agents that load skills, `THIN_HOOK_GENERIC`
for the ones that get the inlined fallback), the six skill definitions (`SKILLS` — frontmatter,
body and any reference files each, used both for the installed `SKILL.md` files and for the
concatenated fallback), and the assembly helpers (`buildSkillsBlock`, `buildGenericBlock`).
There is no copy-pasted instruction block —
this document intentionally does **not** re-embed it. To change agent guidance, edit that module;
`setup-agent` and the parity tests pick it up automatically.

## For agents without `setup-agent`

If you can't run the CLI, paste the thin hook into your agent's system prompt: the skills variant
(`THIN_HOOK_SKILLS`) if the agent loads skills from a directory of `SKILL.md` files, the generic
variant (`THIN_HOOK_GENERIC`) plus the inlined bodies if it does not. The simplest path is to run
`npx orbitmap setup-agent --agent generic` once and copy the generated block out of `AGENTS.md`.
