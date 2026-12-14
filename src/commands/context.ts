/**
 * `orbitmap context` — the primary context source for AI agents (API 10.0.0).
 *
 * Since API 10.0.0 the server/adapter `/context` envelope is MATCHING MATERIAL for
 * session-focus derivation, not a work queue: the agent identity first, then the area
 * (or workspace) block, missions and intents as handles + TL;DR summaries, standalone
 * mission workitems, the reachable areas, document metadata and `meta.more` — how to
 * fetch deeper per handle type. It carries no task list; task truth lives on the list
 * endpoints.
 *
 * On top of that envelope the command reports everything the *local* resolution knows,
 * so that an agent never has to be told any of it out of band (CLAUDE.md and friends
 * stay static):
 *
 * - which workspace this invocation is scoped to, and where its identity came from,
 * - the full directory → area map visible from the current directory,
 * - which area the current directory resolves to, and through which rung of the ladder.
 *
 * The `--json` field names `workspace`, `areas_map`, `resolved_area` and `area_source` are a
 * contract: agents parse them, so they are additive and must stay stable. The adapter's
 * `data` envelope is passed through untouched.
 */
import { createAdapter } from '../adapters/factory.js';
import type { PostgresReport } from '../postgres-config.js';
import { formatOutput, printError, formatTable } from '../output.js';
import {
  resolveAreaDirectoryMap,
  resolveWorkspaceContext,
  type AreaDirectoryMapping,
  type AreaSource,
  type OrbitMapMode,
  type WorkspaceSource,
} from '../workspace-resolve.js';

/** `missions[]` — handle tier plus the outcome TL;DR. */
interface ContextMission {
  number: string;
  name: string;
  status: string;
  outcome_tldr: string | null;
  /** Present (and true) only when a content-bearing field lacks the `---` TL;DR rule. */
  tldr_missing?: boolean;
}

/** `intents[]` — NO status filter upstream: closed intents are valid matching context. */
interface ContextIntent {
  number: string;
  name: string;
  status: string;
  /** Display number of the intent's mission, or null. */
  mission: string | null;
  /** Declared-over-derived area slugs. */
  areas: string[];
  outcome_tldr: string | null;
  design_tldr: string | null;
  plan_tldr: string | null;
  tldr_missing?: boolean;
}

/** `workitems[]` — mission-linked, intent-less tasks AND issues, never subtasks. */
interface ContextWorkitem {
  number: string;
  title: string;
  status: string;
  area: string | null;
  mission: string | null;
}

/** `areas[]` — the reachable areas, five matching fields. */
interface ContextAreaEntry {
  slug: string;
  name: string;
  description: string | null;
  default_branch: string;
  git_url: string | null;
}

/** `documents[]` — metadata only; `when_to_use` answers "when should I open this". */
interface ContextDocument {
  slug: string;
  title: string;
  when_to_use: string | null;
  scope: string;
}

interface ContextResponse {
  data: {
    /** Identity ping — always first. */
    agent: { id: string; name: string; slug: string; user_id?: number };
    /** Area branch of the response — present when an area context resolved. */
    area?: {
      id: string;
      name: string;
      slug: string;
      description: string | null;
      git_url: string | null;
      default_branch: string;
    };
    /** Workspace branch — the identity block when no area (only a workspace) resolved. */
    workspace?: { id: string; name: string; slug: string };
    missions: ContextMission[];
    intents: ContextIntent[];
    workitems: ContextWorkitem[];
    areas: ContextAreaEntry[];
    documents: ContextDocument[];
    /** `more`: per-handle-type deeper-fetch pointers, rendered as the closing line. */
    meta: { more: Record<string, string> };
  };
  /**
   * Server-composed agent instructions, a top-level sibling of `data` — present only
   * when the server has something to say (today: `first_intent`, an empty-workspace
   * nudge). `text` arrives fully rendered — `Instructions (…):` header at column 0,
   * body indented two spaces — and must be emitted verbatim: the PostToolUse hook
   * lifts those exact bytes from stdout, so the CLI never rewords or re-indents them.
   */
  instructions?: { rule: string; text: string };
}

/**
 * The workspace this invocation is scoped to.
 *
 * Always emitted as an object, with nullable members rather than a null block: a consumer
 * can read `workspace.slug` unconditionally.
 */
export interface ContextWorkspace {
  /** Slug or uuid, whichever identified the workspace; never a path. */
  slug: string | null;
  /** Display name — only known when it can be read from a local `workspace.yml`. */
  name: string | null;
  /** Which rung of the workspace-identity ladder produced {@link ContextWorkspace.slug}. */
  source: WorkspaceSource | null;
  /** Absolute workspace directory; local mode only. */
  path: string | null;
}

