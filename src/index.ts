#!/usr/bin/env node

import { Command } from 'commander';
import { initCommand } from './commands/init.js';
import { contextCommand } from './commands/context.js';
import { doctorCommand } from './commands/doctor.js';
import { dbMigrateCommand, dbOwnRoleCommand, dbStatusCommand } from './commands/db.js';
import { teamAddCommand, teamListCommand, teamRemoveCommand } from './commands/team.js';
import { historyCommand } from './commands/history.js';
import { scanCommand } from './commands/scan.js';
import { areasCommand } from './commands/areas.js';
import { membersCommand } from './commands/agents.js';
import { overviewCommand } from './commands/overview.js';
import { tasksCommand } from './commands/tasks.js';
import { taskCommand } from './commands/task.js';
import { taskUpdateCommand } from './commands/task-update.js';
import { startCommand } from './commands/start.js';
import { statusCommand } from './commands/status.js';
import { createCommand } from './commands/create.js';
import { subtaskCommand } from './commands/subtask.js';
import { assignCommand } from './commands/assign.js';
import { logCommand } from './commands/log.js';
import { docsCommand } from './commands/docs.js';
import { docCommand } from './commands/doc.js';
import { docImportCommand } from './commands/doc-import.js';
import { docUpdateCommand } from './commands/doc-update.js';
import { docPatchCommand } from './commands/doc-patch.js';
import { docMetaCommand } from './commands/doc-meta.js';
import { docStatusCommand } from './commands/doc-status.js';
import { docShareCommand, docUnshareCommand, docVisibilityCommand } from './commands/doc-share.js';
import { docsPullCommand, docsListCacheCommand, docsCleanCommand } from './commands/docs-cache.js';
import { setupAgentCommand } from './commands/setup-agent.js';
import { refreshStaleInstalls } from './install-refresh.js';
import { uninstallCommand } from './commands/uninstall.js';
import { offCommand, offRefusal, onCommand } from './commands/off.js';
import { emitInstructionsCommand } from './commands/emit-instructions.js';
import { printInstallHealthNotices } from './install-health.js';
import {
  issueRegisterCommand,
  issueListCommand,
  issueShowCommand,
  issueEditCommand,
  issueResolveCommand,
  issueStatusCommand,
} from './commands/issues.js';
import {
  vibeLogCommand,
  vibeListCommand,
  vibeShowCommand,
  vibeUpdateCommand,
  vibeDeleteCommand,
} from './commands/vibes.js';
import {
  ideaListCommand,
  ideaShowCommand,
  ideaAddCommand,
  ideaStatusCommand,
  ideaUpdateCommand,
} from './commands/ideas.js';
import {
  orbitListCommand,
  orbitShowCommand,
  orbitCreateCommand,
  orbitUpdateCommand,
  orbitItemsCommand,
  orbitAttachCommand,
  orbitDetachCommand,
  orbitAreaLinkCommand,
  orbitAreaUnlinkCommand,
  orbitDepAddCommand,
} from './commands/orbit.js';
import {
  intentListCommand,
  intentShowCommand,
  intentCreateCommand,
  intentUpdateCommand,
  intentLinkCommand,
  intentUnlinkCommand,
  intentOrbitCommand,
} from './commands/intent.js';
import {
  missionListCommand,
  missionShowCommand,
  missionCreateCommand,
  missionUpdateCommand,
  missionStatusCommand,
  missionLinkCommand,
  missionUnlinkCommand,
} from './commands/mission.js';
import { depAddCommand, depRemoveCommand } from './commands/dep.js';
import { getCommand } from './commands/get.js';
import { CLI_VERSION } from './agent-instructions.js';
import { createAreaCommand } from './commands/create-area.js';
import { mapAreaCommand } from './commands/map-area.js';
import { setWorkspaceFlag, setWorkspaceIdFlag } from './workspace-resolve.js';
import { printError, printValidationError } from './output.js';
import { routeTaskArgv } from './task-argv.js';
import { startUpdateCheck } from './update-check.js';
import {
  ALL_HELP,
  commandPath,
  DOC_STATUS_HELP,
  DOCS_DESCRIPTION,
  IDEA_STATUS_HELP,
  IDEAS_DESCRIPTION,
  INTENT_STATUS_HELP,
  INTENTS_DESCRIPTION,
  ISSUE_STATUS_HELP,
  ISSUES_DESCRIPTION,
  LIMIT_HELP,
  MISSION_STATUS_HELP,
  MISSIONS_DESCRIPTION,
  multiAreaRejection,
  allAreasWriteRejection,
  DOCUMENT_SCOPE_NOTE,
  TASKS_DESCRIPTION,
  TASK_STATUS_HELP,
  VIBES_DESCRIPTION,
} from './list-options.js';
import { INTENT_ROADMAP_PRIORITIES } from './enums.js';

const program = new Command();

/**
 * `--version` reports the real package version instead of a hardcoded literal, which would go
 * stale at the next release and make `orbitmap --version` lie about what is installed. The one
 * read of package.json lives in `CLI_VERSION` (src/agent-instructions.ts).
 */
const version = CLI_VERSION;

/**
 * Commander collector for a REPEATABLE option: each occurrence is appended, so `--log a
 * --log b` arrives as `['a', 'b']` in the order typed. Without it Commander keeps only the
 * last value, and a work log batch would silently lose every entry but one.
 *
 * Register with an explicit `[]` default (`.option(..., collect, [])`) — the default is the
 * accumulator's seed, and Commander does not supply one.
 */
function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** `--log` help text, identical on every command that carries a work log batch. */
const LOG_FLAG_HELP =
  'Work log entry as <type>:<content>; repeatable, order preserved. ' +
  'Types: note, code_change, decision, blocker. Required by the API when the status changes';

program
  .name('orbitmap')
  .description(
    'OrbitMap: project management for people and AI coding agents. Data lives on local files, your own ' +
      'Postgres or the OrbitMap cloud; `orbitmap init` sets up a folder',
  )
  .version(version)
  .option('--json', 'Output in JSON format', false)
  .option(
    '--area <ids>',
    'Narrow to one area or several, comma-separated (`--area web,api`). Slugs or UUIDs. ' +
      'Lists span every area you can reach unless you pass this; `--area all` spans them ' +
      'again from inside an area-mapped directory. For writes it names the target area',
  )
  // The path argument is OPTIONAL, and only because of `idea add --workspace`. Commander
  // parses a parent's options wherever they appear — including after a subcommand — so a
  // program-level `--workspace <path>` swallows any identically named subcommand flag and
  // fails with "argument missing". Declaring the argument optional lets the bare flag
  // through as `true`, which `idea add` reads as "file this at workspace level"; every
  // other caller still gets the string path it always got. `setWorkspaceFlag` below drops
  // the boolean, so a bare `--workspace` can never flip the CLI into local mode.
  .option(
    '--workspace [path]',
    'Files mode: run this command on the files workspace at <path>, whatever this folder is set up for ' +
      '(see `init --local`). Bare, with no path, ' +
      'it is only meaningful on `idea add`, where it files the idea at workspace level',
  )
  .option('--workspace-id <slug-or-uuid>', 'Workspace to use (slug or UUID)')
  // Satisfies the write-target confirmation non-interactively (see src/write-target.ts).
  .option('--yes', 'Accept the resolved target area for writes without confirming', false);

