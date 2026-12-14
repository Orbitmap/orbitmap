// Single source of truth for all OrbitMap agent-facing instruction text.
//
// THIS FILE IS THE CANONICAL HOME of the skills. `orbitmap init` installs them; the
// copies under `~/.claude/skills/`, `~/.codex/skills/` (or a project's `.claude/skills/`)
// are INSTALLS, not sources. Edit here, then re-install — never the other way around.
//
// Two layers:
//   1. THIN_HOOK      — always-on, injected into CLAUDE.md / AGENTS.md (~10 lines).
//                       Guarantees the agent always knows the
//                       project uses OrbitMap and knows the workflow skeleton.
//   2. The skills — the deep, on-demand layer: the four gates of the
//                       product-building flow plus the entry point and docs:
//                         orbitmap            — entry point: object model, context,
//                                               command map
//                         orbitmap-brainstorm — gate 1: idea → agreed outcome
//                         orbitmap-design     — gate 2: outcome → design doc
//                         orbitmap-plan       — gate 3: design → executable tasks
//                                               (+ general planning entities)
//                         orbitmap-execute    — gate 4: execution, two flows. Flow A
//                                               ("execute IN-x") orchestrates a whole
//                                               intent: parallel workers in dependency
//                                               waves, baseline + impact test gates, a
//                                               goal-based fix loop, ending in_review on
//                                               an intent branch. Flow B ("work on
//                                               TS-x") runs one task inline. Ships a
//                                               reference file, references/
//                                               worker-contract.md, that dispatched
//                                               workers read INSTEAD of the skill
//                                               (see SkillDef.references).
//                         orbitmap-docs       — documents
//                       Shipped two ways, chosen by what the agent CAN DO, never by its
//                       name (see AgentDef.skillsDirName in commands/setup-agent.ts):
//                         - skills-capable agents (Claude Code, Codex and Cursor): one
//                                       `<skills dir>/<name>/SKILL.md` per skill, plus
//                                       any `references/*` files, loaded on demand (zero
//                                       per-turn context cost).
//                         - agents with no skill ecosystem: all skill BODIES concatenated
//                                       into the agent config file, because there is
//                                       nothing on-demand to lean on. Reference files are
//                                       not inlined: without subagent dispatch, Flow A
//                                       runs serially and the worker contract folds into
//                                       the executor's own rules.

import { createRequire } from 'node:module';

/**
 * The version of this CLI, read from package.json exactly the way `--version` does in
 * `src/index.ts`: `../package.json` resolves to the repo root from both `src/` and
 * `dist/`, and npm always ships package.json in the tarball.
 */
export const CLI_VERSION = (
  createRequire(import.meta.url)('../package.json') as { version: string }
).version;

/**
 * Stable prefix of the start marker, shared by every generation of installed block.
 *
 * In-place rewrite logic MUST match on this prefix (never on the full
 * {@link MARKER_START}): pre-versioning installs wrote `<!-- ORBITMAP_START -->` with no
 * version stamp, and a refresh has to find and upgrade those too.
 */
export const MARKER_START_PREFIX = '<!-- ORBITMAP_START';

/**
 * The start marker as written by THIS binary. Carries the CLI version so drift between
 * an installed block and the shipped instructions is detectable.
 */
export const MARKER_START = `${MARKER_START_PREFIX} v${CLI_VERSION} -->`;

/** Unversioned deliberately — the version lives only in the START marker. */
export const MARKER_END = '<!-- ORBITMAP_END -->';

/**
 * Read the version stamp out of an installed instruction block.
 *
 * Returns the version string (`"0.4.6"`) when the start marker carries one, `null` for a
 * pre-versioning `<!-- ORBITMAP_START -->` marker, and `undefined` when `content` holds
 * no OrbitMap block at all.
 */
export function parseInstalledMarkerVersion(content: string): string | null | undefined {
  const match = content.match(/<!-- ORBITMAP_START(?:\s+v(\S+?))?\s*-->/);
  if (!match) return undefined;
  return match[1] ?? null;
}

/** The core skill name (entry point). Kept for backwards compatibility. */
export const SKILL_NAME = 'orbitmap';

// ── Shared section: SESSION FOCUS ──────────────────────────────────────────────
//
// LOCKED COPY (soft cap, transient references, file-as-optimization). Consumed verbatim —
// do not paraphrase it away. The full section ships ONCE, inside the core `orbitmap`
// skill body; every other gate body carries a compact ensure rule that points here.
//
// Session focus is CLIENT-SIDE state only — nothing on the wire narrows a list to an
// intent on the agent's behalf. Every task query the skills emit still carries `--intent`
// explicitly; the locked copy below restates that rule ("Never narrow silently").
export const SESSION_FOCUS_SECTION = `## Session focus

SESSION FOCUS — Ensure, don't call. A session focus file ({mission, intents (≤3 typical —
a SOFT cap: focus holds what the session is actively advancing), areas, agent_id,
matched_at, read, mode}) lives in your session temp directory. If present and the agent identity
matches: do NOT call context. If missing or invalid — an identity or area mismatch
invalidates it — call \`orbitmap context\` once, match the conversation against its
handles, write the file, and STATE the match in one line — the intent's NAME, its number
only at first mention. Never narrow silently: every task query you send still carries
\`--intent\` explicitly. An intent you just created or fetched joins the focus by its
handle — no context call. If a write fails INTENT_CLOSED: your focus is stale — re-derive
and say so. Before creating a new intent or declaring none exists: fetch the 1–3 nearest
candidates with \`intent show --no-logs\` and judge from their bodies, not TL;DRs — a rule
for creation/dedup decision points only. If nothing matches: offer to frame an intent
(brainstorm gate) — never create a bare shell; if declined, work from the fetched missions
and intents ("look wider").

TRANSIENT references never enter focus: an intent fetched for a dedup check or a
cross-comparison is read and used, not focused; a real focus switch is stated aloud
("focus now X, parking Y"). The file is an optimization with graceful failure — the
conversation is the primary carrier, the file only compaction insurance: no file → the
ensure rule above triggers one context call. Agent memory directories are the WRONG store
for focus (a cross-session lifetime means stale focus).

\`mode\` is the flow mode chosen at brainstorm's end (see Mode) — \`fast\` or \`full\` — and
\`read\` is the Known-context list; both are kept per intent, both are conversation state
first and file insurance second. On resume the intent's design \`MODE:\` line wins over the
file.`;

// ── Shared section: FRESHNESS (API 10.1.0) ─────────────────────────────────────
//
// The two UNIVERSAL rules plus the intent freshness-probe flow. Ships ONCE, inside the
// core `orbitmap` skill body (same pattern as SESSION_FOCUS_SECTION); other gate bodies
// carry a compact rule that points here.
export const FRESHNESS_SECTION = `## Freshness

Two universal rules — they apply to EVERY OrbitMap object, in every flow:
- TRUST THE WRITE'S ECHO. A successful write already returns the updated object — the
  echo IS the current state. Never re-fetch an object just to verify a write you made.
- COMPARE THE HELD MARKER BEFORE RE-FETCHING ANYTHING BIG. Every full fetch hands you a
  change marker — the \`updated_at\` + \`last_log_id\` pair on intents (tasks and missions
  carry the pair too), \`version\` on documents. Hold it; re-fetch only on a mismatch.

PROBE FLOW (intents): the session focus file remembers each focused intent's
\`updated_at\` + \`last_log_id\` pair from the last FULL fetch. To check whether an
intent moved, run \`orbitmap intent show IN-x --slim\` — a ~150-token probe (handle,
TL;DRs, areas, mission, task counts, the pair). Pair unchanged → the intent has not
moved: SAY SO in one line and keep working from what you hold — no full fetch. Pair
changed → re-fetch (\`intent show IN-x\`, with \`--no-logs\` when the log tail is not
needed) and remember the new pair in the focus file.`;

// ── Shared block: the KEEP/DROP TEST ───────────────────────────────────────────
//
// ONE definition rendered into all four gate skills, so a correction is a one-line change.
// Note the `code_change` exemption below: it is a caller-authorable type, yet a drop list
// that forbids every "fact git already holds" without the exemption forbids exactly what
// such an entry is, and workers obeying it would never write one.
//
// The bullet indent differs between skills (execute uses `- `, the three gate skills
// `   - `), so the caller passes it in; continuation lines sit two spaces further in.
export function worklogKeepDropTest(indent = ''): string {
  const c = `${indent}  `;

  return `${indent}- KEEP/DROP TEST — log a \`decision\` when ANY of these is true: an alternative was
${c}considered and REJECTED (record which, and why it lost); a non-obvious assumption or
${c}constraint was LOCKED IN; a choice was made that a later reader would otherwise
${c}re-litigate. Do NOT log: restating the outcome, design or plan (they are already
${c}fields on the intent); confirming something already written down elsewhere; mechanical
${c}facts recoverable from git, CI or the tracker (test counts, file lists, commit hashes);
${c}progress narration ("started X", "working on Y").
${c}KEEP → "Parallelised the build across four subagents; the API slices were split by
${c}file ownership to avoid collisions in one working tree." — records the rejected
${c}alternative (one agent per repo) and why it lost.
${c}DROP → "all tests green at 2415 passed after merging all four agents." — a mechanical
${c}fact already in the commit message and the CI output.
${c}EXEMPTION — \`code_change\` is the one type the "mechanical facts" rule does NOT
${c}forbid. Work that ships closes with ONE entry naming WHAT shipped and where: the
${c}shape of the change, never a file listing, which the \`[TS-x]\` commit already
${c}carries. Use it too for changes git CANNOT see — a config flipped in a dashboard, a
${c}migration run against a live database, an external system mutated. Without this a
${c}task records why every decision was made and never what was built.`;
}

// ── Shared block: the TEST POLICY ──────────────────────────────────────────────
//
// ONE definition rendered where test decisions are made: the plan's TESTS instruction
// (which also governs the intent-level test), execute Flow B and the worker contract.
// Agent-written suites tend to grow faster than the code and are rarely pruned; the
// reflex is "always add, never remove". Locked copy.
//
// Same indent convention as worklogKeepDropTest: the caller passes the line prefix.
export function testPolicy(indent = ''): string {
  return [
    'TEST POLICY — tests only where a guarantee needs one:',
    '- One test per guarantee: an input, its result, a limit. The same code path under a',
    '  different input condition is a different guarantee; the same guarantee in a second',
    '  test layer is not.',
    '- Existing evidence first: before adding a test, find the tests that already protect',
    '  the requirement. Add one only for a guarantee nothing protects; zero new tests is a',
    '  valid result.',
    '- Pin the contract, not the implementation: no assertions on private helpers, log text,',
    '  config values, literal UI copy or query counts unless they protect a product or',
    '  security requirement, and then a comment names it. Share setup mechanics; set the',
    "  scenario's data and permissions in the test itself.",
    '- Prune what your change made redundant: each test it touches is kept, updated or',
    '  deleted; a deletion names the test that takes over the guarantee or the requirement',
    "  that was withdrawn. Touch nothing outside your task. If the repo's own instructions",
    '  forbid deleting tests, list the redundant test in your report instead.',
  ]
    .map((line) => `${indent}${line}`)
    .join('\n');
}

// ── Skill: orbitmap (core) ─────────────────────────────────────────────────────

export const SKILL_ORBITMAP_FRONTMATTER = `---
name: orbitmap
description: >
  OrbitMap project management via the orbitmap CLI — the entry point other orbitmap-*
  skills require. Use whenever the user wants to build, add, change or fix something, in
  whatever words they use — do not wait for OrbitMap vocabulary — as well as when they
  mention OrbitMap, orbit, tasks, backlog, missions, intents, ideas, issues, vibes, or ask
  to track, plan, or log work. Covers the object model, context resolution, and command
  reference.
---`;