/** The `--json` payload: the adapter envelope plus the resolved local context. */
export interface ContextOutput extends ContextResponse {
  workspace: ContextWorkspace;
  /** Every directory → area mapping visible from `cwd`, deepest first. */
  areas_map: AreaDirectoryMapping[];
  /**
   * The area commands actually target from this directory, or `null` (workspace scope).
   *
   * This is the *effective* area, not the raw ladder result: in local mode the workspace's
   * own `default_area` (and the single-area fallback) outrank a leftover machine-wide
   * `area`, so the ladder alone would name an area no command would use.
   */
  resolved_area: string | null;
  /**
   * Rung of the area ladder that produced {@link ContextOutput.resolved_area}, or
   * `'workspace-default'` when the local workspace overrode the ladder.
   */
  area_source: AreaSource | 'workspace-default' | null;
  mode: OrbitMapMode;
  /** Postgres mode only: host, database name, schema version and who is connected. Never the URL. */
  database?: PostgresReport['database'];
  /** Postgres mode only: the person this database login is registered as. */
  person?: PostgresReport['person'];
  /** Directory the resolution ran from — what `resolved_area` is relative to. */
  cwd: string;
}

/** Intent statuses that mean "closed" — kept, not filtered, and marked in the render. */
const CLOSED_INTENT_STATUSES = new Set(['done', 'cancelled']);

/** Mission statuses that mean "closed". */
const CLOSED_MISSION_STATUSES = new Set(['completed', 'cancelled']);