// Both workspace flags are consumed by the resolver, not by the command modules, so
// capture them once before any action runs. They are different things: `--workspace` is a
// directory on this disk (and forces local mode), `--workspace-id` names a workspace in the
// backend and does not touch the mode.
//
// `--workspace-id` is read from the SUBCOMMAND first and only then from the program level.
// Consulting only `thisCommand` (the program) would let `create-area --workspace-id`,
// `doc-import --workspace-id` and `init --workspace-id` put the value in the request body
// but never send `X-Orbitmap-Workspace` — the same flag would reach the header ladder or not
// purely depending on where the user typed it.
program.hook('preAction', (thisCommand, actionCommand) => {
  // A folder switched off with `orbitmap off`: every command but the exempt
  // few refuses, before anything else runs. Keyed on the TOP-LEVEL command, so `docs pull`
  // is `docs` and `task show` is `task`.
  let topLevel = actionCommand;
  while (topLevel.parent && topLevel.parent !== program) topLevel = topLevel.parent;
  const off = offRefusal(topLevel.name());
  if (off) {
    printError(new Error(off), Boolean(thisCommand.opts()['json']));
    process.exit(1);
  }

  const path = commandPath(actionCommand.name(), actionCommand.parent?.name());
  const area =
    (actionCommand.opts()['area'] as string | undefined) ??
    (thisCommand.opts()['area'] as string | undefined);
  const rejected =
    // `--area all` first: `multiAreaRejection` strips `all` before counting (it is not an
    // area), so the multi-area guard alone never fires on it and a document write would
    // take the flag as if it had said nothing.
    allAreasWriteRejection(path, area) ?? multiAreaRejection(path, area);
  if (rejected) {
    printValidationError(rejected, Boolean(thisCommand.opts()['json']));
    // `printValidationError` sets the exit code; stop before the command writes anything.
    process.exit(1);
  }

  // `--workspace [path]` is a path here and a boolean on `idea add` (see the option's
  // comment). Only a path names a local workspace directory; a bare `true` must never
  // reach the mode ladder, which treats any truthy value as "local mode".
  const workspaceFlag = thisCommand.opts()['workspace'] as string | boolean | undefined;
  setWorkspaceFlag(typeof workspaceFlag === 'string' ? workspaceFlag : undefined);
  const subcommandWorkspaceId = actionCommand.opts()['workspaceId'] as string | undefined;
  setWorkspaceIdFlag(
    subcommandWorkspaceId ?? (thisCommand.opts()['workspaceId'] as string | undefined),
  );

  // Once-a-day "newer CLI" notice: a bounded registry lookup now, one stderr
  // line at exit. Never for the hook relay, which must stay dumb and fast.
  if (path !== 'emit-instructions') void startUpdateCheck();
});

program
  .command('init')
  .summary('Set up this folder: local files, your own Postgres (both open source, no account) or the OrbitMap cloud')
  .description(
    'Set up OrbitMap in this folder and install the agent skills. Three ways to store the data: ' +
      'local files (one person) or your own Postgres (a team), both open source and with no account, ' +
      'or the OrbitMap cloud (account, web app). Without a flag it asks; with no terminal it needs ' +
      '--local, --postgres or --cloud unless this folder or computer already uses one',
  )
  // Grouped by mode: the three choices first, then each mode's own flags, then the shared ones.
  .option('--local', 'Local files (open source, no account; one person), without the question')
  .option(
    '--postgres [url]',
    'Your own Postgres (open source, no account; a team), without the question. The URL may come from ' +
      'ORBITMAP_DATABASE_URL instead — preferred, an argument shows in the process list. In a Postgres ' +
      'folder this re-runs setup for the SAME database',
  )
  .option('--cloud', 'OrbitMap cloud (account), without the question')
  .option('--workspace <path>', 'Files: workspace directory (default: ./.orbitmap)')
  .option('--workspace-name <name>', 'Files, or Postgres new workspace: workspace name (default: this folder\'s name)')
  .option('--database-url <url>', 'Postgres: connection URL (alias of --postgres <url>)')
  .option('--import-files', 'Postgres: move the work of this folder\'s files workspace there, without the question')
  .option('--member-role <name>', 'Postgres, new workspace: the member role a database admin created (orbitmap_m_ + 16 hex)')
  .option('--workspace-slug <slug>', 'Postgres, new workspace: workspace slug (default: from the workspace name)')
  .option('--name <name>', 'Postgres, new workspace: your name (the first person of the workspace)')
  .option('--email <email>', 'Postgres, new workspace: your e-mail address')
  .option('--key <api-key>', 'Cloud: agent API key; sets up the cloud without any question')
  .option('--token <api-key>', 'Cloud: alias for --key')
  .option(
    '--workspace-id <slug-or-uuid>',
    'Cloud: workspace to set up (skips the workspace question)',
  )
  .option(
    '--new-workspace [name]',
    'Cloud: create a new workspace for this project (default name: this folder\'s name) — ' +
      'needs a key whose agent reaches all workspaces',
  )
  .option(
    '--allow-nested',
    'Cloud: set up a workspace here even though another workspace root sits above or below ' +
      'this directory',
  )
  .option('--global', 'Cloud: write to ~/.orbitmap/config.json instead of ./.orbitmap/config.json')
  .option('--advanced', 'Cloud: show advanced options (e.g. custom API URL)')
  .option('--area <id>', 'Area this directory is')
  .option('--no-skills', 'Skip installing the OrbitMap agent skills')
  .option(
    '--agent <type>',
    'Install for one agent only: claude, codex, gemini, cursor, windsurf, generic ' +
      '(default: claude and codex, plus cursor when installed)',
  )
  .option(
    '--scope <scope>',
    'Where to install the skills: user (default, ~/.claude and ~/.codex, plus ~/.cursor when Cursor is installed — visible from every ' +
      'directory) or project (this directory only)',
  )
  .option('--skip-update-check', 'Set up with this CLI even when a newer one is published')
  .action(async (opts, command) => {
    // `--workspace` also exists as a program-level flag, and Commander binds it there;
    // `optsWithGlobals()` picks it up whichever position it was given in.
    const all = command.optsWithGlobals();
    await initCommand({
      advanced: opts.advanced,
      key: opts.key,
      token: opts.token,
      area: opts.area ?? all['area'],
      // `--workspace-id` is also a program-level flag; take it from whichever position it
      // was given in (same pattern as `--workspace` above).
      workspaceId: opts.workspaceId ?? all['workspaceId'],
      allowNested: opts.allowNested,
      newWorkspace: opts.newWorkspace,
      local: opts.local,
      cloud: opts.cloud,
      workspace: opts.workspace ?? all['workspace'],
      workspaceName: opts.workspaceName,
      skills: opts.skills,
      agent: opts.agent,
      scope: opts.scope,
      global: opts.global,
      skipUpdateCheck: opts.skipUpdateCheck,
      postgres: opts.postgres,
      importFiles: opts.importFiles,
      databaseUrl: opts.databaseUrl,
      memberRole: opts.memberRole,
      workspaceSlug: opts.workspaceSlug,
      name: opts.name,
      email: opts.email,
    });
  });

program
  .command('doctor')
  .description('Check the setup: mode, and in Postgres mode the database connection, schema and person')
  .action(async (_opts, cmd) => {
    await doctorCommand({ json: cmd.optsWithGlobals().json });
  });

const db = program.command('db').description('The team Postgres database (Postgres mode): schema migration and status');
db
  .command('migrate')
  .description('Bring the database schema up to this CLI and restore lost member access, e.g. after a pg_dump restore (workspace owner only)')
  .action(async (_opts, cmd) => {
    await dbMigrateCommand({ json: cmd.optsWithGlobals().json });
  });
db
  .command('status')
  .description('Show the schema state of the database: version, whether this login can migrate, notices')
  .action(async (_opts, cmd) => {
    await dbStatusCommand({ json: cmd.optsWithGlobals().json });
  });
db
  .command('own-role')
  .description('Copied database on the same server: stop sharing the member role with the original, so team changes stay apart (workspace owner only)')
  .option('--member-role <role>', 'Use this role, created by a database administrator (the command prints the SQL when it is needed)')
  .action(async (opts, cmd) => {
    await dbOwnRoleCommand({ json: cmd.optsWithGlobals().json, memberRole: opts.memberRole });
  });