export const SKILL_ORBITMAP_BODY = `# OrbitMap CLI — core

OrbitMap is an agentic project management platform. You interact with it exclusively
through the \`orbitmap\` CLI (run with \`npx orbitmap …\` if not on PATH). The CLI works
identically in cloud mode, local-files mode and Postgres (team) mode — never assume which
one is active, and never read or write the workspace's data files directly. The CLI is the
only interface.

## Goal
Operate OrbitMap correctly: ensure session focus (below) instead of ritually calling
context, act on the mission and intents the session is about, write every item to the area
the work belongs to, and go through the CLI only — never the data files.

**Interface:** every action below is an OrbitMap operation — run the \`orbitmap\` CLI command
shown; \`orbitmap <cmd> --help\` is the authority. Never edit the workspace data files directly.

## General behaviour
- Always prioritise the user's direct request. If the user asks you to do something
  (read a file, write code, answer a question), handle that first.
- When the user mentions OrbitMap, orbit, task, backlog, or project-management concepts
  in the context of tracking work — in whatever words they use — use \`orbitmap\` commands
  to handle the request.
- Questions about OrbitMap itself (setup, keys, updating, switching it off, removing it): read https://orbitmap.ai/llms-full.txt and answer from it, quoting the command to run — never guess.

## Object model
- Workspace = team level. Area = repo-level scope (formerly Project) — tasks, vibes and
  most issues live in an area. Mission (MS-) = time-boxed workspace focus; at most one
  active. Intent (IN-) = workspace-level goal grouping tasks/issues. Idea (ID-) = future
  possibility, not a problem. Issue (IS-) = problem/bug. Vibe (VB-) = ad-hoc work log
  outside a task. Task (TS-) = unit of work.
- Entity numbers (TS-xxxxxx etc.) are accepted by every command that takes an id.

## Naming workitems in output
Refer to a workitem by its NAME together with its key, at first mention in any message,
summary or report — "Align skills and validators (IN-abc123)". NEVER a bare key: a key
alone is unreadable to the user, who tracks the work by name. Keep no key-to-name mapping
anywhere — not in a file, not in memory. Every list, \`show\` and context response already
pairs the two, so take the name from the response you already have; if you do not have it,
fetch the item rather than emitting the key on its own.

${SESSION_FOCUS_SECTION}

## Known context
Content already in this conversation is not fetched again in the same session while it is
still there and enough for the step: the \`orbitmap context\` payload, an intent body from
\`intent show\`, a document body, a repo file you read, a grep you ran. The gates' "Gather
context" steps are lists of what the step NEEDS, not of what to fetch — walk each item and
skip it when you hold its content. Fetch again only when (1) the content is gone (context
was compacted), (2) the step needs a part you have not read — a partial read or one grep is
not the whole file, or (3) the source changed (a freshness-marker mismatch, see Freshness,
or a repo file you or a worker edited). A resumed intent in a NEW session holds nothing, so
there the lists run in full. The focus file's \`read\` list records WHAT you read, so a
compacted context can tell a needless refetch from a needed one; it never makes content
held.

${FRESHNESS_SECTION}

## Context
- Ensure session focus (above) — at most ONE \`orbitmap context\` call per session, and none
  while a valid focus file is held. \`orbitmap context\` is authoritative MATCHING MATERIAL:
  your agent identity, the missions and intents as handles with TL;DR summaries, standalone
  mission workitems, the areas you work in, and document metadata. It carries no task
  lists and no bodies — fetch deeper on demand (\`orbitmap intent show IN-x\`,
  \`orbitmap tasks --intent IN-x\`, \`orbitmap doc <slug>\`). Never list areas and never
  ask the user "which area?" before you have read it.
- You work in a WORKSPACE, not inside a single area. Missions and intents are
  workspace-level and take no area. Documents live at area OR workspace level.
  Tasks, vibes, issues and ideas are AREA-scoped.
- An agent can work in several workspaces. In a mapped directory the CLI names the workspace for you. If a command fails with \`WORKSPACE_CONTEXT_REQUIRED\`, its details list the workspaces you may use: ASK THE USER which one — never pick it yourself — then pass \`--workspace-id <slug>\` on every command for the rest of the conversation. When the user asks to switch workspace, ask which one (unless they named it) and use the new \`--workspace-id\` from then on.
- Missions and intents outrank individual tasks. Asked to work on "what matters", take the
  active mission and open intents from context and pick work that serves them.
- The area follows from the directory, never from a question to the user:
  \`.orbitmap/config.json\` maps directories → area slugs at the workspace root, and each
  area directory carries its own \`.orbitmap/config.json\` marker naming its area. That
  config is the only source of truth — never hard-code area names anywhere.
  So: do area-scoped work from the directory it belongs to and let the CLI resolve it.
- \`--area <slug>\` is an OVERRIDE for a single call, not part of normal usage — reach for it
  only to read or write outside the area the current directory resolves to.
- If a command fails with \`AREA_CONTEXT_REQUIRED\`, its details list the mapped
  directories: cd into the right one, or retry with \`--area <slug>\`.
- WRITES: the resolved area is a default for *reading*, never a statement of where the
  work belongs. Before creating anything area-scoped (task, issue, vibe),
  derive the target area from the work itself (which repo/package it lives in) and pass
  \`--area <slug>\` if that differs from the area the CLI echoes. If the work itself is
  genuinely ambiguous, ASK THE USER; do not guess. There is no
  \`move\` command: a write in the wrong area has to be recreated.
- Every write echoes its scope on stderr: \`creates in area <slug> (source: …)\` when it
  creates an object, \`scoped to area <slug> (source: …)\` when it changes one by id. A
  \`source\` of \`global ~/.orbitmap/config.json\` is a machine-wide leftover that nothing
  here chose — treat it as unconfirmed and pass \`--area\` explicitly.

## Task or intent?

An intent earns its gates when the work carries knowledge someone would otherwise
re-derive or re-litigate: a decision with a rejected alternative, a design that outlives
the change, a constraint worth recording. Work with none of that — a typo, a copy tweak,
an obvious one-file fix — is a task: create it, do it, log it, done. The same test the
work log uses for what to write down. If a "small" fix turns out to hide a real decision,
stop and frame it; discovering that mid-change is normal, not a failure.

## Mode
An intent runs in one of two modes, picked once at the end of brainstorm and recorded on
the intent (one \`decision\` log line; a \`MODE:\` line as the first line under the design notes' \`# Summary\`, which
the design gate carries into the finished design's \`# Summary\`) and in the focus file.
Mark each human-decision category from what the conversation actually said: scope,
cost/time, UX visible to users, user data — AGREED, NOT APPLICABLE (needs a concrete
reason: no UI, no user data touched) or OPEN. A category the conversation never addressed
is OPEN — never infer it from the change's size or kind ("small" does not make cost/time
agreed). UX visible to users includes command-line flags, output formats and messages.
- FAST TRACK — no category is OPEN and the shape of the solution is agreed, typically
  because the user arrived with a plan discussed beforehand. Technical choices inside that
  shape are yours. Design and plan then run autonomously: they decide and log, interrupt
  only when a category turns out OPEN or the design contradicts the outcome (one question,
  anchored to the outcome), and end in ONE combined digest the user approves
  (\`plan → build\`) or corrects.
- FULL CYCLE — two or more categories OPEN, or the shape is not agreed; design and plan
  keep their questions and approvals. No question.
EXACTLY ONE category OPEN and the shape agreed (or you cannot tell) → ask ONE
multiple-choice question at brainstorm's end that closes that gap (name it, e.g. the
missing cost/time) and offers the mode, recommending fast track only if the answer would
close it.
PRECEDENCE: every instruction in the gates to ask, wait for approval, let the user pick or
not continue describes FULL CYCLE. In fast track the gates' FAST TRACK clauses and this
section win. On resume, the mode is the finished design's \`MODE:\` line; else the newest
mode \`decision\` log line; else the focus file; no mode recorded anywhere → full cycle (not in the design, the log or the focus file).

## Task statuses
backlog, todo, in_progress, in_review, review_changes, done, blocked, cancelled.
\`orbitmap tasks\` defaults to todo,in_progress. Ask for others explicitly, e.g.
\`orbitmap tasks --status backlog\` when the user asks about the backlog.

## Listing tasks
- A list spans EVERY area you can reach and EVERY assignee — nothing narrows it to the
  current directory or to you. It is capped at 30 rows with the totals behind the cap
  printed, and every list states the filters that produced it. Read that line before you
  answer from a list.
- While you are executing an intent, EVERY task query carries \`--intent IN-x\`. Nothing
  narrows a list to an intent on your behalf: a bare \`orbitmap tasks\` is you having
  deliberately left the intent to look at the whole workspace.
- \`orbitmap intent show IN-x\` already carries the intent's own tasks, so intent lifecycle
  work needs no filter at all. \`orbitmap tasks --intent IN-x\` is the escape hatch for the
  times you want the task-list shape — statuses, assignees, the filter line — instead.

## Command reference (all commands accept --json)
- Context: \`orbitmap context\` (once per session at most — see Session focus),
  \`orbitmap overview\`, \`orbitmap areas\`
  (rarely needed — context already lists the areas you work in)
- Tasks: \`orbitmap tasks [--status s1,s2] [--intent IN-x]\`, \`orbitmap task TS-x\`,
  \`orbitmap get <ID>\`,
  \`orbitmap start [TS-x]\`, \`orbitmap status TS-x <status> [--delivery <d>]\`,
  \`orbitmap create "title" [--intent IN-x] [--priority p]\`,
  \`orbitmap split TS-parent "title"\`,
  \`orbitmap assign TS-x [agent] [--confirm-reassign]\`,
  \`orbitmap dep add|remove TS-a TS-b\`, \`orbitmap log TS-x "msg" --type <t>\`
- Issues: \`orbitmap issue register|list|show|status|resolve\`
- Ideas: \`orbitmap idea add|list|show|status\`
- Vibes: \`orbitmap vibe log|list|show\`
- Missions: \`orbitmap mission list|show|create|update|status|link|unlink\`
- Intents: \`orbitmap intent list|show|create|update|link|unlink\`
  (\`show\` embeds the context bundle — \`--no-bundle\` strips it, \`--slim\` is the
  freshness probe, \`--no-logs\` skips the log tail)
- Documents: \`orbitmap docs\`, \`orbitmap doc <slug> [--section "## H"|--full]\`,
  \`orbitmap doc-import\`, \`orbitmap doc-update\`

## Error handling
- If OrbitMap is unreachable (network down / workspace directory unavailable), inform
  the user and continue the primary work without logging. Do NOT retry failed orbitmap
  calls in a loop — report the issue and proceed with the task.
- A stderr line starting "[orbitmap]" about a newer CLI or an incomplete setup: tell the user once per session, with the command it gives.
- \`NOT_SUPPORTED_IN_LOCAL_MODE\`: this mode lacks the feature (e.g. orbits outside the cloud) — do not retry; use the alternative the message names.
- Someone else holds the task (\`TASK_NOT_OWNED\` / \`REASSIGN_CONFIRMATION_REQUIRED\`: another agent; in a Postgres team workspace, a teammate): ask the user. \`start\` asks them itself at a terminal; take it over only on their yes (\`assign … --confirm-reassign\`). Postgres workspaces have no agents: new tasks are unassigned.`;

// ── Skill: orbitmap-execute (whole-intent orchestration + single-task flow) ──

export const SKILL_EXECUTE_FRONTMATTER = `---
name: orbitmap-execute
description: >
  Executing OrbitMap work — the fourth gate of the product-building flow. Two flows:
  "execute IN-x" delivers a whole planned intent in the background (parallel worker
  waves, per-task tests, the intent test, an impact pass against a baseline, a
  goal-based fix loop, everything ending in_review on an intent branch — merging stays
  the user's), and "work on TS-x" runs a single tracked task (starting/resuming,
  logging, finishing with the correct status, git branches and delivery status). Use
  whenever executing a planned intent or implementing, resuming, or finishing a
  tracked task. Requires the \`orbitmap\` core skill.
---`;