export async function contextCommand(options: {
  json: boolean;
  area?: string;
}): Promise<void> {
  try {
    const client = await createAdapter(options.area);
    const response = (await client.getContext(options.area)) as ContextResponse;

    // Same ladder the adapter itself ran (pure file/env resolution, no network), re-read
    // here so the command can report *why* it resolved the way it did.
    const resolved = await resolveWorkspaceContext({ area: options.area });
    const areasMap = resolveAreaDirectoryMap({
      area: options.area,
      config: resolved.config,
      link: resolved.link,
    });

    // The adapter call above opened the storage, so describing it costs no further connection.
    const storage = client.describeStorage ? await client.describeStorage() : undefined;

    // A database owns its workspace: a cloud `workspace` left in the project config (or the
    // env) names a different thing and must not be reported for it.
    const workspace: ContextWorkspace = storage?.database
      ? { ...storage.workspace, source: null, path: null }
      : {
          slug: resolved.workspace ?? storage?.workspace.slug ?? null,
          name: storage?.workspace.name ?? null,
          source: resolved.workspaceSource ?? null,
          path: resolved.workspacePath ?? null,
        };

    // The adapter is the ground truth for which area a command lands in: local mode lets
    // `workspace.yml`'s `default_area` outrank a global-config area, so reporting the bare
    // ladder result here would tell an agent it is in an area nothing else ever uses.
    const effectiveArea = response.data.area?.slug ?? resolved.area ?? null;
    const areaSource =
      effectiveArea === (resolved.area ?? null)
        ? (resolved.areaSource ?? null)
        : 'workspace-default';

    const output: ContextOutput = {
      ...response,
      workspace,
      areas_map: areasMap,
      resolved_area: effectiveArea,
      area_source: areaSource,
      mode: resolved.mode,
      ...(storage?.database ? { database: storage.database, person: storage.person } : {}),
      cwd: process.cwd(),
    };

    if (options.json) {
      console.log(formatOutput(output, true));
      return;
    }

    const { agent, area, missions, intents, workitems, areas, documents, meta } =
      response.data;

    // Identity first — the agent block opens every session.
    console.log(`Agent: ${agent.name} (${agent.slug})`);
    console.log(`ID:    ${agent.id}`);

    console.log(`\nWorkspace: ${formatWorkspace(workspace)}`);
    if (workspace.source) console.log(`Source:    ${workspace.source}`);
    if (workspace.path) console.log(`Path:      ${workspace.path}`);
    console.log(`Mode:      ${output.mode}`);
    if (output.database && output.person) {
      const { host, name, schema_version: schema } = output.database;
      console.log(`Database:  ${host}/${name} (schema ${schema})`);
      const { name: who, email, number } = output.person;
      console.log(`Person:    ${who}${email ? ` <${email}>` : ''} (#${number})`);
    }

    console.log(
      `\nResolved area: ${
        output.resolved_area
          ? `${output.resolved_area} (source: ${output.area_source ?? 'unknown'})`
          : '(none) — workspace scope; pass --area <slug> for area-scoped commands'
      }`,
    );
    console.log(`Cwd:           ${output.cwd}`);

    if (areasMap.length > 0) {
      console.log(`\nMapped directories (${areasMap.length}):`);
      console.log(
        formatTable(
          ['Area', 'Directory', 'From'],
          areasMap.map((m) => [m.area, m.dir, m.from]),
        ),
      );
    } else {
      console.log('\nMapped directories: none (no `areas` map in .orbitmap/config.json)');
    }

    if (area) {
      console.log(`\nArea:    ${area.name} (${area.slug})`);
      if (area.description) console.log(`Desc:    ${area.description}`);
      if (area.git_url) console.log(`Git:     ${area.git_url}`);
      console.log(`Branch:  ${area.default_branch}`);
    }

    printMissions(missions ?? []);
    printIntents(intents ?? [], missions ?? []);
    printWorkitems(workitems ?? []);

    // Printed even when an area did resolve: knowing the sibling areas is what stops an
    // agent from listing them separately.
    if (areas && areas.length > 0) {
      console.log(`\nAreas (${areas.length}):`);
      console.log(
        formatTable(
          ['Slug', 'Name', 'Branch', 'Git'],
          areas.map((a) => [a.slug, a.name, a.default_branch, a.git_url ?? '']),
        ),
      );
    }

    if (documents && documents.length > 0) {
      console.log(`\nDocuments (${documents.length}) — read with \`doc <slug>\`:`);
      for (const doc of documents) {
        console.log(`  ${doc.slug} — ${doc.title}`);
        if (doc.when_to_use) console.log(`      ${doc.when_to_use}`);
      }
    }

    // The closing pointer line: how to fetch deeper, one entry per handle type.
    const more = Object.values(meta?.more ?? {});
    if (more.length > 0) console.log(`\nMore: ${more.join(' | ')}`);

    // The Instructions section, when the server sent one: a blank line, then the
    // server's text byte-for-byte. The `Instructions (` header at column 0 is the
    // marker the emit-instructions hook greps for — never re-wrap or re-word it.
    if (response.instructions?.text) {
      console.log(`\n${response.instructions.text}`);
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/** `[status]`, with closed statuses visibly marked. */
function statusTag(status: string, closed: ReadonlySet<string>): string {
  return closed.has(status) ? `[${status} — closed]` : `[${status}]`;
}

/** The one TL;DR line an intent gets: outcome first, else design, else plan. */
function intentTldr(intent: ContextIntent): string | null {
  return intent.outcome_tldr ?? intent.design_tldr ?? intent.plan_tldr;
}

/**
 * A TL;DR line under a handle, indented, respecting multiple lines verbatim: the whole
 * list is printed, with no truncation and no cap in the CLI. The server's TL;DR is the
 * full outcomes list (or a `# Summary` paragraph) joined by `\n` rather than a single
 * collapsed line, so every line of a multi-line TL;DR prints, each at the same indent.
 */
function printIndentedTldr(tldr: string | null, indent: string): void {
  if (!tldr) return;
  for (const line of tldr.split('\n')) console.log(`${indent}${line}`);
}

function printMissions(missions: ContextMission[]): void {
  if (missions.length === 0) return;

  console.log(`\nMissions (${missions.length}):`);
  for (const mission of missions) {
    // The active mission is the session's likeliest frame — marked so it reads first.
    const marker = mission.status === 'active' ? '▸' : ' ';
    console.log(
      `  ${marker} ${mission.number} ${mission.name} ${statusTag(mission.status, CLOSED_MISSION_STATUSES)}`,
    );
    printIndentedTldr(mission.outcome_tldr, '      ');
  }
}

/**
 * Intents grouped by mission (in the payload's mission order), then the rest — the
 * backlog and everything outside the reported missions. Closed intents stay visible:
 * "the thing we finished last week" is valid conversational context.
 */
function printIntents(intents: ContextIntent[], missions: ContextMission[]): void {
  if (intents.length === 0) return;

  console.log(`\nIntents (${intents.length}):`);

  const printed = new Set<ContextIntent>();
  const line = (intent: ContextIntent, indent: string): void => {
    printed.add(intent);
    const areas = intent.areas.length > 0 ? ` (${intent.areas.join(', ')})` : '';
    console.log(
      `${indent}${intent.number} ${intent.name} ${statusTag(intent.status, CLOSED_INTENT_STATUSES)}${areas}`,
    );
    printIndentedTldr(intentTldr(intent), `${indent}    `);
  };

  for (const mission of missions) {
    const group = intents.filter((i) => i.mission === mission.number && !printed.has(i));
    if (group.length === 0) continue;
    console.log(`  ${mission.number} — ${mission.name}:`);
    for (const intent of group) line(intent, '    ');
  }

  const rest = intents.filter((i) => !printed.has(i));
  if (rest.length > 0) {
    // Only label the group when there was a grouped section above it.
    if (rest.length < intents.length) console.log('  Backlog / other:');
    for (const intent of rest) line(intent, '    ');
  }
}

function printWorkitems(workitems: ContextWorkitem[]): void {
  if (workitems.length === 0) return;

  console.log(`\nWork items (${workitems.length}) — mission work outside any intent:`);
  for (const item of workitems) {
    const where = [item.area, item.mission].filter(Boolean).join(' · ');
    console.log(
      `  ${item.number} ${item.title} [${item.status}]${where ? ` (${where})` : ''}`,
    );
  }
}

function formatWorkspace(workspace: ContextWorkspace): string {
  if (workspace.name && workspace.slug) return `${workspace.name} (${workspace.slug})`;
  return workspace.name ?? workspace.slug ?? '(not resolved)';
}