const team = program.command('team').description('The people of a Postgres workspace: add, list, remove');
team
  .command('add <login>')
  .description('Add a person: create their database login (or use an existing one), grant access, register them')
  .requiredOption('--name <name>', 'Their display name')
  .requiredOption('--email <email>', 'Their e-mail address')
  .option('--password-prompt', 'Read the new login\'s password (typed, or one line on stdin) instead of generating one')
  .action(async (login: string, opts, cmd) => {
    await teamAddCommand(login, {
      json: cmd.optsWithGlobals().json,
      name: opts.name,
      email: opts.email,
      passwordPrompt: opts.passwordPrompt,
    });
  });
team
  .command('list')
  .description('List the people of the workspace (number, name, e-mail, login, active), marking you')
  .action(async (_opts, cmd) => {
    await teamListCommand({ json: cmd.optsWithGlobals().json });
  });
team
  .command('remove <login-or-number>')
  .description('Remove a person from this workspace: revoke access, end their sessions, keep their history attributed')
  .option('--disable-login', 'Also set their login to NOLOGIN: they can then open no database on this server')
  .action(async (ref: string, opts, cmd) => {
    await teamRemoveCommand(ref, { json: cmd.optsWithGlobals().json, disableLogin: opts.disableLogin });
  });

program
  .command('history [id-or-number-or-slug]')
  .description('Who changed what, when and with which agent tool: one record, or the whole workspace (Postgres mode)')
  .option('--limit <n>', 'How many changes to show, newest first (default 30, max 500)')
  .action(async (ref: string | undefined, opts, cmd) => {
    await historyCommand(ref, { json: cmd.optsWithGlobals().json, limit: opts.limit });
  });

program
  .command('context')
  .description('Show agent identity and current area info')
  .action(async (_opts, cmd) => {
    // Bring OrbitMap-written skill installs up to this CLI's version: silent
    // unless something was rewritten, one stderr notice then, so `--json` stdout stays
    // parseable. Runs here and nowhere else; it never throws and never blocks `context`.
    refreshStaleInstalls({ cwd: process.cwd() });
    const globalOpts = cmd.optsWithGlobals();
    await contextCommand({ json: globalOpts.json, area: globalOpts.area });
    await printInstallHealthNotices();
  });

program
  .command('scan')
  .description(
    'Read what a first proposal needs — CLAUDE.md, README, git state, the stack and the ' +
      'most relevant notes — as one digest',
  )
  .action(async (_opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await scanCommand({ json: globalOpts.json });
  });

program
  .command('areas')
  .description('List all areas assigned to this agent')
  .action(async (_opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await areasCommand({ json: globalOpts.json });
  });

program
  .command('create-area <name>')
  .description('Create a new area')
  .option('--desc <description>', 'Area description')
  .option('--slug <slug>', 'Area slug (auto-generated from name if omitted)')
  .option('--workspace-id <slug-or-uuid>', 'Workspace to create the area in (slug or UUID)')
  .option('--git-url <url>', "The repository the area lives in, e.g. its `origin` remote")
  .action(async (name: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await createAreaCommand(name, {
      json: globalOpts.json,
      area: globalOpts.area,
      desc: opts.desc,
      slug: opts.slug,
      gitUrl: opts.gitUrl,
      // `--workspace-id` also exists as a program-level flag; `optsWithGlobals()` picks it
      // up whichever position it was given in (same pattern as `--workspace` on `init`).
      workspaceId: opts.workspaceId ?? globalOpts.workspaceId,
    });
  });

program
  .command('map-area <slug> <dir>')
  .description('Attach an area that already exists on the server to a local directory, without prompting')
  .action(async (slug: string, dir: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await mapAreaCommand(slug, dir, {
      json: globalOpts.json,
      area: globalOpts.area,
    });
  });

program
  .command('members <area-id>')
  .description('List all members (agents and users) in an area')
  .action(async (areaId: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await membersCommand(areaId, { json: globalOpts.json });
  });

program
  .command('overview [area-id]')
  .description('Show area overview with task statistics')
  .action(async (areaId: string | undefined, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await overviewCommand(areaId, { json: globalOpts.json, area: globalOpts.area });
  });

program
  .command('tasks')
  .description(TASKS_DESCRIPTION)
  .option('--status <statuses>', TASK_STATUS_HELP, 'todo,in_progress')
  .option('--priority <priority>', 'Filter by priority')
  .option('--orbit <id-or-slug>', 'Filter by orbit (UUID or slug)')
  .option('--intent <id-or-number>', 'Only tasks of this intent (IN-xxxxxx, code or UUID)')
  .option('--mission <id-or-number>', 'Only tasks of this mission (MS-xxxxxx, code or UUID)')
  .option('--agent <me-or-slug-or-id>', "Only this agent's tasks (`me`, a slug or a UUID)")
  .option('--unassigned', 'Only tasks nobody holds — the free backlog', false)
  .option('--limit <n>', 'Rows per page (default 30, max 100)')
  .option('--all', 'Follow every page to the end and print every row', false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await tasksCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      priority: opts.priority,
      orbit: opts.orbit,
      intent: opts.intent,
      mission: opts.mission,
      agent: opts.agent,
      unassigned: opts.unassigned,
      limit: opts.limit,
      all: opts.all,
    });
  });

program
  .command('get <prefixed-id>')
  .description('Show any object by prefixed ID (TS-xxx, IS-xxx, ID-xxx, VB-xxx, IN-xxx, MS-xxx)')
  .action(async (prefixedId: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await getCommand(prefixedId, { json: globalOpts.json, area: globalOpts.area });
  });

// `task` carries subcommands, but `orbitmap task TS-x` still shows the
// task: `routeTaskArgv` (src/task-argv.ts) inserts the `show` before Commander parses.
const task = program
  .command('task')
  .description('Show a task (`task TS-x`), or edit its content with `task update`');

task
  .command('show <id-or-number>')
  .description('Show full task details (UUID, TS-prefixed ID, or task number)')
  .action(async (id: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await taskCommand(id, { json: globalOpts.json, area: globalOpts.area });
  });

task
  .command('update <id-or-number>')
  .description(
    'Edit an existing task: title, description, agent instructions, priority, ' +
      'estimated effort, branch name. At least one flag is required; omitted fields ' +
      'stay as they are',
  )
  .option('--title <title>', 'New title')
  .option('--description <text>', 'New description')
  .option('--agent-instructions <text>', 'New agent instructions')
  .option('--priority <priority>', 'New priority (critical, high, medium, low)')
  .option('--effort <effort>', 'New estimated effort — free text, e.g. 4h, 2d (estimated_effort)')
  .option('--branch <name>', 'New git branch name (branch_name)')
  .action(async (taskId: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await taskUpdateCommand(taskId, {
      json: globalOpts.json,
      area: globalOpts.area,
      title: opts.title,
      description: opts.description,
      agentInstructions: opts.agentInstructions,
      priority: opts.priority,
      effort: opts.effort,
      branch: opts.branch,
    });
  });

program
  .command('start [id-or-number]')
  .description('Start working on a task (auto-pick if no ID given)')
  .action(async (taskId: string | undefined, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await startCommand(taskId, { json: globalOpts.json, area: globalOpts.area });
  });

program
  .command('status <id-or-number> <status>')
  .description('Update task status (backlog, todo, in_progress, in_review, review_changes, done, blocked, cancelled)')
  .option('--delivery <status>', 'Delivery status: on_branch, merged, released')
  .option('--force', 'Allow done even with unfinished subtasks')
  .action(async (taskId: string, status: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await statusCommand(taskId, status, {
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
      delivery: opts.delivery,
      force: opts.force,
    });
  });