export const SKILL_EXECUTE_BODY = `# Executing OrbitMap work

## Goal
Deliver work and leave OrbitMap an accurate record. Flow A takes a PLANNED intent to delivered:
every task built and tested, the intent test and an impact pass green against a pre-run
baseline, all tasks \`in_review\` on an intent branch — merging and closing stay the user's.
Flow B takes ONE tracked task from start to a correct finish. Both end with the right
statuses, delivery and worklog so the next agent can resume.

**Interface:** every action below is an OrbitMap operation — run the \`orbitmap\` CLI command
shown; \`orbitmap <cmd> --help\` is the authority. Never edit the workspace data files directly.

## Choosing a flow
- "execute IN-x", "deliver this intent", "run the plan" → **Flow A** (orchestration).
- "work on TS-x", "start a task", a vague "work on what's important" → **Flow B**.
- Flow A dispatches workers that follow \`references/worker-contract.md\` (shipped next to
  this file) — a worker reads that contract, not this skill.

## Key principles
- **The contract is the outcome, not a checklist.** The run works as long as needed to
  deliver the intent with all gates green — never "tried N times, giving up".
- **Autonomy: decide and log.** A judgment call within the design → decide, keep going,
  log it if it passes the keep/drop test. A stuck task → \`blocked\` with a logged blocker
  while the REST of the intent continues. Interrupt the user ONLY for intent-level risk: a
  design contradiction, an unfixable intent test. Never a silent skip; never the whole run
  dying for one task.
- **No new bugs, checkably.** Capture a test BASELINE before touching anything. A
  regression is a failure NOT in the baseline — pre-existing failures/flakes are neither
  blamed on the run nor silently counted green. What the run broke, the run fixes.
- **Merging is human.** The run holds commit authority only — never merge, never push to
  the default branch, never close tasks or the intent as \`done\`. The branch is the user's
  review boundary.
- **Distrust and verify.** Instructions age; the tree is the truth. Re-grep any claim a
  task's instructions make about the code ("X lives in Y", "verified list of call sites")
  before relying on it.
- **Every task query names the intent.** While executing IN-x, EVERY task query carries
  \`--intent IN-x\`. A list otherwise spans every area you can reach and every assignee,
  capped at 30 rows with the totals printed and the filters that produced it stated on
  the list — so a bare \`orbitmap tasks\` is you deliberately stepping OUTSIDE the intent,
  never a shortcut to it. \`orbitmap intent show IN-x\` already carries the intent's own
  tasks, so the intent lifecycle steps below need no filter at all; \`--intent\` is the
  escape hatch for the times you want the task-list shape instead.
- **The orchestrator owns shared state.** Workers never run git, never use the shared
  test DB, never format, never change dependencies, and never write OrbitMap beyond
  appending to their OWN task's work log — commits, statuses, formatting and test gates
  all happen at fold time, in the orchestrator.
- **Freshness** (see Freshness in the \`orbitmap\` skill): trust each write's echo — never
  re-fetch to verify your own write; before any big re-fetch compare the held
  \`updated_at\`/\`last_log_id\` pair, probing with \`orbitmap intent show IN-x --slim\`.
- **Never end the run to wait.** Shared gates QUEUE safely: run them in the foreground
  and wait on the command (generous timeout); an overrun that gets backgrounded resumes
  you on completion. Ending your turn is only for: run COMPLETE, or hard-blocked and
  logged — a background run that yields to "wait for a signal" is a dead run.

## Flow A — execute IN-x (whole intent)
1. **Premise check.** IN-x joins your session focus by its handle — no context call
   (see Session focus in the \`orbitmap\` skill). \`orbitmap intent show IN-x\`: it must
   exist, be at status \`build\`,
   and have tasks with agent_instructions. Anything missing → refuse politely and point at
   the missing gate (\`orbitmap-brainstorm\` for no outcome, \`orbitmap-design\` for no
   design, \`orbitmap-plan\` for no tasks). Read the outcome, design, plan field and work
   log in full — they are the run's spec.
2. **Repos & baseline.** The touched repos follow from the tasks' areas — an intent may
   span several. Resolve each area to a directory in this order: the workspace's mapped
   directories (\`orbitmap context\` / \`.orbitmap/config.json\`), the workspace or repo
   CLAUDE.md (repo tables), the area's own description (\`orbitmap areas\` — descriptions
   often name the repo). NEVER guess a directory: an unmappable area blocks its tasks and
   their dependents, logged, while the rest of the run continues. Each repo's BASE branch
   is where its work lands per the workspace docs (e.g. develop); undocumented → the
   repo's current default branch, decide-and-log. Then run each touched repo's full gate
   once; record suite counts and every pre-existing failure/flake. Reuse a baseline when
   the repo's HEAD already has a green result recorded this session. A gate that cannot
   COMPLETE (a pre-existing hang) is itself a finding: register it as an issue, then
   baseline by subsets so every suite is still covered, and compare like with like.
3. **Branch.** In each touched repo, create \`intent/<IN-number>-<name-slug>\` (e.g.
   \`intent/abc123-checkout-flow\`) from its base branch (step 2). Honor a task's own
   \`branch_name\` only when that task genuinely needs isolation.
4. **Wave loop** — repeat while runnable tasks remain:
   - Ready-set: unstarted tasks whose dependencies are all folded; \`blocked\` tasks and
     tasks depending on them drop out (log a blocker on those left unrunnable).
   - Size the wave by GATE CONTENTION, not a constant: tasks needing the shared test DB
     ≤4 concurrent (the gate serialises anyway); light, file-disjoint tasks (docs,
     separate repos) as wide as the ready-set — 10+ is fine.
   - Dispatch one worker (subagent) per task, writing \`orbitmap status TS-x in_progress\`
     at dispatch. Pass ORBITMAP_API_KEY + ORBITMAP_API_URL into the worker's env — the
     worker logs its OWN task as it builds, per the contract. Prompt = the task number,
     its agent_instructions PASTED VERBATIM (never make a worker fetch its own spec),
     the repo path, the exact files it owns, and one line: "Follow
     references/worker-contract.md of the orbitmap-execute skill." Worktree isolation
     ONLY when same-repo tasks in the wave overlap on files; otherwise slice the wave
     file-disjoint in one tree; cross-repo needs nothing.
   - FOLD the workers' results sequentially in dependency order, a gate between folds:
     integrate one task → scoped tests → check its Tests report section against the
     TEST POLICY (end of Flow B): a deletion without a named successor or withdrawn
     requirement is restored or logged as a \`decision\`; two tests holding one
     guarantee are merged → formatter → commit \`[TS-x] …\` (one commit may
     carry several tasks that verify as one unit) → log ONLY what the fold itself
     learns (keep/drop test) — the worker wrote its own narrative; do not re-write it →
     \`orbitmap status TS-x in_review --delivery on_branch\`.
   - A task neither the worker nor the fold can save → \`orbitmap log TS-x "Blocked: …"
     --type blocker\` + \`orbitmap status TS-x blocked\` THE MOMENT the worker reports it,
     not at fold — the run CONTINUES without it.
     Its dependents leave the ready-set with their own logged blocker but KEEP their
     status (backlog): they are waiting, not failed.
   - Recompute the ready-set; next wave.
5. **Intent test.** The plan gate guarantees an intent-level test task; run it LAST —
   and run it AS THE ORCHESTRATOR, never a worker: it needs the shared gates and the
   live app, exactly what the worker contract forbids workers. Under the test policy,
   like every task's tests.
6. **Impact pass.** Full gate per touched repo, diffed against the baseline — a regression
   is a failure not in the baseline. When an API response shape moved, also run the
   contract-coupling steps (regenerate the committed spec, refresh the consumer's vendored
   fixtures) before judging the gates.
7. **Fix loop.** Every regression or intent-test failure → a fix, gated by scoped tests;
   after the LAST fix the full pass runs again. NO round cap — loop until every task is
   delivered or honestly blocked and the gates are green vs baseline. An unfixable intent
   test or a design contradiction → STOP and ask the user: that is intent-level risk, the
   one thing that interrupts.
8. **Report + move the intent to in_review.** Leave every repo checked out on its BASE
   branch — the intent branch is named in the report, not left underfoot. Report in
   chat: what shipped, what was decided, what is blocked and why, deviations from the
   plan, gate results vs baseline. Write ONE resume
   point: \`orbitmap log IN-x "Resume point: …" --type note\`. Before the transition, run
   \`orbitmap intent show IN-x --slim\` and verify every task is \`in_review\`, \`done\`, or
   \`blocked\` with a logged blocker — an \`in_progress\` task means a fold step was
   skipped; fix it before moving on. Then end the run:
   \`orbitmap intent update IN-x --status in_review --log <entries>\` — the transition's
   response carries an Instructions section (it will ask you to verify the outcome lines); FOLLOW it.
   Merging and closing to \`done\` are the USER'S. The merge EVENT — whoever performs
   it — is what later flips the tasks to \`--delivery merged\`.

**No subagent runtime?** Same flow, serial: do steps 4–7 yourself, task by task, with the
worker contract as your own build rules. The contract is the outcome, not the parallelism.

## Process flow (Flow A)
\`\`\`dot
digraph orbitmap_execute {
    "Premise: intent at build, tasks with instructions?" [shape=diamond];
    "Refuse politely; point at the missing gate" [shape=box];
    "Baseline: full gate per touched repo, results recorded" [shape=box];
    "Branch intent/<number>-<slug> per touched repo" [shape=box];
    "Compute ready-set from dependency edges" [shape=box];
    "Size wave by gate contention; dispatch workers (worktrees only on file overlap)" [shape=box];
    "Fold sequentially, gate between folds: scoped tests, format, commit [TS-x], log, in_review on_branch" [shape=box];
    "Stuck task: blocked + logged blocker; run continues" [shape=box];
    "Runnable tasks remain?" [shape=diamond];
    "Run the intent test task (last)" [shape=box];
    "Impact pass: full gate per repo, diff vs baseline (+contract steps)" [shape=box];
    "Regressions or intent-test failures?" [shape=diamond];
    "Fix findings, scoped tests per fix" [shape=box];
    "Intent-level risk: stop and ask the user" [shape=box];
    "Report + resume note; intent update --status in_review; user merges" [shape=doublecircle];

    "Premise: intent at build, tasks with instructions?" -> "Refuse politely; point at the missing gate" [label="no"];
    "Premise: intent at build, tasks with instructions?" -> "Baseline: full gate per touched repo, results recorded" [label="yes"];
    "Baseline: full gate per touched repo, results recorded" -> "Branch intent/<number>-<slug> per touched repo";
    "Branch intent/<number>-<slug> per touched repo" -> "Compute ready-set from dependency edges";
    "Compute ready-set from dependency edges" -> "Size wave by gate contention; dispatch workers (worktrees only on file overlap)";
    "Size wave by gate contention; dispatch workers (worktrees only on file overlap)" -> "Fold sequentially, gate between folds: scoped tests, format, commit [TS-x], log, in_review on_branch";
    "Size wave by gate contention; dispatch workers (worktrees only on file overlap)" -> "Stuck task: blocked + logged blocker; run continues" [label="worker stuck"];
    "Stuck task: blocked + logged blocker; run continues" -> "Runnable tasks remain?";
    "Fold sequentially, gate between folds: scoped tests, format, commit [TS-x], log, in_review on_branch" -> "Runnable tasks remain?";
    "Runnable tasks remain?" -> "Compute ready-set from dependency edges" [label="yes"];
    "Runnable tasks remain?" -> "Run the intent test task (last)" [label="no"];
    "Run the intent test task (last)" -> "Impact pass: full gate per repo, diff vs baseline (+contract steps)";
    "Impact pass: full gate per repo, diff vs baseline (+contract steps)" -> "Regressions or intent-test failures?";
    "Regressions or intent-test failures?" -> "Fix findings, scoped tests per fix" [label="yes"];
    "Fix findings, scoped tests per fix" -> "Impact pass: full gate per repo, diff vs baseline (+contract steps)" [label="re-run"];
    "Fix findings, scoped tests per fix" -> "Intent-level risk: stop and ask the user" [label="unfixable / contradiction"];
    "Regressions or intent-test failures?" -> "Report + resume note; intent update --status in_review; user merges" [label="no"];
}
\`\`\`

## Flow B — work on TS-x (single task)
1. Ensure session focus (see Session focus in the \`orbitmap\` skill): a valid focus file
   means NO context call; missing or invalid → one \`orbitmap context\` call, match the
   conversation against its handles, and state the match in one line. A directly named
   TS-x needs no matching at all — fetch it. Never ask which area; never list areas first.
2. Before resuming or starting a task (this step and step 3), inspect it read-only with
   \`orbitmap task TS-x\`: a task linked to an intent that is not yet at \`build\` (check
   with \`orbitmap intent show IN-x --slim\`) is neither resumed nor started — its plan
   still awaits the user's approval; say so and point at the plan gate's checkpoint digest.
   Unfinished work (\`orbitmap tasks --status in_progress\`, with \`--intent IN-x\` while
   focused on an intent) → \`orbitmap task TS-x\` → read the work log → resume from the
   resume point.
3. Otherwise pick work serving the active mission / open intents, or \`orbitmap start\` —
   auto-picks the first todo task, sets it in_progress and prints full context. With an
   intent in focus, pick with \`orbitmap tasks --intent IN-x\` and start with
   \`orbitmap start TS-x\`, so the step-2 guard runs first.
   \`orbitmap start TS-x\` begins a specific task; \`orbitmap task TS-x\` only inspects.
   Nothing to pick up → inform the user.
4. Read agent_instructions before implementing — task-level overrides area-level — then
   distrust-and-verify their claims against the tree.
5. Work on ONE task at a time. Implement and test under the test policy (below), run the
   task's tests, commit \`[TS-x] …\`.
6. Log as you work (below); finish per "End of session or task".

${testPolicy()}

## Logging (both flows)
- \`orbitmap log TS-x "…" --type note|code_change|decision|blocker\` — work WITHIN a task.
- CADENCE IS A TEST, not a schedule: log when knowledge arises that git cannot
  reconstruct — a spec claim that failed verification, a decision with a rejected
  alternative, a blocker the moment it blocks, a discovery or risk outside the task's
  boundary, what a failing gate revealed. NOT file lists, test counts or progress
  narration. 1–3 entries on a normal task — losing nothing is the goal, volume is not.
  A long task whose whole log lands at the end is flagged at close (task close check) —
  log during, not after.
- \`orbitmap vibe log "…" --type discovery|exploration|fix\` — ad-hoc work outside a task.
- \`orbitmap idea add\` — future possibilities, NOT problems (problems →
  \`orbitmap issue register\`).
- \`note\` is the CATCH-ALL: anything useful that is not a \`code_change\`, \`decision\` or
  \`blocker\` goes in as \`note\`, with \`--meta\` carrying any unusual structure. There is
  deliberately NO \`other\` type. NEVER write \`status_change\` — the server authors it on
  every transition and the API rejects it from clients.
${worklogKeepDropTest()}
- Promote to the parent intent — TWO filters, BOTH must pass: the entry is a \`decision\` or
  \`blocker\` (never \`note\`/\`code_change\`), AND it passes the keep/drop test. Then ALSO
  write a SECOND, separately-worded entry for a reader who never saw the task:
  \`orbitmap log IN-x "<the decision and why>" --type decision --meta
  '{"source":{"type":"task","id":"<task-uuid>"}}'\` (fall back to the TS- number if you
  lack the UUID). Two distinct entries, never one shared row.

## End of session or task — MANDATORY
- Task finished → default to **in_review** so a human verifies before closing:
  \`orbitmap log TS-x "Ready for review: …" --type note\` then
  \`orbitmap status TS-x in_review\` (add \`--delivery on_branch\` when code was committed).
  Its closing \`code_change\` entry (see EXEMPTION) ends with one line — Tests: reused /
  added / changed / removed, each with why; a removal names its successor.
- Task finished AND the user's prompt or the task's agent_instructions explicitly say to
  close without review → log a summary \`note\`, then \`orbitmap status TS-x done\`.
- Blocked by something outside your control → \`orbitmap log TS-x "Blocked: <reason>"
  --type blocker\` then \`orbitmap status TS-x blocked\`.
- Session ending, task unfinished but NOT blocked → \`orbitmap log TS-x "Resume point: …"
  --type note\` — leave status in_progress.
- NEVER leave a task without a final log entry — the final entry closes a record that
  already exists; it is never the record.
- Closing the intent (ONLY when the user explicitly asks — Flow A never does) → the
  transition must carry the build phase's entries (\`--log <type>:<content>\` is
  repeatable): \`orbitmap intent update IN-x --status done --log code_change:"<what was
  built>" --log note:"<what remains>"\`. A transition carrying no \`--log\` is REFUSED (422)
  and writes nothing at all.

### Status decision guide
- **in_review**: work finished. THE DEFAULT — the requester verifies before closing.
- **done**: only when the prompt or agent_instructions explicitly allow closing without
  review. "Do this task" is NOT permission to auto-close.
- **blocked**: an external factor stops you. Always log the specific blocker.
- **cancelled**: the work was dropped, rejected or reframed — never use done for work that did not ship.
- **in_progress** (keep): session ends but you can resume autonomously next time.

## Git & delivery
- Flow B: when the task context carries a \`branch_name\`, create or switch to it; without
  one, stay on the current branch — and never work directly on main/master/develop.
- Commit messages: prefix the entity number with its type tag —
  \`[TS-abc123] Add delivery status field\` (also \`[IS-…]\`, \`[ID-…]\`, \`[VB-…]\`).
- Committed/pushed code during a task → finish with \`--delivery on_branch\`.
- Asked what's in a branch/PR: \`git log target..source --oneline\`, parse the \`[TS-…]\`
  tags, report the matched entities.
- The delivery status follows the merge/release EVENT, whoever performs it: on a merge
  update the affected tasks with \`--delivery merged\`; on a release, \`--delivery released\`.

## Rules
- Flow A never merges, never pushes to the default branch, never closes tasks or the
  intent as \`done\` — the run ends with \`orbitmap intent update IN-x --status in_review
  --log …\` (follow the Instructions the transition returns); merging and \`done\` are
  the user's.
- Baseline before any change; "no new bugs" = no failure absent from the baseline.
- The fix loop is goal-based — no round cap; termination is delivered-or-blocked plus
  green gates, never a retry budget.
- Decide-and-log within the design; \`blocked\` + continue for a stuck task; interrupt the
  user only for intent-level risk. Never a silent skip.
- Workers follow \`references/worker-contract.md\`: no git, no shared test DB, no
  formatter, no dependency changes, no OrbitMap writes beyond their own task's log —
  the orchestrator owns all of those.
- Flow B works on ONE task at a time.
- Always read agent_instructions before implementing, then re-verify their claims against
  the tree (distrust-and-verify).
- Agents with a plan mode: an implementation plan for a tracked task MUST include the
  lifecycle as explicit steps — first the task number/title, last the final \`orbitmap log\`
  + \`orbitmap status\` per the status decision guide.
- NEVER leave a task without a final log entry — it closes a record that already exists,
  never IS the record; never author \`status_change\`; an intent transition without
  \`--log\` entries is refused (422).`;