program
  .command('create <title>')
  .description('Create a new task')
  .option('--desc <description>', 'Task description')
  .option('--priority <priority>', 'Priority (critical, high, medium, low)')
  .option('--status <status>', 'Initial status')
  .option('--effort <effort>', 'Estimated effort (e.g. 4h, 2d)')
  .option('--agent-id <id-or-slug>', 'Assign to agent (UUID or slug)')
  .option('--branch <name>', 'Git branch name')
  .option('--instructions <text>', 'Agent instructions')
  .option('--from-issue <id-or-number>', 'Link task to an existing issue (UUID or display number, e.g. IS-abc123)')
  .option('--intent <id-or-number>', 'Link task to an intent (UUID or display number, e.g. IN-abc123)')
  .option(
    '--mission <id-or-number>',
    'Pin task directly to a mission (UUID or display number, e.g. MS-abc123); mutually exclusive with --intent',
  )
  .option(
    '--orbit <id-or-slug>',
    'Attach task to an orbit (UUID or slug; omit to inherit the intent orbit)',
  )
  .action(async (title: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await createCommand(title, {
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
      desc: opts.desc,
      priority: opts.priority,
      status: opts.status,
      effort: opts.effort,
      agentId: opts.agentId,
      branch: opts.branch,
      instructions: opts.instructions,
      fromIssue: opts.fromIssue,
      intent: opts.intent,
      mission: opts.mission,
      orbit: opts.orbit,
    });
  });

program
  .command('split <parent-id-or-number> <title>')
  .description('Split a task — creates an ordinary task the parent waits for')
  .option('--desc <description>', 'Description of the new task')
  .option('--priority <priority>', 'Priority (critical, high, medium, low)')
  .option('--effort <effort>', 'Estimated effort')
  .action(async (parentId: string, title: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await subtaskCommand(parentId, title, {
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
      desc: opts.desc,
      priority: opts.priority,
      effort: opts.effort,
    });
  });

program
  .command('assign <id-or-number> [agent-id-or-slug]')
  .description('Assign a task, issue, idea, or intent to an agent (UUID or slug) or user')
  .option('--user-id <id>', 'Assign to a user (by user ID) instead of an agent')
  .option('--type <type>', 'Object type: task, issue, idea, intent (auto-detected from prefixed IDs; default task)')
  .option(
    '--confirm-reassign',
    'Take over a task held by another agent, on the user\'s explicit confirmation (tasks only)',
    false,
  )
  .action(async (objectId: string, agentId: string | undefined, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await assignCommand(objectId, agentId, {
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
      userId: opts.userId,
      type: opts.type,
      confirmReassign: opts.confirmReassign,
    });
  });

program
  .command('log <id-or-number> <message>')
  .description('Log work on a task, intent, mission or issue (TS-/IN-/MS-/IS- number, or a UUID)')
  .option('--type <type>', 'Log type: note, code_change, decision, blocker', 'note')
  .option(
    '--target <kind>',
    'Which object a bare UUID names: task, intent, mission, issue (default: read from the ' +
      'TS-/IN-/MS-/IS- prefix, else task)',
  )
  .option('--meta <json>', 'JSON metadata (e.g. \'{"files":["..."]}\')')
  .action(async (idOrNumber: string, message: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await logCommand(idOrNumber, message, {
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
      type: opts.type,
      target: opts.target,
      meta: opts.meta,
    });
  });

const docs = program
  .command('docs')
  .description(DOCS_DESCRIPTION)
  .option('--type <type>', 'Filter by type (spec, architecture, api, guide, decision, changelog, other)')
  .option('--search <query>', 'Search by title')
  .option('--status <statuses>', DOC_STATUS_HELP, 'published')
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docsCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      search: opts.search,
      status: opts.status,
      limit: opts.limit,
      all: opts.all,
    });
  });

docs
  .command('pull [slug]')
  .description('Download document(s) to local cache (.orbitmap/docs/)')
  .action(async (slug: string | undefined, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docsPullCommand(slug, { json: globalOpts.json, area: globalOpts.area });
  });

docs
  .command('list-cache')
  .description('Show locally cached documents')
  .action(async (_opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docsListCacheCommand({ json: globalOpts.json });
  });

docs
  .command('clean')
  .description('Remove stale cached documents (>7 days, not in available docs)')
  .action(async (_opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docsCleanCommand({ json: globalOpts.json, area: globalOpts.area });
  });

program
  .command('doc <id-or-slug>')
  .description('Show document (default: TOC, use --full for content, --section for a section)')
  .option('--full', 'Show full document content')
  .option('--section <heading>', 'Show a specific section (e.g. "## Authentication")')
  .action(async (idOrSlug: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docCommand(idOrSlug, {
      json: globalOpts.json,
      area: globalOpts.area,
      full: opts.full,
      section: opts.section,
    });
  });

program
  .command('doc-import <title>')
  .description(`Import a markdown file as a document. ${DOCUMENT_SCOPE_NOTE} — pick it with --scope`)
  .requiredOption('--type <type>', 'Document type: spec, architecture, api, guide, decision, changelog, other')
  .requiredOption('--file <path>', 'Path to markdown file')
  .option('--source-path <path>', 'Original source path for reference')
  .option('--context <text>', 'Short description of when this document is relevant')
  .option(
    '--scope <scope>',
    'Where the document lands: `workspace` (linked to no area, reachable from every one) ' +
      'or `area` (linked to this invocation\'s area). Default: area',
  )
  .option(
    '--workspace-id <slug-or-uuid>',
    'WHICH workspace to create it in (slug or UUID) — not the scope; use --scope for that',
  )
  .option('--status <status>', 'Initial status: draft or published (default: published)')
  .action(async (title: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docImportCommand(title, {
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
      type: opts.type,
      file: opts.file,
      sourcePath: opts.sourcePath,
      context: opts.context,
      scope: opts.scope,
      status: opts.status,
      // Program-level `--workspace-id` is the fallback when it was given before the
      // subcommand name (see `create-area`).
      workspaceId: opts.workspaceId ?? globalOpts.workspaceId,
    });
  });

program
  .command('doc-update <id-or-slug>')
  .description(
    `Update a document with content from a file. ${DOCUMENT_SCOPE_NOTE}; the id or slug ` +
      'resolves across the whole workspace, whatever this directory maps to',
  )
  .requiredOption('--file <path>', 'Path to markdown file with new content')
  .option('--changelog <text>', 'Description of what changed')
  .option(
    '--context <text>',
    'Replace the when-to-use hint shown in `orbitmap docs` (omit to leave it unchanged)',
  )
  .action(async (idOrSlug: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docUpdateCommand(idOrSlug, {
      json: globalOpts.json,
      area: globalOpts.area,
      file: opts.file,
      changelog: opts.changelog,
      context: opts.context,
    });
  });

program
  .command('doc-patch <id-or-slug>')
  .description(
    `Patch a document with section-based operations. ${DOCUMENT_SCOPE_NOTE}; the id or ` +
      'slug resolves across the whole workspace',
  )
  .requiredOption('--base-version <n>', 'Document version to patch against (optimistic lock)')
  .option('--operations <json>', 'JSON array of patch operations')
  .option('--replace-section <heading>', 'Replace a section body (requires --content)')
  .option('--insert-section', 'Insert a new section (requires --content, optional --after)')
  .option('--delete-section <heading>', 'Delete an entire section including heading')
  .option('--append', 'Append content to end of document (requires --content)')
  .option('--after <heading>', 'Insert after this heading (used with --insert-section)')
  .option('--content <text>', 'Content for replace/insert/append operations')
  .option('--changelog <text>', 'Description of what changed')
  .option(
    '--context <text>',
    'Replace the when-to-use hint shown in `orbitmap docs` (omit to leave it unchanged)',
  )
  .option('--dry-run', 'Compute the patch and report section boundaries without writing')
  .action(async (idOrSlug: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docPatchCommand(idOrSlug, {
      json: globalOpts.json,
      area: globalOpts.area,
      operations: opts.operations,
      baseVersion: opts.baseVersion,
      changelog: opts.changelog,
      replaceSection: opts.replaceSection,
      insertSection: opts.insertSection,
      deleteSection: opts.deleteSection,
      append: opts.append,
      after: opts.after,
      content: opts.content,
      dryRun: opts.dryRun,
      context: opts.context,
    });
  });

program
  .command('doc-meta <id-or-slug>')
  .description(
    `Update a document's title, type or context — never its content. ${DOCUMENT_SCOPE_NOTE}; ` +
      'the id or slug resolves across the whole workspace, and the slug itself never changes',
  )
  .option('--title <title>', 'New title (the slug stays as it is)')
  .option('--type <type>', 'New type: spec, architecture, api, guide, decision, changelog, other')
  .option(
    '--context <text>',
    'Replace the when-to-use hint shown in `orbitmap docs` (omit to leave it unchanged)',
  )
  .option('--base-version <n>', 'Content version to write against (optimistic lock; omit for none)')
  .option('--changelog <text>', 'Note for the document history (the version does not move)')
  .action(async (idOrSlug: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docMetaCommand(idOrSlug, {
      json: globalOpts.json,
      area: globalOpts.area,
      title: opts.title,
      type: opts.type,
      context: opts.context,
      baseVersion: opts.baseVersion,
      changelog: opts.changelog,
    });
  });

program
  .command('doc-status <id-or-slug> <status>')
  .description(
    `Change a document's lifecycle status (draft, published, archived) — never its content. ${DOCUMENT_SCOPE_NOTE}; ` +
      'the id or slug resolves across the whole workspace. An archived document refuses ' +
      'content writes until it is set back to published',
  )
  .option('--base-version <n>', 'Content version to write against (optimistic lock; omit for none)')
  .option('--changelog <text>', 'Note for the document history (the version does not move)')
  .action(async (idOrSlug: string, status: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docStatusCommand(idOrSlug, status, {
      json: globalOpts.json,
      area: globalOpts.area,
      baseVersion: opts.baseVersion,
      changelog: opts.changelog,
    });
  });

program
  .command('doc-share <document-id> <area-id>')
  .description(
    `Link a document to another area. ${DOCUMENT_SCOPE_NOTE} — sharing a workspace-level ` +
      'document into one area NARROWS it to that area',
  )
  .option('--agents <ids>', 'Comma-separated agent IDs to restrict visibility')
  .action(async (documentId: string, areaId: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docShareCommand(documentId, areaId, {
      json: globalOpts.json,
      area: globalOpts.area,
      agents: opts.agents,
    });
  });

program
  .command('doc-unshare <document-id> <area-id>')
  .description(
    `Unlink a document from an area. ${DOCUMENT_SCOPE_NOTE}, so detaching the LAST area ` +
      'makes the document workspace-level',
  )
  .option(
    '--confirm-workspace-scope',
    'Allow detaching the document\'s last area: it becomes workspace-level (reachable ' +
      'from every area) and that share\'s per-agent restrictions are dropped',
  )
  .action(async (documentId: string, areaId: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docUnshareCommand(documentId, areaId, {
      json: globalOpts.json,
      area: globalOpts.area,
      confirmWorkspaceScope: opts.confirmWorkspaceScope,
    });
  });

program
  .command('doc-visibility <document-id> <target-area-id>')
  .description(
    'Update document visibility in one area (restrict to specific agents or allow all). ' +
      `${DOCUMENT_SCOPE_NOTE}, and a restriction applies to one of those links`,
  )
  .option('--agents <ids>', 'Comma-separated agent IDs to restrict visibility (omit to allow all)')
  .action(async (documentId: string, targetAreaId: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await docVisibilityCommand(documentId, targetAreaId, {
      json: globalOpts.json,
      area: globalOpts.area,
      agents: opts.agents,
    });
  });

program
  .command('setup-agent')
  .description(
    'Refresh the OrbitMap skills for Claude Code and Codex, plus Cursor when installed (init already installs them once)',
  )
  .option(
    '--agent <type>',
    'Install for one agent only: claude, codex, gemini, cursor, windsurf, generic ' +
      '(default: claude and codex, plus cursor when installed)',
  )
  .option(
    '--scope <scope>',
    'Where to install: user (default, ~/.claude and ~/.codex, plus ~/.cursor when Cursor is installed — visible from every directory) ' +
      'or project (this directory only)',
  )
  .option(
    '--clean-project',
    'With --scope user: remove an older project-scope install in this directory ' +
      '(its six OrbitMap skill dirs + the OrbitMap block in the config file) without asking',
  )
  .option('--skip-update-check', 'Install from this CLI even when a newer one is published')
  .action(async (opts) => {
    await setupAgentCommand({
      agent: opts.agent,
      scope: opts.scope,
      cleanProject: opts.cleanProject,
      skipUpdateCheck: opts.skipUpdateCheck,
    });
  });

program
  .command('uninstall')
  .description(
    'Remove everything OrbitMap wrote on this machine — this repository’s .orbitmap/ and ' +
      '.gitignore lines, and the machine-wide ~/.orbitmap/, skills, ' +
      'instructions block and hook. Nothing on the server is touched',
  )
  .option('--project', 'Remove this repository’s files only, leaving the machine-wide install')
  .option('--all', 'Remove both the repository and the machine-wide install')
  .option('--yes', 'Skip the confirmation')
  .action(async (opts, cmd) => {
    // The program declares `--yes` too (write-target confirmation), and Commander gives a
    // parent's option precedence wherever it is typed — so `uninstall --project --yes` lands
    // in the PROGRAM's options and `opts.yes` here is always undefined. optsWithGlobals()
    // sees the flag in either position.
    const globalOpts = cmd.optsWithGlobals();
    await uninstallCommand({
      project: opts.project,
      all: opts.all,
      yes: Boolean(opts.yes || globalOpts.yes),
    });
  });

program
  .command('off')
  .description('Switch OrbitMap off for this folder')
  .action(async () => {
    await offCommand();
  });

program
  .command('on')
  .description('Switch OrbitMap on for this folder')
  .action(async () => {
    await onCommand();
  });

program
  .command('emit-instructions')
  .description(
    'Hook relay: read a Claude Code or Codex hook payload on stdin and re-emit any Instructions ' +
      'block from the tool output as additionalContext (silent when there is none)',
  )
  .action(async () => {
    await emitInstructionsCommand();
  });

// ── Shortcut aliases ──

program
  .command('issues')
  .description(ISSUES_DESCRIPTION + ' (shortcut for issue list)')
  .option('--status <statuses>', ISSUE_STATUS_HELP, 'open,investigating')
  .option('--severity <level>', 'Filter by severity')
  .option('--intent <id-or-number>', 'Only issues of this intent (IN-xxxxxx, code or UUID)')
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await issueListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      severity: opts.severity,
      intent: opts.intent,
      limit: opts.limit,
      all: opts.all,
    });
  });

program
  .command('vibes')
  .description(VIBES_DESCRIPTION + ' (shortcut for vibe list)')
  .option('--type <type>', 'Filter by type')
  .option('--since <date>', 'Filter since date (ISO or "today"/"this_week")')
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await vibeListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      since: opts.since,
      limit: opts.limit,
      all: opts.all,
    });
  });