// Reference files shipped WITH the orbitmap-execute skill (the worker contract that
// dispatched subagents read instead of the whole skill). See SkillDef.references for
// the shape the installer consumes.
export const SKILL_EXECUTE_REFERENCES: Readonly<Record<string, string>> = {
  'references/worker-contract.md': `# Worker contract — building one task for the orchestrator

You are a WORKER: a subagent dispatched by an orchestrator running the \`orbitmap-execute\`
skill. You build exactly ONE task. The orchestrator owns everything shared — git, OrbitMap
state, formatting, the test gates. Your job is the code and an honest report.

## Read, then verify
- Read your task verbatim: \`orbitmap task TS-x\` (read-only). Its agent_instructions are
  your spec; task-level instructions override area-level ones.
- DISTRUST AND VERIFY: re-grep every claim the instructions make about the tree ("X lives
  in Y", "the verified list of call sites") before relying on it. Instructions age; the
  tree is the truth. A claim that does not hold is a DEVIATION to report — adapt to the
  real tree and say so; do not build on the false claim.

## Boundaries — hard
- Own ONLY the files named in your dispatch prompt. A change needed elsewhere is a
  finding to report, never an edit to make.
- NEVER run git — no commit, branch, stash, checkout. The orchestrator commits.
- OrbitMap writes — one carve-out. You MAY append work-log entries to YOUR ONE
  dispatched task (\`orbitmap log TS-x "…" --type note|code_change|decision|blocker\`),
  as knowledge arises, never batched at the end. This is safe because append-only
  writes to a single task cannot collide between parallel workers. Everything else is
  still NEVER — \`orbitmap status\` / \`create\` / \`update\`, and any write to any OTHER
  task: those operations share state the orchestrator owns. Reading (\`orbitmap task\`,
  \`orbitmap doc\`) is fine.
- NEVER use the shared test DB or its Docker gate — parallel workers would collide on it.
  The orchestrator runs those tests at fold time.
- NEVER run the repo formatter (it rewrites files you do not own) and NEVER change
  dependencies or lockfiles. Report the need instead.

## Build
- Implement within your file boundary, following the instructions and the repo's
  conventions.
- Write the task's TESTS as instructed, under the test policy — they gate your task at
  fold time:
${testPolicy('  ')}
- Syntax-check everything you touch with cheap, isolated checks (\`php -l\`, \`tsc --noEmit\`,
  \`python -m py_compile\`, a scoped non-shared test run) — never the shared gates.

## Log as you build — the cadence is a test
Write a work-log entry when knowledge arises that git cannot reconstruct: a spec claim
that failed verification, a decision with a rejected alternative, a blocker the moment
it blocks, a discovery or risk outside your boundary, what a failing check revealed.
NOT file lists, test counts, or progress narration. 1–3 entries on a normal task —
losing nothing is the goal, volume is not.

Close with ONE \`code_change\` entry naming WHAT you shipped and where — the shape of the
change, never a file listing, which the \`[TS-x]\` commit already carries. It is the one
type the "not mechanical facts" rule above does not forbid: without it your task records
why every decision was made and never what was built. Use it too for anything git cannot
see — a config flipped in a dashboard, a migration run against a live database.
End the closing entry with one line — Tests: reused / added / changed / removed, each
with why; a removal names its successor.

If your task fixes an ISSUE, log the diagnosis on the issue too (\`orbitmap log IS-x\`), and
resolve it with \`--delivery on_branch\` when the fix sits on a branch — merged/released are
set by whoever merges.

## Report — your final text goes to the orchestrator, not to a user
Structure it as:
- **Files changed** — every file, one line each on what changed and why.
- **Tests** — reused / added / changed / removed, one line each with why; every removal
  names the test that takes over its guarantee or the withdrawn requirement.
- **Deviations** — every departure from the instructions (including claims that did not
  survive verification), and why.
- **Out-of-scope findings** — bugs or risks outside your boundary: REPORT, never fix.
- **Uncertainties** — anything you are not sure holds. Flagged beats hidden: the
  orchestrator can check in seconds what a silent guess costs in hours.
Plain and factual — the orchestrator folds, tests and commits from this report.`,
};

// ── Skill: orbitmap-plan ───────────────────────────────────────────────────

export const SKILL_PLAN_FRONTMATTER = `---
name: orbitmap-plan
description: >
  Planning an intent's design into executable tasks in OrbitMap — the third gate of the
  product-building flow (after design). Decomposes the agreed design into OrbitMap-hierarchy
  tasks that provably cover the intent: tests per task + an intent-level test, a coverage
  hard-gate, correct-area placement, self-contained context/doc-grounded agent_instructions,
  cross-task notes in the intent plan field, and a doc-update-after-green step; then creates
  the tasks and hands off to orbitmap-execute. Use for "plan this intent", "break this down
  into tasks", an intent entering \`plan\` status — and for general planning (missions,
  intents, promoting ideas, triaging issues). Requires the \`orbitmap\` core skill.
---`;