program
  .command('ideas')
  .description(IDEAS_DESCRIPTION + ' (shortcut for idea list)')
  .option('--status <statuses>', IDEA_STATUS_HELP, 'pending,accepted')
  .option('--priority <priority>', 'Filter by priority (critical, high, medium, low)')
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await ideaListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      priority: opts.priority,
      limit: opts.limit,
      all: opts.all,
    });
  });

program
  .command('intents')
  .description(INTENTS_DESCRIPTION + ' (shortcut for intent list)')
  .option('--status <statuses>', INTENT_STATUS_HELP)
  .option('--mission <id-or-number>', 'Only intents of this mission (MS-xxxxxx, code or UUID)')
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await intentListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      mission: opts.mission,
      limit: opts.limit,
      all: opts.all,
    });
  });

program
  .command('missions')
  .description(MISSIONS_DESCRIPTION + ' (shortcut for mission list)')
  .option('--status <statuses>', MISSION_STATUS_HELP)
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await missionListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      limit: opts.limit,
      all: opts.all,
    });
  });

// ── Issue commands ──

const issue = program
  .command('issue')
  .description('Manage issues');

issue
  .command('register [title]')
  .description('Register a new issue')
  // Title is positional, like `create`, `intent create`, `mission create` and `orbit create`.
  .requiredOption('--description <text>', 'Issue description')
  .option('--severity <level>', 'Severity: critical, high, medium, low')
  // The server checks `related_task_id` and `intent_id` by shape only and resolves
  // uuid / display number / bare code itself. Pass the reference through VERBATIM —
  // never resolve or pre-validate client-side (see tests/reference-passthrough.test.ts).
  // `--resolved-task` on resolve/status is resolved the same way (API 10.12.0 and later).
  .option('--related-task <id-or-number>', 'Related task (UUID or display number, e.g. TS-abc123)')
  .option('--intent <id-or-number>', 'Link issue to an intent (UUID or display number, e.g. IN-abc123)')
  .action(async (title: string | undefined, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await issueRegisterCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
      title,
      description: opts.description,
      severity: opts.severity,
      relatedTask: opts.relatedTask,
      intent: opts.intent,
    });
  });

issue
  .command('list')
  .description(ISSUES_DESCRIPTION)
  .option('--status <statuses>', ISSUE_STATUS_HELP, 'open,investigating')
  .option('--severity <level>', 'Filter by severity')
  .option('--intent <id-or-number>', 'Only issues of this intent (IN-xxxxxx, code or UUID)')
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await issueListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      severity: opts.severity,
      intent: opts.intent,
      limit: opts.limit,
      all: opts.all,
    });
  });

issue
  .command('show <id-or-number>')
  .description('Show full issue details (UUID or issue number)')
  .action(async (idOrNumber: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await issueShowCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
    });
  });

issue
  .command('edit <id-or-number>')
  .description('Edit issue content (title, description, severity)')
  .option('--title <title>', 'New title')
  .option('--description <text>', 'New description')
  .option('--severity <level>', 'New severity: critical, high, medium, low')
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await issueEditCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      title: opts.title,
      description: opts.description,
      severity: opts.severity,
    });
  });

issue
  .command('resolve <id-or-number>')
  .description('Resolve an issue')
  // The command is named `resolve`, so `resolved` is the obvious default; --status stays
  // available for the other two terminal states (wont_fix, duplicate).
  .option('--status <status>', 'Resolve status: resolved, wont_fix, duplicate', 'resolved')
  .option('--resolution <text>', 'Resolution description (required for resolved/wont_fix)')
  .option(
    '--resolved-task <id-or-number>',
    'Task that resolved this issue (UUID or display number, e.g. TS-abc123)',
  )
  .option(
    '--delivery <status>',
    'Delivery status: on_branch, merged, released (only with a resulting status of resolved)',
  )
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await issueResolveCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      resolution: opts.resolution,
      resolvedTask: opts.resolvedTask,
      delivery: opts.delivery,
    });
  });

issue
  .command('status <id-or-number> <status>')
  .description(
    'Update issue status. Which move is legal depends on the current status ' +
      '(open <-> investigating <-> backlog, any of them -> resolved/wont_fix/duplicate, ' +
      'and those back to open); the server rejects anything else with INVALID_TRANSITION',
  )
  .option('--resolution <text>', 'Resolution description (required for resolved/wont_fix)')
  .option(
    '--resolved-task <id-or-number>',
    'Task that resolved this issue (UUID or display number, e.g. TS-abc123)',
  )
  .option(
    '--delivery <status>',
    'Delivery status: on_branch, merged, released (only with a resulting status of resolved)',
  )
  .action(async (idOrNumber: string, status: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await issueStatusCommand(idOrNumber, status, {
      json: globalOpts.json,
      area: globalOpts.area,
      resolution: opts.resolution,
      resolvedTask: opts.resolvedTask,
      delivery: opts.delivery,
    });
  });

// ── Vibe commands ──

const vibe = program
  .command('vibe')
  .description('Manage vibes');

vibe
  .command('log [content]')
  .description('Log a new vibe')
  // Content is positional, matching every other "create something" command.
  .requiredOption('--type <type>', 'Type: note, code_change, decision, discovery, exploration, fix')
  .option('--title <title>', 'Optional title')
  .option('--task <uuid>', 'Related task UUID (this endpoint does not accept display numbers)')
  .action(async (content: string | undefined, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await vibeLogCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
      content,
      type: opts.type,
      title: opts.title,
      task: opts.task,
    });
  });

vibe
  .command('list')
  .description(VIBES_DESCRIPTION)
  .option('--type <type>', 'Filter by type')
  .option('--since <date>', 'Filter since date (ISO or "today"/"this_week")')
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await vibeListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      since: opts.since,
      limit: opts.limit,
      all: opts.all,
    });
  });

vibe
  .command('show <id-or-number>')
  .description('Show full vibe details (UUID or display number, e.g. VB-a1b2c3)')
  .action(async (id: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await vibeShowCommand(id, {
      json: globalOpts.json,
      area: globalOpts.area,
    });
  });

vibe
  .command('update <id-or-number>')
  .description('Update a vibe (UUID or display number, e.g. VB-a1b2c3)')
  .option('--type <type>', 'New type')
  .option('--title <title>', 'New title')
  .option('--content <text>', 'New content')
  .option('--metadata <json>', 'JSON metadata')
  .action(async (id: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await vibeUpdateCommand(id, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      title: opts.title,
      content: opts.content,
      metadata: opts.metadata,
    });
  });

vibe
  .command('delete <id-or-number>')
  .description(
    'Delete a vibe permanently (UUID or display number, e.g. VB-a1b2c3). Asks first; ' +
      'pass --yes to confirm non-interactively',
  )
  .action(async (id: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await vibeDeleteCommand(id, {
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
    });
  });

// ── Idea commands ──

const idea = program
  .command('idea')
  .description('Manage ideas');

idea
  .command('list')
  .description(IDEAS_DESCRIPTION)
  .option('--status <statuses>', IDEA_STATUS_HELP, 'pending,accepted')
  .option('--priority <priority>', 'Filter by priority (critical, high, medium, low)')
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await ideaListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      priority: opts.priority,
      limit: opts.limit,
      all: opts.all,
    });
  });

idea
  .command('show <id-or-number>')
  .description('Show full idea details (UUID or idea number)')
  .action(async (idOrNumber: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await ideaShowCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
    });
  });