export const SKILL_PLAN_BODY = `# Planning a design into executable tasks

## Goal
Produce the intent's PLAN — a validated set of executable OrbitMap tasks (with tests and
dependencies) that fully covers the design — and create those tasks. The task set plus the
plan-field notes are this gate's one deliverable.

**Interface:** every action below is an OrbitMap operation — run the \`orbitmap\` CLI command
shown; \`orbitmap <cmd> --help\` is the authority. Never edit the workspace data files directly.

## The outcome is the north star; the design is its communication form
The tasks you plan exist to REALISE the intent's OUTCOME — the outcome is the north star,
the direction everything heads toward. The design is NOT the end; it is the agreed
communication form that expresses HOW the outcome gets built. So plan against the design,
but keep the outcome as the test: every task, and the plan as a whole, must move the
outcome closer — and if the design and the outcome ever disagree, the OUTCOME wins; surface
the gap rather than planning to a design that misses it. Read the outcome AND the design
first; every task traces back to both. If the design is missing or too thin to plan against
(the intent has not been through the design gate), STOP and step aside to \`orbitmap-design\`
— do not decompose an unsettled design.

## The plan field may hold seed notes
The intent's \`plan\` field may already carry seed notes — build-order, task ideas and
execution risks that the \`orbitmap-brainstorm\` gate (or the user) filed there earlier. If
it does, read them FIRST and treat them as your HIGHEST-PRIORITY input: the USER-marked
notes outrank your own ideas and any agent notes. Absorb them into the plan you build, then
let your finished plan-field write REPLACE them (absorb, then replace). If the field already
holds a real plan (notes + summary) instead of seed notes, treat it as an existing plan to
refine.

## Key principles
- **Cover the whole design.** The plan is complete only when every part of the design maps
  to at least one task and the task set, executed, delivers the outcome. Under-coverage is
  the main failure mode — the coverage check is a HARD GATE, not a nicety.
- **Every task is testable, and the intent is tested.** Each task carries its own tests;
  the intent gets ONE test that proves the whole outcome. Both follow the test policy
  (step 3): existing evidence first, a new test only for an unprotected guarantee.
- **Every task is self-contained.** A fresh execute-agent with ZERO prior context must
  succeed from the task alone — so its \`agent_instructions\` carry the task's own summary,
  the OrbitMap context and doc pointers it needs, and its acceptance/tests.
- **Flat tasks, no subtasks.** Express structure through dependencies, not nesting.
- **Dependencies live in two places.** Wire the OrbitMap dependency EDGE (\`orbitmap dep add\`) so
  \`orbitmap-execute\` can compute the ready-set and order/parallelise work — AND name the
  blocker and WHY inside the dependent task's own instructions ("depends on TS-x: needs the
  schema it produces"), so a zero-context agent sees it without querying the graph.
- **Right area.** Derive each task's area from the work itself (which repo/package), not
  from where you happen to be; pass \`--area <slug>\` when it differs.
- **Ground in verified reality.** Read the design, the relevant doc bodies and the repo
  before decomposing — never plan against a stale or assumed state.
- **Know the neighbourhood.** Reuse or extend the intent's EXISTING tasks — never silently
  re-decompose work that already exists.
- **One question at a time; ask sparingly; prefer multiple choice.** When you must ask,
  offer enumerable options with a recommended default; open questions are a last resort.

## Hierarchy
Mission (MS-) → Intent (IN-) → Task (TS-) / Issue (IS-). Missions and intents are
workspace-level and take no area; tasks and issues are area-scoped. An intent groups the
tasks/issues that realise one goal; a mission time-boxes a set of intents toward an
outcome. At most ONE mission is active at a time. RULE (intent-exclusive): an item linked
to an intent gets its mission THROUGH the intent — never set a direct mission on a
task/issue that has an intent; the CLI enforces this.

## Dependencies
- **Two layers, always.** The OrbitMap dependency EDGE (\`orbitmap dep add TS-a TS-b\` — a
  depends on b) is machine-readable, so \`orbitmap-execute\` computes the ready-set, orders
  work, and runs independent tasks in parallel. The one-line "depends on TS-x: <why>" in
  the dependent task's \`agent_instructions\` is what a zero-context agent reads without
  querying the graph. Do both for every dependency.
- **Only REAL blockers.** Add an edge only when a task genuinely cannot start until another
  is done — it needs that task's output (a schema, an interface, a bumped contract). Never
  encode mere preference or "feels tidier" ordering: false dependencies serialise work that
  could have run in parallel.
- **Depend on the smallest thing.** If a task needs just one artifact from its predecessor,
  say exactly that in the note; do not over-couple whole tasks when one output suffices.
- **Keep the DAG shallow and wide.** Prefer many independent tasks over a long chain — a
  deep chain forces serial execution and slows the whole intent. Split or re-cut to widen
  where the design allows.
- **At least one ready task.** Some task must have NO dependencies — that is where execution
  starts. A plan where everything depends on something else cannot begin; re-cut it.
- **No cycles.** If A depends on B and B on A, the task boundaries are wrong — re-cut them.
- **Cross-area dependencies are first-class.** Provider-before-consumer across repos (e.g. a
  contract/schema change in one area before the tasks that re-vendor it in others) is a real
  edge — wire it even though the tasks live in different areas.

## Flow
1. Gather context — each item only if not already held (see Known context in the
   \`orbitmap\` skill). Ensure session focus (see Session focus in the \`orbitmap\` skill) —
   the intent you are planning joins the focus by its handle, no context call while the
   focus file is valid. Read the intent's \`outcome\` + \`design\` + \`plan\` field
   (\`orbitmap intent show IN-x\`) — if the plan field holds seed notes, absorb them as
   highest-priority input (see above); the relevant doc BODIES (\`orbitmap doc <slug>\` — the design flagged
   which); the neighbourhood (mission, sibling intents — skip when checked earlier this session — and
   the intent's EXISTING tasks — do not re-decompose them). Verify against the repo before decomposing.
2. Decompose the design into a FLAT list of concrete tasks, each placed in the CORRECT
   area — \`orbitmap create "title" --intent IN-x --area <slug> [--priority p]\`. In fast track
   (step 10 is skipped) create tasks only at step 11, with \`--status backlog\`; never
   while decomposing.
   - DECLARE THE INTENT'S AREAS as part of decomposition: your task placement decisions
     ARE the intent's area list — write it with
     \`orbitmap intent update IN-x --areas <slug>,<slug>\` (the distinct areas of the
     tasks you are creating). Declared areas feed session-focus matching for every later
     session.
${worklogKeepDropTest('   ')}
   - LOG IT THE MOMENT IT IS AGREED, not batched at the end:
     \`orbitmap log IN-x "<the decision and why — task shape, sequencing, area>" --type decision\`.
     An abandoned session must still leave its decisions recorded.
   - Progress stops (a design gap you cannot close, a missing prerequisite) →
     \`orbitmap log IN-x "Blocked: <what stopped and why>" --type blocker\`.
   - \`note\` is the CATCH-ALL — anything useful that is not \`code_change\` / \`decision\` /
     \`blocker\` goes in as \`note\`, with \`--meta\` for unusual structure. There is deliberately
     NO \`other\` type. NEVER write \`status_change\`: the server authors it on every transition.
3. For EACH task, write \`agent_instructions\` a zero-context execute-agent can run from
   alone: a one-line SUMMARY / outcome of the task; the OrbitMap context + the specific doc
   slugs + the files/acceptance it needs; if it is blocked, a one-line "depends on TS-x:
   <why>"; and its TESTS (the existing tests that protect it, what to add only for an
   unprotected guarantee, and how to run them), under the test policy:
${testPolicy('   ')}
4. Add ONE intent-level test that proves the whole outcome is delivered, under the test
   policy: name the existing tests or a live run that already prove it; write a new test
   only for a cross-task guarantee nothing protects.
5. Wire ordering — \`orbitmap dep add TS-a TS-b\` (a depends on b) — for every dependency,
   matching the "depends on" line you put in the task's instructions.
6. COVERAGE GATE (hard): walk the design element by element and confirm each maps to a
   task, and that the task set as a whole delivers the outcome. If anything is uncovered,
   add or fix tasks and re-check. Do NOT proceed while a gap remains.
7. Write cross-task PLANNING NOTES + a short SUMMARY to the intent \`plan\` field —
   \`orbitmap intent update IN-x --plan "<notes>"\`: decisions valid for all tasks,
   sequencing rationale, and the coverage argument. Start the field with "# Summary"
   — a paragraph summing up the whole field — then the body. The server reads that section
   as the field's TL;DR and flags a field written without one.
   This REPLACES any seed notes that were in the field — you have already absorbed them.
8. Ensure a final DOC-UPDATE task exists: after the implementation is done and all tests
   are green, update the OrbitMap documentation (see the \`orbitmap-docs\` skill).
9. SELF-REVIEW the plan with fresh eyes (see the Self-review section) and fix issues inline.
10. FULL CYCLE: present the plan (tasks + areas + tests + the coverage argument) and get the
    user's approval before creating anything. FAST TRACK: skip; create immediately (step 11).
11. FULL CYCLE: on approval, create the tasks + dependency edges, then SHOW the created
    tasks in the terminal (display number · title · area · its dependencies) so the user
    sees exactly what landed; write the plan field; advance the intent \`plan → build\`
    carrying this gate's entries — \`--log <type>:<content>\` is REPEATABLE, and
    \`plan → build\` takes \`decision\` (task shape) + \`note\` (resume point):
    \`orbitmap intent update IN-x --status build --log decision:"<task-shape decision + why>" --log note:"<resume point>"\`
    (a transition carrying no \`--log\` is REFUSED with 422 and writes nothing); and offer
    the \`orbitmap-execute\` skill by name so the user can approve and start execution right
    away — do NOT auto-chain into it yourself.
    FAST TRACK: create the tasks with \`--status backlog\` + dependency edges, write the
    plan field, and keep the intent at \`plan\` — the tasks must not be runnable before the
    user approves. Show the CHECKPOINT DIGEST — the one review the user gets for design and
    plan together:
      1. the accepted outcome lines;
      2. the design \`# Summary\` (with its MODE line);
      3. "Decisions made for you": the design doc's "Decisions for review" plus the plan's
         decisions (task shape, sequencing, areas), each with its rejected alternative;
      4. open risks;
      5. the created task list (number · title · area · dependencies), collapsed at the end.
    Two exits. APPROVED → advance \`plan → build\` with the same \`--log\` entries as above —
    this releases the tasks to execution — and offer \`orbitmap-execute\` by name; do NOT
    auto-chain. CORRECTIONS → apply them: edit the design/plan fields, update or cancel
    tasks (\`orbitmap status TS-x cancelled\`, new \`orbitmap create … --status backlog\` where
    needed — there is no move), log each correction as \`decision\` with what it reversed
    and why, then show the full digest again (all five items), marking what changed.

## Self-review
Before presenting, read the plan with fresh eyes — this is where a weak plan is caught:
- **Placeholders?** Every task's instructions must be concrete: real files, real
  acceptance, named tests. No "TBD", "add tests", "handle edge cases", or "similar to
  above" without the specifics. Fix inline.
- **Coverage holds?** Re-walk the design — every element still maps to a task, and the set
  still delivers the outcome.
- **Consistent?** What a task produces (names, interfaces, files) matches what its
  dependents consume; the dependency edges form a sane DAG with no cycles.
- **Right-sized?** Each task is independently testable — not a multi-day monolith, not a
  trivial sliver a reviewer couldn't meaningfully gate.
Fix any issue inline; no need to re-review — just fix and move on.

## Process flow
\`\`\`dot
digraph orbitmap_plan {
    "Gather context: design + outcome + docs + neighbourhood" [shape=box];
    "Design solid enough to plan?" [shape=diamond];
    "Step aside to orbitmap-design" [shape=box];
    "Decompose into a flat list of tasks, each in the correct area" [shape=box];
    "Log decisions passing the keep/drop test, as they land" [shape=box];
    "Per task: summary + context/doc-grounded instructions + tests + depends-on line" [shape=box];
    "Add one intent-level test" [shape=box];
    "Wire dependency edges" [shape=box];
    "Coverage complete? (every design element to a task)" [shape=diamond];
    "Write plan-field notes + summary" [shape=box];
    "Add doc-update-after-green task" [shape=box];
    "Self-review the plan (placeholders / coverage / consistency / size)" [shape=box];
    "User approves the plan?" [shape=diamond];
    "Create tasks + dependency edges in OrbitMap" [shape=box];
    "Show the created tasks in the terminal" [shape=box];
    "Advance status plan to build, with --log entries (refused if none)" [shape=box];
    "Offer orbitmap-execute (approve to start execution)" [shape=doublecircle];

    "Gather context: design + outcome + docs + neighbourhood" -> "Design solid enough to plan?";
    "Design solid enough to plan?" -> "Step aside to orbitmap-design" [label="no"];
    "Design solid enough to plan?" -> "Decompose into a flat list of tasks, each in the correct area" [label="yes"];
    "Decompose into a flat list of tasks, each in the correct area" -> "Log decisions passing the keep/drop test, as they land";
    "Log decisions passing the keep/drop test, as they land" -> "Per task: summary + context/doc-grounded instructions + tests + depends-on line";
    "Per task: summary + context/doc-grounded instructions + tests + depends-on line" -> "Add one intent-level test";
    "Add one intent-level test" -> "Wire dependency edges";
    "Wire dependency edges" -> "Coverage complete? (every design element to a task)";
    "Coverage complete? (every design element to a task)" -> "Decompose into a flat list of tasks, each in the correct area" [label="no, add tasks"];
    "Coverage complete? (every design element to a task)" -> "Write plan-field notes + summary" [label="yes"];
    "Write plan-field notes + summary" -> "Add doc-update-after-green task";
    "Add doc-update-after-green task" -> "Self-review the plan (placeholders / coverage / consistency / size)";
    "Self-review the plan (placeholders / coverage / consistency / size)" -> "User approves the plan?";
    "User approves the plan?" -> "Decompose into a flat list of tasks, each in the correct area" [label="no, revise"];
    "User approves the plan?" -> "Create tasks + dependency edges in OrbitMap" [label="yes"];
    "Create tasks + dependency edges in OrbitMap" -> "Show the created tasks in the terminal";
    "Show the created tasks in the terminal" -> "Advance status plan to build, with --log entries (refused if none)";
    "Advance status plan to build, with --log entries (refused if none)" -> "Offer orbitmap-execute (approve to start execution)";
}
\`\`\`
In fast track the approval diamond is the checkpoint digest, shown after the tasks are created as \`backlog\`.

## Before you hand off
- **Coverage?** Every design element maps to a task, and the set delivers the outcome.
- **Tests?** Every task has tests; one intent-level test proves the outcome.
- **Self-contained?** Every task's instructions carry summary + OrbitMap context + doc pointers
  + acceptance + any depends-on line — runnable by a zero-context agent.
- **No placeholders?** Self-review done; no vague/TBD instructions remain.
- **Areas?** Each task in the right area, and the intent's areas declared
  (\`intent update --areas\`) to match the placements.
- **Dependencies?** OrbitMap dep edges wired AND named in the dependent tasks' instructions.
- **Plan field?** Cross-task notes + a summary written to the intent \`plan\` field.
- **Doc-update?** A doc-update-after-green task is in the plan.
Then create the tasks + edges, SHOW them in the terminal, advance \`plan → build\`, and offer
\`orbitmap-execute\` — never auto-chain. In fast track: create them as \`backlog\`, show the
checkpoint digest, and advance only on its approval.

## Planning entities (reference)
For general planning outside a single design (setting up missions, capturing ideas,
triaging issues):
- **Missions:** \`orbitmap mission list|show MS-x\`; \`orbitmap mission create "name"
  [--outcome "…"] [--end-date d]\`; \`orbitmap mission status MS-x
  active|completed|cancelled\` (activating fails while another is active — complete/cancel
  it first); \`orbitmap mission link|unlink MS-x --type task|issue|idea|intent --id <uuid>\`
  (the linked object goes by UUID — this endpoint rejects display numbers). A mission status
  change takes the same repeatable \`--log <type>:<content>\` and is refused (422) without
  at least one entry — \`cancelled\` above all needs its \`decision:"<why abandoned>"\`.
  \`orbitmap log MS-x "…" --type …\` logs against a mission outside a transition.
- **Intents:** \`orbitmap intent create "name" [--outcome "…"] [--design "…"] [--plan "…"]\`
  (there is no \`--mission\` flag — attach after creation with \`orbitmap mission link MS-x
  --type intent --id <uuid>\`), statuses new → design → plan → build → done (or
  cancelled). The
  \`outcome\` is the north star, \`design\` the agreed solution, \`plan\` the agreed build
  plan — produced by the \`orbitmap-brainstorm\` / \`orbitmap-design\` / \`orbitmap-plan\`
  gates respectively.
- **Ideas (opportunities, not problems):** \`orbitmap idea add "…" [--priority p]\`;
  \`orbitmap idea list\`; promote by analysing the codebase, then \`orbitmap create "title"
  --intent …\` referencing the idea, then \`orbitmap idea status ID-x --status used\` (or \`rejected\`).
- **Issues (problems):** \`orbitmap issue register "title" --severity
  critical|high|medium|low [--description "…"]\`; \`orbitmap issue status IS-x
  investigating\`; resolve with a fix task via \`orbitmap issue resolve IS-x --resolved-task TS-y
  --resolution "…"\` (or \`wont_fix\` / \`duplicate\` with a reason).

## Rules
- Cover the whole design — the coverage check is a HARD GATE; never hand off with a gap.
- Flat tasks only — no subtasks; express structure through dependencies.
- Every task carries its tests; the intent carries one outcome-proving test.
- Every task's \`agent_instructions\` are self-contained for a zero-context agent (summary +
  OrbitMap context + doc pointers + acceptance + any depends-on line). No placeholders.
- Wire dependencies as OrbitMap edges AND name them in the dependent tasks' instructions.
- Place each task in the correct area; derive it from the work, not the current directory.
- Declare the intent's areas during decomposition (\`orbitmap intent update IN-x --areas\`) —
  task placement decisions are the area list.
- Self-review the plan before presenting; fix placeholders/coverage/consistency inline.
- Write cross-task notes + a summary to the intent \`plan\` field.
- Log \`decision\` entries that pass the keep/drop test (Flow step 2) as they are agreed, never
  batched; \`blocker\` whenever progress stops — an abandoned session must still leave a record.
- The \`plan → build\` transition must carry the gate's entries as repeatable
  \`--log <type>:<content>\` — \`decision\` (task shape) + \`note\` (resume point); without at
  least one it is refused (422) and nothing is written. Never author \`status_change\` — the
  server writes it.
- Include a doc-update-after-green task in every plan.
- Create the tasks + edges and SHOW them in the terminal (after plan approval in full
  cycle; immediately, as \`backlog\`, in fast track).
- Advance \`plan → build\` only after the user has approved the plan (full cycle) or the
  checkpoint digest (fast track).
- Never auto-chain into execution — offer \`orbitmap-execute\` and stop.`;

// ── Skill: orbitmap-brainstorm — self-contained, needs no other skill plugin ──

export const SKILL_BRAINSTORM_FRONTMATTER = `---
name: orbitmap-brainstorm
description: >
  Brainstorming an idea into an agreed outcome in OrbitMap — the first gate of the
  product-building flow, run as a natural thinking-partner conversation. You MUST use this
  before any creative work — creating features, building components, adding functionality,
  or modifying behavior. It explores intent, requirements and constraints one question at a
  time until the outcome is AGREED, writes that outcome to the intent's outcome field, and
  files useful asides to the design (and, when relevant, plan) fields for the later gates.
  Use for "I have an idea", "brainstorm this", "let's think through X", "what should we
  build/do about X", shaping an intent's outcome, or an intent at \`new\` status. Requires
  the \`orbitmap\` core skill.
---`;

export const SKILL_BRAINSTORM_BODY = `# Framing an idea into an outcome

## Goal
Produce the intent's OUTCOME — a short statement of WHAT should change and WHY, that the
user actually agrees to. That agreed outcome is this gate's deliverable; the design and
plan are later gates' jobs.

**Interface:** every action below is an OrbitMap operation — run the \`orbitmap\` CLI command
shown; \`orbitmap <cmd> --help\` is the authority. Never edit the workspace data files directly.

## From idea to agreed outcome
This is the FIRST gate of OrbitMap's product-building flow, and it is a natural
conversation — you are a thinking partner, not a form. Turn a raw idea into an outcome the
user actually AGREES to; that agreement is the ONE thing you must reach before moving on.
You are deciding WHAT should change and WHY — not designing the solution, not starting to
build. As the conversation flows it will wander into HOW and into build-order; do not block
on those — capture them as notes filed to the right downstream field (design or plan) and
steer gently back to the outcome. The agreed outcome plus those routed notes are the baton
you hand to \`orbitmap-design\` (and, through the plan field, to \`orbitmap-plan\`).

## Key principles
- **Thinking partner, not a form.** Follow the conversation and reflect back to converge —
  do not interrogate. The ONE thing you must reach is an AGREED OUTCOME; everything else
  useful gets captured for later, never blocked on.
- **Gate before build.** No feature, component, or behavior change starts before the
  outcome is agreed and written to OrbitMap. For anything that changes behaviour, "too
  simple to frame" is exactly where unexamined assumptions cost the most — a one-sentence
  outcome is still an outcome. Genuinely small self-contained work (a typo, a copy tweak,
  an obvious one-file fix) is a task, not an intent; see the \`orbitmap\` skill's
  task-or-intent test.
- **The outcome is an agreement, not your guess.** It is the user's, in the user's words.
  Never advance on an assumed or half-agreed outcome.
- **One question at a time.** Refine by dialogue, never a questionnaire dump.
- **Prefer multiple choice — open questions are a LAST RESORT.** When a question's options
  can be enumerated, ALWAYS offer them as a multiple choice with a recommended default; ask
  an open-ended question only when the option space genuinely cannot be enumerated. Always
  include a free-text "or something else — tell me" escape.
- **Ask sparingly — earn every question.** Before asking: (1) answer it yourself from the
  idea, the context and the repo — never ask what you can already determine; (2) drop it if
  the answer would not change the outcome; (3) batch tightly-related micro-decisions into
  ONE question. Prefer proposing a sensible default for the user to correct over an open
  interrogation. Aim for the few highest-leverage questions — "one question at a time" sets
  the pace, not the total count.
- **Answer before asking.** When the user's turn contains a question, answer it first —
  completely — before asking your own. Never return a question with a question; an
  unanswered user question makes every next question feel like an interrogation.
- **Lead with a recommendation.** Present options and the outcome conversationally, leading
  with the option you recommend and WHY — never a flat, neutral menu with no steer.
- **YAGNI.** Cut every want that does not serve the outcome; a smaller outcome ships.
- **Capture the user's opinions faithfully — and mark them as the user's.** Label the
  user's notes as user notes in whichever field they land (design or plan); the design and
  plan gates treat user-marked notes as their highest-priority input, so do not paraphrase
  away their intent. You may add your own notes too — keep them clearly separate.
- **Route notes by type (light-touch).** As the conversation surfaces useful asides, file
  them to the field that will use them: HOW / tech / UX → the **design** notes; build-order
  / task ideas / execution risks → the **plan** notes; WHAT / WHY stays in the outcome.
  Capture the obvious and steer back — do not over-police a flowing conversation. Feeding
  the plan field is OPTIONAL: only when the chat actually produced build-order material.
- **Ground in verified reality — never frame on assumptions.** Before framing, verify the
  idea against the actual repo and tracker, not the plan doc's or the user's claim: is this
  already built or partially shipped, is a prerequisite phase actually done, do the named
  entities exist? A wrong premise wastes the whole design and build that follow.
- **Framing precedes design precedes build.** You decide WHAT and WHY here; HOW is the
  design gate's job. For every point, ask "would a different answer change WHAT ships, or
  only HOW it is built?" — route HOW answers (assets, routes, component structure, exact
  validation) into the design notes, never into the agreed outcome. Do not slip into
  solutioning.

## Outcome lines

One promise per line, written as the user would read it in release notes. Subject is
the user, a named role, or the product acting for the user — never "you", "we", "I",
the team, the code or the field. Shape: "(user) can (do what)" or
"(product) no longer (pain)".

Sources: the outcome field first; when it is thin, the work log's decision and
release-note entries; never the design or plan.

Each line passes six tests, or is rewritten / moved:
  NOTICE    — would a user notice it without reading code, tests or the tracker?
              (nothing changes → Out of scope)
  STRANGER  — would a new customer understand it? (no keys, dates, "decided by")
  CODE      — no file, class, column, endpoint, flag, or surface list shown for
              coverage; one surface may be named when the behaviour lives only there
              (mechanism → What changes or design)
  ONE-THING — one promise; a second clause may only say why it matters or what it
              replaces — "and", a semicolon joining two promises, a second field or
              view → split or drop
  ACTOR     — every verb has one unambiguous doer (the user accepts, the system
              tests); no "opens/gets/begins" where a person or the system could be meant
  REFERENT  — nothing points outside the line: no "this", "it", "lists", "the field"
              without naming which

1–7 lines, ≤160 chars each: title, one line of description, the user type in brackets
at the end. Highest impact to the user or product first. More than 7 on a new intent →
propose a second intent; on an already-built intent → merge the lowest-impact lines.

User type: [user] anyone working in OrbitMap; [customer] the account owner's view —
security, data, billing, upgrade notices; [internal] only your own team notices.
An all-[internal] list is allowed; never force a user line.

Examples:
  Bad:  "TaskDetail's unlocked taskId allowing cross-account read+write (IS-abc123) closes"
  Good: "No one can open or edit a task from another account, even with its link. [customer]"
  Bad:  "DB enum + Postgres triggers, Agent API + fixtures, UI and CLI carry 'cancelled'"
  Good: "A task can be cancelled instead of being marked done with a disclaimer. [user]"
  Bad:  "You can write work-log entries on an issue, same as on a task."
  Good: "A user can write work-log entries on an issue, same as on a task. [user]"

If the user's shorthand can be read two ways, still propose the line and end it with
"? <question>"; a "?" line never enters the field. No input to work from → say so and
ask what should change and for whom; never invent.

Propose the list in the terminal in this exact format:

\`\`\`
# Outcomes list
1. <outcome line> [user]
2. <outcome line> [internal]
\`\`\`

Keep this shape in the field — numbered \`1.\`..\`N.\`, no bullets, unindented, nothing between the
heading and the list — or the server refuses the transition. The user accepts or comments;
refine and re-propose until the user accepts the whole list. Then re-read each
accepted line as a customer reading the changelog email; flag any line that can still
be read two ways. Write only the accepted lines, renumbered 1..N with no gaps, as the first paragraph
of the outcome field.

## Flow
1. Gather context — each item only if not already held (see Known context in the
   \`orbitmap\` skill).
   - Ensure session focus (see Session focus in the \`orbitmap\` skill): a valid focus
     file means NO context call; missing or invalid → one \`orbitmap context\` call
     supplies the matching material. The focus plus \`orbitmap intent show IN-x\` already
     carry the workspace, mission, the nearby recently-used and open intents, and the
     target intent; read any referenced idea (ID-) too.
   - Check the repo itself — relevant files, docs, recent commits — when the outcome
     touches existing code and to get all the context.
   - Skim the available knowledge — the doc lists (\`available_docs\` across areas,
     \`workspace_knowledge\`, \`orbit_docs\`), from the intent context if present, else
     \`orbitmap docs\`. METADATA only (title / context / sections_count) — do not read bodies
     here. Note which docs are relevant and record their slugs in the design notes.
   - Know the neighbourhood (status matters): the MISSION's outcome + status (does this
     intent serve a still-active mission?) and the SIBLING intents under that mission/orbit
     with their outcomes + statuses — from the intent context if present, else
     \`orbitmap mission show MS-x\` / \`orbitmap intents\`. Reconcile or link rather than frame
     a duplicate/conflicting outcome — and never declare "no duplicate" from TL;DRs alone:
     fetch the 1–3 nearest candidates' bodies (\`orbitmap intent show IN-x --no-logs\`)
     first. Ignore siblings that are \`done\`/\`cancelled\`.
   - Verify the premise before framing: is this already built or partially shipped, is any
     prerequisite phase actually complete, do the named entities exist? Grep migrations /
     commits / the tracker — frame on what is true NOW, not on the plan doc's claim.
2. Clarify the idea into an outcome, ONE question at a time — the real goal, what changes
   and for whom, what success looks like, the constraints. As you go, capture the user's
   opinions, preferences and context as notes; these outrank your own ideas in the design
   stage, so record them faithfully.
${worklogKeepDropTest('   ')}
   - LOG IT THE MOMENT IT PASSES, not batched at the end: \`orbitmap log IN-x "<what was
     decided and why>" --type decision\`. An abandoned session must still leave its decisions
     recorded. If the intent does not exist yet, create it (step 4) at the first passing
     answer and log from then on.
   - Progress stops (missing access, an unanswerable question, a conflicting intent) →
     \`orbitmap log IN-x "Blocked: <what stopped and why>" --type blocker\`.
   - \`note\` is the CATCH-ALL — anything useful that is not \`code_change\` / \`decision\` /
     \`blocker\` goes in as \`note\`, with \`--meta\` for unusual structure. There is deliberately
     NO \`other\` type. NEVER write \`status_change\`: the server authors it on every transition.
3. Propose the OUTCOME LINES in the terminal (see Outcome lines) together with what is
   explicitly OUT of scope and how success will be checked. The user accepts or comments;
   refine and re-propose until the user accepts the whole list — never proceed on a vague
   or assumed outcome, and never write a line the user has not accepted.
4. Persist (create or refine). Update an existing unprocessed intent, or create one:
   \`orbitmap intent update IN-x --outcome "<agreed outcome>" [--design "<design notes>"] [--plan "<plan notes>"]\`
   / \`orbitmap intent create "<name>" --outcome "<agreed outcome>" [--design "…"] [--plan "…"]\`.
   Write the outcome field in the template: "# Outcomes list" holding ONLY the accepted
   lines (see Outcome lines), "# Why", then the chapters — What changes and Alternatives
   rejected optional; Out of scope, Success check and Source obligatory — ending with
   "## Source" carrying "Outcomes accepted by <who> on <YYYY-MM-DD>". Soft ceiling
   ~1,500 words: above it, move material to design or plan. Design and plan notes start
   with "# Summary", a paragraph summing up the whole field, then the body. The server
   returns the outcomes list as the intent's TL;DR and refuses \`new → design\` without an
   accepted list.
   Route the captured notes by type —
   HOW / tech / UX → the **design** field; build-order / task ideas / execution risks → the
   **plan** field (OPTIONAL — only if the conversation produced any). Mark the user's notes
   as the user's in both fields; you may add your own, kept separate. The design gate reads
   the design notes and the plan gate reads the plan notes, each as its highest-priority
   input.
   - A freshly created intent joins your session focus by its handle — no context call.
   - OPTIONALLY declare the intent's areas when the conversation already made the touched
     repos obvious — \`orbitmap intent update IN-x --areas <slug>,<slug>\`; otherwise leave
     the declaration to the design and plan gates, which own it.
   - If you promoted an OrbitMap idea, mark it used: \`orbitmap idea status ID-x --status used\`.
5. Pick the mode (see Mode in the \`orbitmap\` skill). Mark scope, cost/time, visible UX and
   user data as agreed / not applicable / open from what this session — including the
   discussion that preceded the skill — actually said, and check that the shape of the
   solution is agreed. A category never discussed is OPEN (not inferred from size or kind);
   NOT APPLICABLE needs a concrete reason; visible UX includes CLI flags and output. None
   open and the shape agreed → fast track; two or more open, or the shape not agreed →
   full cycle, no question; exactly one open (or unsure) → ask once, naming the gap, and
   recommend fast track only if the answer would close it: "We have a concrete plan already — shall I design and plan it
   autonomously and show you one digest (recommended), or run the full cycle with
   questions at each gate?" Record it: \`orbitmap log IN-x "Mode: fast track — <why, with
   the four categories>" --type decision\` (or "full cycle"), one line \`MODE: fast track —
   <why>\` / \`MODE: full cycle — <why>\` as the first line under the design notes' \`# Summary\`
   (write or re-write the design field with \`orbitmap intent update IN-x --design …\`; if
   step 4 wrote no notes, write a \`# Summary\` holding just the MODE line), and \`mode\` in the focus file. In fast track, brainstorm's own questions are limited to gaps in the plan
   the user brought.
6. Advance the lifecycle, carrying this gate's entries — \`--log <type>:<content>\` is
   REPEATABLE and \`new → design\` is decision-heavy (why this outcome, what is out of scope):
   \`orbitmap intent update IN-x --status design --log decision:"<why this outcome>" --log decision:"<what is out of scope>"\`.
   A transition carrying no \`--log\` is REFUSED (422) and writes nothing — not the status,
   not an entry — so this is not optional.
7. FULL CYCLE: ask the user whether to review the outcome further or start designing —
   offer the \`orbitmap-design\` skill by name. Do NOT auto-chain. FAST TRACK: say in one
   line that you are now designing and planning autonomously and continue into the
   \`orbitmap-design\` skill.

## Process flow
\`\`\`dot
digraph orbitmap_brainstorm {
    "Gather context: OrbitMap (intents / idea) + repo (files, docs, commits)" [shape=box];
    "Clarify idea into an outcome, one question at a time" [shape=box];
    "Log decisions passing the keep/drop test, as they land" [shape=box];
    "Capture user opinions / context as notes" [shape=box];
    "Propose outcome lines in the terminal" [shape=box];
    "User accepts the whole list?" [shape=diamond];
    "Create or refine intent: accepted lines + template chapters" [shape=box];
    "Route notes to design/plan fields by type (marked as the user's)" [shape=box];
    "Promote referenced idea to used" [shape=box];
    "Advance status new to design, with --log entries (refused if none)" [shape=box];
    "Offer orbitmap-design (review or design?)" [shape=doublecircle];

    "Gather context: OrbitMap (intents / idea) + repo (files, docs, commits)" -> "Clarify idea into an outcome, one question at a time";
    "Clarify idea into an outcome, one question at a time" -> "Log decisions passing the keep/drop test, as they land";
    "Log decisions passing the keep/drop test, as they land" -> "Capture user opinions / context as notes";
    "Capture user opinions / context as notes" -> "Propose outcome lines in the terminal";
    "Propose outcome lines in the terminal" -> "User accepts the whole list?";
    "User accepts the whole list?" -> "Propose outcome lines in the terminal" [label="comments, refine"];
    "User accepts the whole list?" -> "Create or refine intent: accepted lines + template chapters" [label="yes"];
    "Create or refine intent: accepted lines + template chapters" -> "Route notes to design/plan fields by type (marked as the user's)";
    "Route notes to design/plan fields by type (marked as the user's)" -> "Promote referenced idea to used";
    "Promote referenced idea to used" -> "Advance status new to design, with --log entries (refused if none)";
    "Advance status new to design, with --log entries (refused if none)" -> "Offer orbitmap-design (review or design?)";
}
\`\`\`
In fast track the final node continues into orbitmap-design instead of offering it.

## After the outcome
Before handing off, review the agreed outcome with fresh eyes:
- **Vague or assumed?** Is it concrete and in the user's words, or did you fill gaps? Fix.
- **Unmeasurable?** Can you tell when it is met? If not, sharpen the Success check.
- **Every line clean?** Re-run the six tests on each accepted line; a line that fails is
  rewritten and re-accepted, never silently changed.
- **Too big?** If it needs several independent designs, decompose into sibling intents and
  frame the first — do not hand design an outcome that is really three outcomes.
Then write it (Flow step 4), advance \`new → design\`, and hand the baton to
\`orbitmap-design\` — never auto-chain in full cycle; in fast track continue into it after
the one-line notice. The mode is picked at Flow step 5.

## Rules
- One question at a time — never dump a checklist of questions on the user in one turn.
- The outcome is an AGREEMENT, not your guess: never advance to \`design\` status until the
  user has agreed the outcome in words.
- Mark the user's notes as the user's in whichever field they land (design or plan): the
  design and plan gates treat user-marked notes as highest-priority input. Add your own
  notes too, kept clearly separate.
- Route notes by type (light-touch): HOW/tech/UX → design field; build-order/task/risk →
  plan field (optional); WHAT/WHY stays in the outcome. Capture and steer back; do not
  over-police the conversation.
- Log \`decision\` entries that pass the keep/drop test (Flow step 2) as they land, never
  batched; \`blocker\` whenever progress stops — an abandoned session must still leave a record.
- The \`new → design\` transition must carry the gate's entries as repeatable
  \`--log <type>:<content>\`; without at least one it is refused (422) and nothing is written.
  Never author \`status_change\` — the server writes it.
- Create-or-refine: reuse an existing unprocessed intent instead of creating a duplicate.
- Ground the outcome in verified repo/tracker reality, not the plan doc or a stated claim —
  check it is still needed and still undone before framing.
- Keep the outcome WHAT/WHY: the accepted lines say WHAT, the Why chapter says WHY; name
  what is OUT of scope and how success is checked; push HOW answers into the design notes.
- Only accepted lines enter the field — no proposed lines, no "?" lines, no
  proposed/accepted marks; the acceptance record under Source is the user's consent.
- If the intent already has an agreed outcome (status \`design\` or later), step aside and
  point at \`orbitmap-design\` — do not re-frame a settled outcome.
- Never auto-chain into designing after framing in full cycle — always ask first; in fast
  track, continue after the one-line notice.`;

// ── Skill: orbitmap-design — self-contained, needs no other skill plugin ──