idea
  .command('add [content]')
  .description(
    'Add a new idea — into the area this directory maps to, or at workspace level when ' +
      'run from the workspace root',
  )
  // Content is positional, matching every other "create something" command.
  .option('--title <title>', 'Optional short title')
  .option('--priority <priority>', 'Priority (critical, high, medium, low)')
  // Declared here so `idea add --help` lists it, but it is the PROGRAM-level
  // `--workspace [path]` that actually parses the token (Commander gives a parent's option
  // precedence anywhere in argv) — hence the `=== true` test below, on the merged options:
  // a bare `--workspace` arrives as the boolean, `--workspace <path>` as the string that
  // means "local workspace directory" and has nothing to do with this flag.
  .option(
    '--workspace',
    'File the idea at workspace level (no area), even from an area directory. ' +
      'Contradicts --area',
  )
  .action(async (content: string | undefined, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await ideaAddCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      yes: globalOpts.yes,
      content,
      title: opts.title,
      priority: opts.priority,
      workspace: opts.workspace === true || globalOpts.workspace === true,
    });
  });

idea
  .command('update <id-or-number>')
  .description('Update an idea\'s title, text or priority (status has its own command)')
  .option('--title <title>', 'New title')
  .option('--content <text>', 'New text')
  .option('--priority <priority>', 'New priority (critical, high, medium, low)')
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await ideaUpdateCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      title: opts.title,
      content: opts.content,
      priority: opts.priority,
    });
  });

idea
  .command('status <id-or-number>')
  .description('Update idea status')
  .requiredOption('--status <status>', 'New status: pending, accepted, used, rejected')
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await ideaStatusCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
    });
  });

// ── Orbit commands ──

const orbit = program
  .command('orbit')
  .description('Manage orbits and orbit items');

orbit
  .command('list')
  .description('List orbits (workspace-scoped from the area context)')
  .option('--workspace-id <slug-or-uuid>', 'Filter by workspace (slug or UUID)')
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      // The global `--workspace` is a directory, never a filter. The global `--workspace-id`
      // is picked up as the fallback.
      workspaceId: opts.workspaceId ?? globalOpts.workspaceId,
    });
  });

orbit
  .command('show <orbit-id-or-slug>')
  .description('Show orbit details (areas, task counts, resources)')
  .action(async (orbitIdOrSlug: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitShowCommand(orbitIdOrSlug, {
      json: globalOpts.json,
      area: globalOpts.area,
    });
  });

orbit
  .command('create <name>')
  .description('Create a new orbit (no delete exists — archive via orbit update)')
  .option('--desc <description>', 'Orbit description')
  .option('--color <hex>', 'Color (#rgb or #rrggbb, e.g. #5B8DEF)')
  .option('--areas <ids>', 'Comma-separated area UUIDs to link')
  .action(async (name: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitCreateCommand(name, {
      json: globalOpts.json,
      area: globalOpts.area,
      desc: opts.desc,
      color: opts.color,
      areas: opts.areas,
    });
  });

orbit
  .command('update <orbit-id-or-slug>')
  .description('Update an orbit (name, description, status, color)')
  .option('--name <name>', 'New name')
  .option('--desc <description>', 'New description')
  .option('--status <status>', 'Status: active, completed, archived')
  .option('--color <hex>', 'Color (#rgb or #rrggbb)')
  .action(async (orbitIdOrSlug: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitUpdateCommand(orbitIdOrSlug, {
      json: globalOpts.json,
      area: globalOpts.area,
      name: opts.name,
      desc: opts.desc,
      status: opts.status,
      color: opts.color,
    });
  });

orbit
  .command('items <orbit-id-or-slug>')
  .description('List all items in an orbit')
  .option('--type <type>', 'Filter by type: task, issue, vibe, idea, document')
  .action(async (orbitIdOrSlug: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitItemsCommand(orbitIdOrSlug, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
    });
  });

orbit
  .command('attach <orbit-id-or-slug>')
  .description('Attach an object to an orbit')
  .requiredOption('--type <type>', 'Object type: task, issue, vibe, idea, document')
  // The server resolves display numbers for the numbered types (task/issue/vibe/idea).
  // Documents have no display number, so `--type document` requires a UUID.
  .requiredOption(
    '--id <id-or-number>',
    'Object UUID or display number (TS-/IS-/VB-/ID-); documents are UUID-only',
  )
  .option('--note <text>', 'Optional note for the attachment')
  .action(async (orbitIdOrSlug: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitAttachCommand(orbitIdOrSlug, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      id: opts.id,
      note: opts.note,
    });
  });

orbit
  .command('detach <orbit-id-or-slug>')
  .description('Detach an object from an orbit')
  .requiredOption('--type <type>', 'Object type: task, issue, vibe, idea, document')
  .requiredOption(
    '--id <id-or-number>',
    'Object UUID or display number (TS-/IS-/VB-/ID-); documents are UUID-only',
  )
  .action(async (orbitIdOrSlug: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitDetachCommand(orbitIdOrSlug, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      id: opts.id,
    });
  });

const orbitArea = orbit
  .command('area')
  .description('Manage orbit-area links');

orbitArea
  .command('link <orbit-id-or-slug> <area-id>')
  .description('Link an area to an orbit')
  .action(async (orbitIdOrSlug: string, areaId: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitAreaLinkCommand(orbitIdOrSlug, areaId, {
      json: globalOpts.json,
      area: globalOpts.area,
    });
  });

orbitArea
  .command('unlink <orbit-id-or-slug> <area-id>')
  .description('Unlink an area from an orbit')
  .action(async (orbitIdOrSlug: string, areaId: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitAreaUnlinkCommand(orbitIdOrSlug, areaId, {
      json: globalOpts.json,
      area: globalOpts.area,
    });
  });

orbit
  .command('dep <orbit-id-or-slug> <target-orbit-id>')
  .description('Add an orbit-to-orbit dependency (no remove exists in the API)')
  .option('--note <text>', 'Optional note for the dependency')
  .action(async (orbitIdOrSlug: string, targetOrbitId: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await orbitDepAddCommand(orbitIdOrSlug, targetOrbitId, {
      json: globalOpts.json,
      area: globalOpts.area,
      note: opts.note,
    });
  });

// ── Intent commands ──

const intent = program
  .command('intent')
  .description('Manage intents (workspace-level desired outcomes)');

intent
  .command('list')
  .description(INTENTS_DESCRIPTION)
  .option('--status <statuses>', INTENT_STATUS_HELP)
  .option('--mission <id-or-number>', 'Only intents of this mission (MS-xxxxxx, code or UUID)')
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await intentListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      mission: opts.mission,
      limit: opts.limit,
      all: opts.all,
    });
  });

intent
  .command('show <id-or-number>')
  .description('Show full intent details (UUID or IN-prefixed number)')
  // Commander turns `--no-logs` into `opts.logs === false` (default true).
  .option('--no-logs', 'Skip the embedded work-log tail (`?logs=0`) — a smaller payload')
  // Same Commander negation pattern: `--no-bundle` → `opts.bundle === false`.
  .option(
    '--no-bundle',
    'Skip the embedded context bundle (`?bundle=0`) — docs, mission, siblings, items',
  )
  .option(
    '--slim',
    'Freshness probe (`?slim=1`): handle, TL;DRs, task counts and the ' +
      'updated_at/last_log_id pair instead of the full body (wins over the other flags)',
  )
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await intentShowCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      logs: opts.logs,
      bundle: opts.bundle,
      slim: opts.slim,
    });
  });

intent
  .command('create <title>')
  .description('Create a new intent')
  .option('--outcome <text>', 'Desired outcome')
  .option('--design <text>', 'Design notes (markdown)')
  .option('--plan <text>', 'Plan notes (markdown)')
  .option('--status <status>', 'Initial status: new, design, plan, build, in_review, done, cancelled (default new)')
  // PUT /intents/{id}/orbit accepts only an existing orbit's UUID — unlike
  // POST /tasks it takes no slug. `orbit list` prints the UUID.
  .option('--orbit <uuid>', 'Attach the intent to an orbit after creation (UUID, not a slug)')
  .option(
    '--areas <slugs>',
    "Declare the intent's areas at creation: comma-separated slugs or UUIDs",
  )
  // Written after the create as one POST /intents/{id}/logs per entry — the create
  // endpoint takes no logs[]. A failed entry does not undo the create; the command
  // reports the created intent plus which entries failed, and exits non-zero.
  .option('--log <type:content>', LOG_FLAG_HELP, collect, [])
  .action(async (title: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await intentCreateCommand(title, {
      json: globalOpts.json,
      area: globalOpts.area,
      outcome: opts.outcome,
      design: opts.design,
      plan: opts.plan,
      status: opts.status,
      orbit: opts.orbit,
      areas: opts.areas,
      log: opts.log,
    });
  });