export const SKILL_DESIGN_FRONTMATTER = `---
name: orbitmap-design
description: >
  Designing an intent's solution in OrbitMap — the second gate of the product-building
  flow (after brainstorm): turns an agreed outcome into an approach,
  technical spec, and UX (when there's UI), one question at a time, then writes the
  result to the intent's design field. Use for "design this intent", "let's design X", or
  an intent entering \`design\` status. Use it once the outcome is agreed; if the outcome is
  still missing or vague, step aside to \`orbitmap-brainstorm\` first. Requires the
  \`orbitmap\` core skill.
---`;

export const SKILL_DESIGN_BODY = `# Designing an intent's solution

## Goal
Produce the intent's DESIGN — a buildable, code-grounded markdown doc (approach, technical
spec, UX where there's UI) that a plan can be built from. That design doc is this gate's
one deliverable.

**Interface:** every action below is an OrbitMap operation — run the \`orbitmap\` CLI command
shown; \`orbitmap <cmd> --help\` is the authority. Never edit the workspace data files directly.

## The outcome is the north star
An intent's \`outcome\` is why the design exists — the design's only job is to bring that
outcome to life. Read it and internalize it before anything else; every question you ask
and every section you write must trace back to it. If the outcome is missing, or too
vague to design against, STOP. The framing gate comes before the solution gate: if the
outcome is missing or still vague (intent at \`new\`), step aside to \`orbitmap-brainstorm\` to
settle it first — do not design a solution for an outcome that is not solid yet.

## The framing notes are your highest-priority input
When the \`orbitmap-brainstorm\` gate ran first, the intent's \`design\` field arrives holding
framing notes — NOT a design doc: the user's notes (marked as the user's) plus any notes
the framing agent added. Read them FIRST. The USER-marked notes are your HIGHEST-PRIORITY
input — they outrank your own ideas and the agent notes; treat the agent notes as normal
input. Absorb all of them — honor and reflect them in the design you build — then let your
finished design doc REPLACE them in the field (absorb, then replace). If the field already
holds a real design doc instead of raw notes, treat it as existing design to refine.

## Key principles
- **Serve the outcome.** Every question and every section traces back to the outcome; if
  it does not, cut it or go fix the outcome first.
- **Anchor every question to an outcome.** Open each question with the outcome it
  serves, quoted by number and short title — "For outcome 3 (verified outcomes get a
  done check): what does the mark mean at review, and what does done require?" — so
  the user always knows which promise the decision shapes. A question that fits no
  outcome is a sign the outcome list is incomplete: raise that, do not ask the question.
- **One question at a time.** Refine by dialogue, never a questionnaire dump.
- **Prefer multiple choice — open questions are a LAST RESORT.** When a question's options
  can be enumerated, ALWAYS offer them as a multiple choice with a recommended default; ask
  an open-ended question only when the option space genuinely cannot be enumerated. Always
  include a free-text "or something else — tell me" escape.
- **Ask sparingly — earn every question.** Before asking: (1) answer it yourself from the
  outcome, the notes and the repo — never ask what you can already determine; (2) drop it
  if the answer would not change the design; (3) batch tightly-related micro-decisions into
  ONE question. Prefer proposing a sensible default for the user to correct over an open
  interrogation. Aim for the few highest-leverage questions — "one question at a time" sets
  the pace, not the total count.
- **Answer before asking.** When the user's turn contains a question, answer it first —
  completely — before asking your own. Never return a question with a question; an
  unanswered user question makes every next question feel like an interrogation.
- **Lead with a recommendation.** When you propose approaches or technical options, lead
  with the one you recommend and WHY — never a flat, neutral menu with no steer.
- **YAGNI.** Cut every part of the design that does not serve the outcome; a smaller
  design ships.
- **Ground the spec in verified current code — never assume.** Read/grep every file and
  behavior you rely on before asserting it; a design with a false claim about the code
  misleads the builder and is worse than none. Carry nothing forward from the outcome stage
  unchecked.
- **Concrete and verbatim.** Name the exact files, classes, schemas/tokens and locked copy —
  not prose behavior — so a builder can execute the design without re-deriving it.
- **Ground every proposal in the existing codebase.** Follow the patterns already there;
  name the real files and classes; do not invent structure the repo does not use.

## Working in existing codebases
Explore the current structure BEFORE proposing anything, and follow the patterns already
there — the canonical CRUD module, the sibling component you are mirroring, the existing
route. Name the concrete files and classes your design will touch or create, each grounded
in the equivalent existing pattern, so the design is buildable without re-derivation. Where
existing code in your path has a real problem (a file grown too large, a tangled boundary),
include a targeted fix as part of the design — but never propose unrelated refactoring;
stay focused on what serves this outcome.

## Design for isolation and clarity
Break the solution into small units that each have ONE clear purpose, communicate through
well-defined interfaces, and can be understood and tested independently. For each unit you
should be able to say what it does, how it is used, and what it depends on. Two tests: can
someone understand what a unit does without reading its internals, and can you change its
internals without breaking its consumers? If not, the boundaries need work. Smaller,
well-bounded units are easier to build, review, and reason about.

## Flow
1. Gather context — each item only if not already held (see Known context in the
   \`orbitmap\` skill).
   - Ensure session focus (see Session focus in the \`orbitmap\` skill) — the intent you
     are designing joins the focus by its handle; no context call while the focus file is
     valid. \`orbitmap intent show IN-x\` → the outcome and the design field. If the design
     field holds framing notes, absorb them as highest-priority input (see above).
   - Check the repo — relevant files, existing patterns, docs, recent commits. You design
     against real code, so read it before proposing.
   - Pull the relevant OrbitMap docs: from the doc lists (\`available_docs\` /
     \`workspace_knowledge\` / \`orbit_docs\` — in the intent context if present, else
     \`orbitmap docs\`, plus any slugs the framing notes flagged), READ the bodies that matter
     with \`orbitmap doc <slug>\` (TOC → section → full) to ground the spec. Metadata is not
     enough at the design gate.
   - Know the neighbourhood (status matters; skip when brainstorm in this session already
     checked it): the MISSION's outcome + status (the design
     must serve it), the SIBLING intents under the mission/orbit with their statuses, and
     the intent's OWN tasks + issues with statuses — from the intent context if present,
     else \`orbitmap mission show MS-x\` / \`orbitmap intents\` / the intent's linked items.
     Design AROUND existing tasks — never silently re-decompose work that already exists.
   - Verify, do not assume: Read/grep each "existing" file, route or component before you
     rely on it, and re-check any claim the outcome stage carried forward.
2. FULL CYCLE: clarify ONE question at a time, each anchored to the outcome — "to achieve <outcome>,
   how should X work?" Cover technical decisions, UX (only if the intent has UI), edge
   cases, data/API shape. Continuously check whether the emerging design actually delivers
   the outcome, and surface any gap where it would not. Capture the user's decisions and
   the reasoning behind them as you go — those decisions are part of the design.
   FAST TRACK: skip the dialogue; decide each point yourself from the outcome, the notes
   and the repo, log decisions that pass the keep/drop test as today, and interrupt only
   when a human-decision category turns out open or the design contradicts the outcome
   (then one question, anchored to the outcome).
${worklogKeepDropTest('   ')}
   - LOG IT THE MOMENT IT IS AGREED, not batched at the end: \`orbitmap log IN-x "<the choice
     and why, incl. what it rules out>" --type decision\`. An abandoned session must still
     leave its decisions recorded.
   - Progress stops (a blocking unknown, missing access, a contradicting design) →
     \`orbitmap log IN-x "Blocked: <what stopped and why>" --type blocker\`.
   - \`note\` is the CATCH-ALL — anything useful that is not \`code_change\` / \`decision\` /
     \`blocker\` goes in as \`note\`, with \`--meta\` for unusual structure. There is deliberately
     NO \`other\` type. NEVER write \`status_change\`: the server authors it on every transition.
3. Explore approaches: propose 2-3 concrete approaches with their trade-offs, lead with the
   one you recommend and WHY, and let the user pick (full cycle) before you spec anything — in fast track pick the
   recommended one yourself and record the rejected ones. YAGNI the
   rest — and record which approaches you weighed and why you rejected them.
4. Draft ONE markdown design doc with these sections, in order (\`# Summary\` starts with
   the \`MODE:\` line carried from the framing notes — "MODE: fast track — <why>" / "MODE:
   full cycle — <why>"; else resolve per Mode (newest mode \`decision\` log line, then the focus file); only when
   none exists anywhere → "MODE: full cycle — not recorded"; the finished doc
   replaces the notes, so this line is the mode's durable record):
   - Outcome (restated)
   - How this design delivers the outcome — MANDATORY: trace the design back to the
     outcome explicitly; never skip this section
   - Approach — the chosen approach and why
   - Key decisions — the decisions taken with the user during design, each with its
     rationale, so no one silently re-litigates or reverses them later
   - Decisions for review — in fast track, every choice made without the user, one line
     with rationale and the alternative rejected; this section feeds the checkpoint digest
     at the end of plan. Omit in full cycle.
   - Technical spec — name the concrete files / classes / components to touch or create,
     each grounded in the existing pattern it mirrors; give exact class/method names,
     schemas/tokens and locked copy for anything UI- or contract-facing, not prose alone
   - UX design (only if the intent has UI)
   - Alternatives considered / rejected — options weighed and declined, and WHY, so a
     future contributor does not re-introduce a declined option
   - Testing / verification approach — the tests to add and the gating commands to run
     (e.g. \`npm test\`, \`make verify\`)
   - Risks / open questions
5. FULL CYCLE: present the draft in sections scaled to their complexity (a few sentences
   when simple, more when nuanced); after each section ask whether it looks right, and get
   the user's approval before writing anything. FAST TRACK: skip; the digest at the end of
   plan is the review.
6. Write it: \`orbitmap intent update IN-x --design "<doc>"\`. Start the field with "# Summary"
   — a paragraph summing up the whole field — then the body. The server reads that section
   as the field's TL;DR and flags a field written without one.
   This REPLACES any framing
   notes that were in the field — you have already absorbed them into the doc. When the
   spec names the repos the build will touch, declare them on the intent in the same
   update — \`--areas <slug>,<slug>\` — so session-focus matching works from declared data.
7. Advance the lifecycle, carrying this gate's entries — \`--log <type>:<content>\` is
   REPEATABLE and \`design → plan\` is decision-heavy (technical choices, rejected
   alternatives):
   \`orbitmap intent update IN-x --status plan --log decision:"<technical choice + why>" --log decision:"<alternative rejected + why>"\`.
   A transition carrying no \`--log\` is REFUSED (422) and writes nothing — not the status,
   not an entry — so this is not optional.
8. FULL CYCLE: ask whether to review the design further or start planning — offer the
   \`orbitmap-plan\` skill by name. Do NOT auto-chain. FAST TRACK: continue into the
   \`orbitmap-plan\` skill without asking.

## Process flow
\`\`\`dot
digraph orbitmap_design {
    "Gather context: outcome + notes + repo (files, patterns, docs)" [shape=box];
    "Internalize the outcome (north star)" [shape=box];
    "Outcome solid enough to design?" [shape=diamond];
    "Step aside to orbitmap-brainstorm" [shape=box];
    "Clarify one question at a time, anchored to the outcome" [shape=box];
    "Log decisions passing the keep/drop test, as they land" [shape=box];
    "Explore approaches (2-3, recommend, user picks)" [shape=box];
    "Draft the design doc (outcome-delivery trace mandatory)" [shape=box];
    "User approves the draft?" [shape=diamond];
    "Write design field (replaces framing notes)" [shape=box];
    "Advance status design to plan, with --log entries (refused if none)" [shape=box];
    "Offer orbitmap-plan (review or plan?)" [shape=doublecircle];

    "Gather context: outcome + notes + repo (files, patterns, docs)" -> "Internalize the outcome (north star)";
    "Internalize the outcome (north star)" -> "Outcome solid enough to design?";
    "Outcome solid enough to design?" -> "Step aside to orbitmap-brainstorm" [label="no"];
    "Outcome solid enough to design?" -> "Clarify one question at a time, anchored to the outcome" [label="yes"];
    "Clarify one question at a time, anchored to the outcome" -> "Log decisions passing the keep/drop test, as they land";
    "Log decisions passing the keep/drop test, as they land" -> "Explore approaches (2-3, recommend, user picks)";
    "Explore approaches (2-3, recommend, user picks)" -> "Draft the design doc (outcome-delivery trace mandatory)";
    "Draft the design doc (outcome-delivery trace mandatory)" -> "User approves the draft?";
    "User approves the draft?" -> "Clarify one question at a time, anchored to the outcome" [label="no, refine"];
    "User approves the draft?" -> "Write design field (replaces framing notes)" [label="yes"];
    "Write design field (replaces framing notes)" -> "Advance status design to plan, with --log entries (refused if none)";
    "Advance status design to plan, with --log entries (refused if none)" -> "Offer orbitmap-plan (review or plan?)";
}
\`\`\`
In fast track the clarify and approval steps are skipped and the final node continues into orbitmap-plan.

## Format
One markdown document holds both the technical spec and the UX design (when the intent
has UI) — there is no separate field for either. It renders wherever the intent's design
is shown, so write it as a document a human would actually want to read.

## Before you hand off
Review the draft with fresh eyes before you write it:
- **Placeholders?** Any TBD / TODO / vague requirement? Fix them inline.
- **Delivers the outcome?** Does the "how this design delivers the outcome" trace actually
  hold end to end? If there is a gap where it would not, close it.
- **Internally consistent?** Do any sections contradict, or the approach not match the
  spec? Reconcile them.
- **Too big or ambiguous?** If it needs more than one implementation plan, note the split;
  if a requirement reads two ways, pick one and make it explicit.
- **Schema & tenancy guardrails?** For any schema / FK / migration change, verify the repo's own
  data-isolation and migration rules (tenancy, row-level security, triggers) before handing off; and name the gating commands the plan must run.
- **Verified, not assumed?** Is every claim about existing code checked against the repo,
  not recalled? Fix any you have not actually Read/grepped.
- **Concrete enough to build?** Does the Technical spec name real files/classes with exact
  names, schemas and locked copy, and does the doc carry the Key decisions,
  Alternatives-rejected, and Testing sections? If any is missing, it is not ready.
Then write it (Flow step 6), advance \`design → plan\`, and hand the baton to
\`orbitmap-plan\` — never auto-chain in full cycle; in fast track continue into it.

## Rules
- One question at a time — never dump a checklist of questions on the user in one turn.
- If the outcome is missing or vague (intent at \`new\`), step aside to \`orbitmap-brainstorm\`
  first — do not design against an unsettled outcome.
- If the design field holds framing notes from the \`orbitmap-brainstorm\` gate, they are your
  highest-priority input: absorb them, then let the finished doc replace them.
- Every question, and every section of the draft, must serve the outcome; if it does
  not, cut it or go fix the outcome first.
- The "how this design delivers the outcome" section is mandatory, not optional.
- Ground every claim about existing code in an actual Read/grep — never assert from memory.
- Name concrete files/classes to touch in the Technical spec, grounded in the existing
  pattern, with exact names/schemas and locked copy for UI/contract-facing pieces — never
  ship a prose-only spec.
- Capture the user's design decisions with their rationale, and record the alternatives you
  rejected and why.
- Log \`decision\` entries that pass the keep/drop test (Flow step 2) as they are agreed, never
  batched; \`blocker\` whenever progress stops — an abandoned session must still leave a record.
- The \`design → plan\` transition must carry the gate's entries as repeatable
  \`--log <type>:<content>\`; without at least one it is refused (422) and nothing is written.
  Never author \`status_change\` — the server writes it.
- Follow existing codebase patterns; propose no unrelated refactoring.
- Never advance the intent past \`design\` status until the user has approved the draft
  (full cycle); in fast track the draft is reviewed in the plan gate's digest.
- Never auto-chain into planning after writing the design — always ask first in full
  cycle; in fast track continue.`;

// ── Skill: orbitmap-docs ───────────────────────────────────────────────────────

export const SKILL_DOCS_FRONTMATTER = `---
name: orbitmap-docs
description: >
  Reading and updating OrbitMap documents (specs, architecture, guides, decisions).
  Use when the user asks to read, import, or update project documentation tracked in
  OrbitMap. Requires the \`orbitmap\` core skill.
---`;

export const SKILL_DOCS_BODY = `# OrbitMap documents

Documents live at area or workspace level: \`orbitmap docs\` lists every document you can
reach — your areas' documents plus the workspace-level ones — and their metadata (slug,
when to use) already rides the context payload your session focus was matched from (see
Session focus in the \`orbitmap\` skill — ensure, don't re-call).

## Goal
Read and update OrbitMap documents efficiently: pull only the context you need (TOC →
section → full, never dump a whole doc into the conversation), and make every change
through the CLI — never by editing the workspace files directly.

**Interface:** every action below is an OrbitMap operation — run the \`orbitmap\` CLI command
shown; \`orbitmap <cmd> --help\` is the authority. Never edit the workspace data files directly.

## Choosing what to read
\`orbitmap docs\` lists documents with their \`context\` (when the doc is relevant) and
\`sections_count\`. Use context to pick the right document; use sections_count to decide
whether to fetch the TOC first (many sections) or go straight to full.

## Token-efficient reading flow
1. \`orbitmap doc <slug>\` → context + table of contents (cheap).
2. \`orbitmap doc <slug> --section "## Auth"\` → just that section.
3. \`orbitmap doc <slug> --full\` → full content (expensive — last resort).
Use the lightest mode that answers your question. When the CLI reports a local file path
for the full content, read that file instead of printing the content into the
conversation.

## Editing
- Import a new document: \`orbitmap doc-import <title> --file <file.md> --type
  spec|architecture|api|guide|decision|changelog|other [--context "…"]\`. A document
  belongs to a workspace and is linked to any number of areas; zero links means workspace
  scope. It lands area-level by default, resolved from the current directory; pass
  \`--scope workspace\` to link it to no area instead (\`--workspace-id\` says only WHICH
  workspace). Files mode has no area links: every document is workspace-wide;
  \`--scope\` is refused; Postgres (team) workspaces support it and \`doc-share\`.
- Update: \`orbitmap doc-update <slug> --file <file.md> [--context "…"]\` (replaces
  content, bumps version; \`--context\` rewrites the when-to-use hint, and \`doc-patch\`
  takes it too).
- To change an OrbitMap document, ALWAYS go through these commands — NEVER edit files
  inside the OrbitMap workspace/cache directories directly.

## Editing safely — documents have NO revert
- Section ops are the only ops (\`doc-patch --replace-section/--insert-section/
  --delete-section/--append\`); the line-based ones are gone. On a document with an
  unclosed code fence every patch op is REFUSED — repair it with a full \`doc-update\`.
  \`doc-patch --dry-run\` reports the boundaries each op would touch, without writing.
- The section parser is fence-aware: a line-start \`#\` inside a code block is never a
  section boundary, and a patch whose result would leave an unclosed fence is refused.
- After ANY write, re-read the changed section (or TOC for structure) and verify the
  result actually matches what you sent. A bumped version number is not proof.`;

// ── The skill set ──────────────────────────────────────────────────────────────

export interface SkillDef {
  /**
   * Skill name = directory name under the agent's skills directory (`~/.claude/skills/`,
   * `~/.codex/skills/`, or a project's `.claude/skills/`).
   */
  name: string;
  /** Verbatim YAML frontmatter block, including the `---` fences. */
  frontmatter: string;
  /** Verbatim markdown body. */
  body: string;
  /**
   * Extra files shipped with the skill (a skill = SKILL.md + optional reference
   * files). Key = POSIX path RELATIVE to the skill's directory
   * (`<skills dir>/<name>/`), and may contain subdirectories, e.g.
   * `references/worker-contract.md`. Value = verbatim file content (no trailing
   * newline; the installer appends one, matching buildSkillFile).
   *
   * INSTALLER CONTRACT (consumed by `orbitmap init` / setup-agent): for each skill,
   * write SKILL.md as today, then iterate `Object.entries(references ?? {})` — create
   * each key's parent directory, write the value, overwrite on re-init exactly like
   * SKILL.md. Absent or empty means the skill is the single SKILL.md file.
   */
  references?: Readonly<Record<string, string>>;
}

export const SKILLS: readonly SkillDef[] = [
  {
    name: 'orbitmap',
    frontmatter: SKILL_ORBITMAP_FRONTMATTER,
    body: SKILL_ORBITMAP_BODY,
  },
  {
    name: 'orbitmap-execute',
    frontmatter: SKILL_EXECUTE_FRONTMATTER,
    body: SKILL_EXECUTE_BODY,
    references: SKILL_EXECUTE_REFERENCES,
  },
  {
    name: 'orbitmap-plan',
    frontmatter: SKILL_PLAN_FRONTMATTER,
    body: SKILL_PLAN_BODY,
  },
  {
    name: 'orbitmap-brainstorm',
    frontmatter: SKILL_BRAINSTORM_FRONTMATTER,
    body: SKILL_BRAINSTORM_BODY,
  },
  {
    name: 'orbitmap-design',
    frontmatter: SKILL_DESIGN_FRONTMATTER,
    body: SKILL_DESIGN_BODY,
  },
  {
    name: 'orbitmap-docs',
    frontmatter: SKILL_DOCS_FRONTMATTER,
    body: SKILL_DOCS_BODY,
  },
] as const;

// ── The thin always-on hook (CLAUDE.md / AGENTS.md) ────────────────────────────

// The hook for every agent that can LOAD skills — Claude Code, Codex and Cursor, whichever
// agent gains a skills directory next. The markers are added by buildSkillsBlock.
// Nothing in the text is Claude-specific: it only says WHEN to load the skills, and any
// agent that discovers `<name>/SKILL.md` can act on it.
export const THIN_HOOK_SKILLS = `## OrbitMap

Work is tracked in OrbitMap via the \`orbitmap\` CLI. You work in a WORKSPACE, which can span
several repositories: each repo is an AREA, while missions, intents and documents belong to
the workspace itself, not to any one repo.
Load the OrbitMap skills whenever the user wants to build, add, change or fix something, in
whatever words they use — do not wait for OrbitMap vocabulary. Load them too when they talk
about tracking work (backlog, tasks, missions, intents, ideas, issues, documents, planning).
Load the core skill 'orbitmap' first, before any other orbitmap-* skill — they all build on it.
Nothing gets built before it is framed: a feature, component or behaviour change gets an intent
— outcome (brainstorm) → design → plan → build (execute), written to the intent as you go:
the brainstorm conversation picks the mode — fast track (design, plan and tasks autonomously,
one digest to approve) when the plan is already settled, full cycle (a gate at a time) when
starting from scratch. Small self-contained work (a typo, an obvious one-file fix) is just a task.
NEVER finish a task, intent or mission without a final \`orbitmap log\` entry and a status update;
the final entry closes a record that already exists. Finished work defaults to \`in_review\`, not \`done\`.
OrbitMap tool responses may carry an Instructions section — act on it before continuing.
If a folder's instructions say OrbitMap is off there, skip this section in that folder.`;

// The variant for agents with NO skill ecosystem: same rules, but it points at the
// inlined sections below, because there are no skill files for these agents to load.
export const THIN_HOOK_GENERIC = `## OrbitMap

Work is tracked in OrbitMap via the \`orbitmap\` CLI. You work in a WORKSPACE, which can span
several repositories: each repo is an AREA, while missions, intents and documents belong to
the workspace itself, not to any one repo.
Follow the sections below whenever the user wants to build, add, change or fix something, in
whatever words they use — do not wait for OrbitMap vocabulary. Follow them too when they talk
about tracking work (backlog, tasks, missions, intents, ideas, issues, documents, planning).
Nothing gets built before it is framed: a feature, component or behaviour change gets an intent
— outcome (brainstorm) → design → plan → build (execute), written to the intent as you go:
the brainstorm conversation picks the mode — fast track (design, plan and tasks autonomously,
one digest to approve) when the plan is already settled, full cycle (a gate at a time) when
starting from scratch. Small self-contained work (a typo, an obvious one-file fix) is just a task.
NEVER finish a task, intent or mission without a final \`orbitmap log\` entry and a status update;
the final entry closes a record that already exists. Finished work defaults to \`in_review\`, not \`done\`.
OrbitMap tool responses may carry an Instructions section — act on it before continuing.
If a folder's instructions say OrbitMap is off there, skip this section in that folder.`;

// ── Assembly helpers ───────────────────────────────────────────────────────────

/**
 * Build one SKILL.md file (frontmatter + body). The layout is the same for every
 * skills-capable agent — Claude Code, Codex and Cursor read identical frontmatter — so one
 * renderer serves all of them.
 */
export function buildSkillFile(skill: SkillDef): string {
  return `${skill.frontmatter}\n\n${skill.body}\n`;
}

/** The agents that load skill files — the ones the skills block can be written for. */
export type SkillsAgent = 'claude' | 'codex' | 'cursor';

/**
 * Frontmatter on top of Cursor's `orbitmap.mdc` rule: `alwaysApply` makes Cursor
 * load the thin hook in every session, the way CLAUDE.md / AGENTS.md are always loaded.
 */
export const CURSOR_RULE_FRONTMATTER = '---\ndescription: OrbitMap workflow\nalwaysApply: true\n---\n';

/**
 * Where each skills agent reads skills: the project folder and the user-level folder a
 * `--scope user` install puts them in. Codex's documented project location is
 * `.agents/skills/`, and its user folder moves with `CODEX_HOME`.
 */
const SKILL_DIRS: Record<SkillsAgent, { project: string; user: string }> = {
  claude: { project: '`.claude/skills/`', user: '`~/.claude/skills/`' },
  codex: {
    project: '`.agents/skills/`',
    user: '`~/.codex/skills/` (or `$CODEX_HOME/skills/` when CODEX_HOME is set)',
  },
  cursor: { project: '`.cursor/skills/`', user: '`~/.cursor/skills/`' },
};

/** The `setup-agent` command a project-scope caveat sends the user to, per skills agent. */
const USER_SCOPE_COMMAND: Record<SkillsAgent, string> = {
  claude: '`orbitmap setup-agent --scope user`',
  codex: '`orbitmap setup-agent --scope user`',
  cursor: '`orbitmap setup-agent --agent cursor --scope user`',
};

/**
 * One extra line appended to the thin hook when the skills were installed at PROJECT
 * scope. `CLAUDE.md` / `AGENTS.md` are inherited by every sub-directory, but a
 * project-level skills directory is not: a session started in a sibling or child
 * repository reads this hook and cannot load the skills it names. The hook must therefore
 * say where the skills actually are, and how to make them visible everywhere. At user
 * scope the skills are visible wherever the hook is, so no caveat is needed.
 *
 * It names the agent's OWN folders — `.claude/skills/` for Claude Code, `.agents/skills/`
 * for Codex — because a caveat pointing Codex at `.claude/skills/` would send it looking
 * in a directory it never reads. The text is static per agent: no path from this machine
 * ever enters the block.
 */
export function skillScopeCaveatProject(agent: SkillsAgent = 'claude'): string {
  const dirs = SKILL_DIRS[agent];
  return (
    `These skills are installed at PROJECT scope, in this directory's ${dirs.project}. ` +
    'If you cannot load them (e.g. this session started in a different directory), do not ' +
    `guess the workflow — ask the user to run ${USER_SCOPE_COMMAND[agent]}, which ` +
    `installs them into ${dirs.user} where every session can see them.`
  );
}

/**
 * Build the thin always-on block for ANY skills-capable agent's config file — `CLAUDE.md`
 * for Claude Code, `AGENTS.md` for Codex. Both get the same hook text, because both load
 * the skills the block points at; only the project-scope caveat differs, naming each
 * agent's own skill folders (see {@link skillScopeCaveatProject}). The file it lands in is
 * the installer's business, not this function's.
 *
 * `scope` is where the accompanying skill files were installed; `agent` is which skills
 * agent the block is for.
 */
export function buildSkillsBlock(
  scope: 'user' | 'project' = 'user',
  agent: SkillsAgent = 'claude',
): string {
  const body =
    scope === 'project'
      ? `${THIN_HOOK_SKILLS}\n${skillScopeCaveatProject(agent)}`
      : THIN_HOOK_SKILLS;
  return `${MARKER_START}\n${body}\n${MARKER_END}`;
}

/**
 * Build the markdown fallback block for agents with no skill ecosystem: the thin hook plus
 * every skill body inlined, because there is nothing to load on demand.
 */
export function buildGenericBlock(): string {
  const bodies = SKILLS.map((skill) => skill.body).join('\n\n---\n\n');
  return `${MARKER_START}\n${THIN_HOOK_GENERIC}\n\n${bodies}\n${MARKER_END}`;
}