intent
  .command('update <id-or-number>')
  .description('Update an intent (title, outcome, design, plan, status, declared areas)')
  .option('--title <title>', 'New title')
  .option('--outcome <text>', 'New outcome')
  .option('--design <text>', 'New design notes (markdown)')
  .option('--plan <text>', 'New plan notes (markdown)')
  .option('--status <status>', 'Status: new, design, plan, build, in_review, done, cancelled')
  .option(
    '--roadmap-priority <lane>',
    `Roadmap lane: ${INTENT_ROADMAP_PRIORITIES.join(', ')} (quote the two-word ones)`,
  )
  .option(
    '--areas <slugs>',
    "Declare the intent's areas: comma-separated slugs or UUIDs (replaces the declared set)",
  )
  .option('--log <type:content>', LOG_FLAG_HELP, collect, [])
  .option(
    '--close-with-open-items <choice>',
    "Answer to a refused close over open child items: 'relocate' (move them to the workspace backlog), 'cancel' (close them as not happening), or 'force' (close leaving them attached)",
  )
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await intentUpdateCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      title: opts.title,
      outcome: opts.outcome,
      design: opts.design,
      plan: opts.plan,
      status: opts.status,
      roadmapPriority: opts.roadmapPriority,
      areas: opts.areas,
      log: opts.log,
      closeWithOpenItems: opts.closeWithOpenItems,
    });
  });

intent
  .command('link <id-or-number>')
  .description('Link a task or issue to an intent')
  .requiredOption('--type <type>', 'Object type: task, issue')
  // The server resolves `item_id` (uuid, display number or bare code) itself — the
  // reference travels verbatim, never resolved client-side.
  .requiredOption('--id <id-or-number>', 'Object UUID or display number (e.g. TS-abc123, IS-abc123)')
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await intentLinkCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      id: opts.id,
    });
  });

intent
  .command('unlink <id-or-number>')
  .description('Unlink a task or issue from an intent')
  .requiredOption('--type <type>', 'Object type: task, issue')
  .requiredOption('--id <id-or-number>', 'Object UUID or display number (e.g. TS-abc123, IS-abc123)')
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await intentUnlinkCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      id: opts.id,
    });
  });

intent
  .command('orbit <id-or-number> [orbit-uuid]')
  .description('Set or clear the orbit of an intent (the orbit is named by UUID, not by slug)')
  .option('--clear', 'Clear the orbit instead of setting one')
  .action(async (idOrNumber: string, orbitId: string | undefined, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await intentOrbitCommand(idOrNumber, orbitId, {
      json: globalOpts.json,
      area: globalOpts.area,
      clear: opts.clear,
    });
  });

// ── Mission commands ──

const mission = program
  .command('mission')
  .description('Manage missions (time-boxed workspace focus)');

mission
  .command('list')
  .description(MISSIONS_DESCRIPTION)
  .option('--status <statuses>', MISSION_STATUS_HELP)
  .option('--limit <n>', LIMIT_HELP)
  .option('--all', ALL_HELP, false)
  .action(async (opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await missionListCommand({
      json: globalOpts.json,
      area: globalOpts.area,
      status: opts.status,
      limit: opts.limit,
      all: opts.all,
    });
  });

mission
  .command('show <id-or-number>')
  .description('Show full mission details (UUID or MS-prefixed number)')
  .action(async (idOrNumber: string, _opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await missionShowCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
    });
  });

mission
  .command('create <title>')
  .description('Create a new mission (always starts as "new")')
  .option('--desc <description>', 'Mission description')
  .option('--outcome <text>', 'Desired outcome (max 500 chars)')
  .option('--end-date <date>', 'Target end date (YYYY-MM-DD)')
  .action(async (title: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await missionCreateCommand(title, {
      json: globalOpts.json,
      area: globalOpts.area,
      desc: opts.desc,
      outcome: opts.outcome,
      endDate: opts.endDate,
    });
  });

mission
  .command('update <id-or-number>')
  .description('Update a mission (title, description, outcome, end date)')
  .option('--title <title>', 'New title')
  .option('--desc <description>', 'New description')
  .option('--outcome <text>', 'New outcome')
  .option('--end-date <date>', 'New end date (YYYY-MM-DD)')
  .option('--log <type:content>', LOG_FLAG_HELP, collect, [])
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await missionUpdateCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      title: opts.title,
      desc: opts.desc,
      outcome: opts.outcome,
      endDate: opts.endDate,
      log: opts.log,
    });
  });

mission
  .command('status <id-or-number> <status>')
  .description('Set mission lifecycle status (active, completed, cancelled; only one mission can be active)')
  .option('--move-to <mission-id>', 'Mission to move unfinished work to when completing/cancelling')
  .option('--log <type:content>', LOG_FLAG_HELP, collect, [])
  .action(async (idOrNumber: string, status: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await missionStatusCommand(idOrNumber, status, {
      json: globalOpts.json,
      area: globalOpts.area,
      moveTo: opts.moveTo,
      log: opts.log,
    });
  });

mission
  .command('link <id-or-number>')
  .description('Link a task, issue, idea, or intent to a mission (clears intent_id on tasks/issues)')
  .requiredOption('--type <type>', 'Object type: task, issue, idea, intent')
  // The server resolves `item_id` (uuid, display number or bare code) itself — the
  // reference travels verbatim, never resolved client-side.
  .requiredOption('--id <id-or-number>', 'Object UUID or display number (TS-/IS-/ID-/IN-)')
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await missionLinkCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      id: opts.id,
    });
  });

mission
  .command('unlink <id-or-number>')
  .description('Unlink a directly-linked item from a mission')
  .requiredOption('--type <type>', 'Object type: task, issue, idea, intent')
  .requiredOption('--id <id-or-number>', 'Object UUID or display number (TS-/IS-/ID-/IN-)')
  .action(async (idOrNumber: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await missionUnlinkCommand(idOrNumber, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      id: opts.id,
    });
  });

// ── Dependency commands ──

const dep = program
  .command('dep')
  .description('Manage task dependencies');

dep
  .command('add <id-or-number> <target-id-or-number>')
  .description('Add a dependency between tasks')
  .option('--type <type>', 'Dependency type: depends_on, related', 'depends_on')
  .option('--note <text>', 'Optional note for the dependency')
  .action(async (taskId: string, targetTaskId: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await depAddCommand(taskId, targetTaskId, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
      note: opts.note,
    });
  });

dep
  .command('remove <id-or-number> <target-id-or-number>')
  .description('Remove a dependency between tasks')
  .option('--type <type>', 'Dependency type to remove: depends_on, related')
  .action(async (taskId: string, targetTaskId: string, opts, cmd) => {
    const globalOpts = cmd.optsWithGlobals();
    await depRemoveCommand(taskId, targetTaskId, {
      json: globalOpts.json,
      area: globalOpts.area,
      type: opts.type,
    });
  });

// `task` has subcommands; this keeps `orbitmap task TS-x` on the show path
// and refuses an unknown `task <word>` here, where the real subcommands can be named.
const routed = routeTaskArgv(process.argv);
if (routed.error) {
  printValidationError(routed.error, process.argv.includes('--json'));
  process.exit(1);
}

program.parse(routed.argv);
