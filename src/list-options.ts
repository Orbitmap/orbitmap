/**
 * The shared option surface of the list commands.
 *
 * Lives outside `src/index.ts` so it can be read by a test: `index.ts` calls
 * `program.parse()` at import time, so nothing can import it, and the help text is part of
 * the contract rather than decoration. Every list states what it spans and what would narrow
 * it: a description that does not match what the API actually filters leaves a caller who
 * cannot see a row no way to learn that the list is lying by omission.
 */
import { ALL_AREAS, splitAreaRefs } from './workspace-resolve.js';

/** The sentence every area-scoped list carries: what it spans, and how to narrow it. */
export const LIST_SCOPE_NOTE =
  "Spans every area you can reach, not just this directory's — pass --area <slug[,slug]> " +
  'to narrow';

export const LIMIT_HELP = 'Rows per page (default 30, max 100)';

export const ALL_HELP = 'Follow every page to the end and print every row';

export const TASKS_DESCRIPTION =
  'List tasks across EVERY area you can reach and EVERY assignee — not just your own, and ' +
  "not just this directory's area. Grouped by area, 30 rows per page. Narrow with --area / " +
  '--agent / --unassigned / --intent / --mission, or take the whole thing with --all';

export const ISSUES_DESCRIPTION = `List issues. ${LIST_SCOPE_NOTE}`;
export const IDEAS_DESCRIPTION = `List ideas. ${LIST_SCOPE_NOTE}`;
export const VIBES_DESCRIPTION = `List vibes. ${LIST_SCOPE_NOTE}`;
export const DOCS_DESCRIPTION =
  'List documents (with sections count and context). Spans every area you can reach plus the ' +
  'workspace-level ones — pass --area <slug[,slug]> to narrow';
export const INTENTS_DESCRIPTION = 'List intents — workspace-wide, every assignee';
export const MISSIONS_DESCRIPTION = 'List missions — workspace-wide, every assignee';

/** `all` is accepted by every list since API 9.0.0 and is the one spelling of "do not filter". */
export const TASK_STATUS_HELP =
  'Filter by status (comma-separated, or `all`; default todo,in_progress)';
export const ISSUE_STATUS_HELP =
  'Filter by status (comma-separated, or `all`; default open,investigating)';
export const IDEA_STATUS_HELP =
  'Filter by status (comma-separated, or `all`; default pending,accepted)';
export const INTENT_STATUS_HELP =
  'Filter by status (comma-separated, or `all`; default new,design,plan,build,in_review)';
export const MISSION_STATUS_HELP =
  'Filter by status (comma-separated, or `all`; default new,active)';
export const DOC_STATUS_HELP =
  'Filter by status (comma-separated, or `all`; default published)';

/**
 * The commands that accept `--area a,b`, i.e. the ones where an area is a FILTER.
 *
 * Everywhere else an area is the write target or the lookup context and exactly one is
 * required: silently taking the first of several would create an object in an area the caller
 * did not name — the misfiled-write failure of src/write-target.ts with extra steps. Names are `command` or
 * `parent command`, matching how a user types them.
 */
export const MULTI_AREA_COMMANDS: readonly string[] = [
  'tasks',
  'issues',
  'ideas',
  'vibes',
  'docs',
  'issue list',
  'idea list',
  'vibe list',
];

/**
 * The document scope model, in one sentence, on every document command's help.
 *
 * Without it `--workspace-id` reads as "put this document somewhere else" rather than
 * "name the workspace". A caller who does
 * not know that zero area links IS a scope cannot tell an area document from a
 * workspace-level one, and every refusal about scope then reads as a wrong reference.
 */
export const DOCUMENT_SCOPE_NOTE =
  'A document belongs to a workspace and is linked to any number of areas; zero links ' +
  'means workspace scope';

/**
 * The document commands that WRITE — where `--area all` is meaningless and dangerous.
 *
 * `all` clears the list filter and nothing else (`explicitAreaRefs`), so the lower rungs of
 * the ladder still supply a context area and `X-Orbitmap-Area` still goes out on the write.
 * "Span everything" would therefore silently mean "whatever this directory maps to". Names
 * are `command` or `parent command`, matching how a user types them.
 */
export const DOCUMENT_WRITE_COMMANDS: readonly string[] = [
  'doc-import',
  'doc-update',
  'doc-patch',
  'doc-meta',
  'doc-status',
  'doc-share',
  'doc-unshare',
  'doc-visibility',
];

/** `tasks`, or `issue list` — the path a user would type, for the check below. */
export function commandPath(name: string, parent?: string): string {
  return parent && parent !== 'orbitmap' ? `${parent} ${name}` : name;
}

/**
 * Reject `--area a,b` on a command that needs exactly one area, naming what to do instead.
 * Returns the message, or `undefined` when the invocation is fine.
 */
export function multiAreaRejection(path: string, area: string | undefined): string | undefined {
  if (!area) return undefined;

  const refs = splitAreaRefs(area).filter((ref) => ref.toLowerCase() !== ALL_AREAS);
  if (refs.length < 2 || MULTI_AREA_COMMANDS.includes(path)) return undefined;

  return (
    `--area named ${refs.length} areas (${refs.join(', ')}), but \`${path}\` needs exactly ` +
    'one: it is the area this command writes to, or looks the object up in. Several areas ' +
    `are a list filter — they work on ${MULTI_AREA_COMMANDS.join(', ')}.`
  );
}

/**
 * Reject `--area all` on a document WRITE, naming what actually declares scope.
 *
 * Deliberately separate from {@link multiAreaRejection}, which strips `all` before counting
 * because `all` is not an area — correct for a list, and the reason the multi-area guard
 * does not fire on `--area all`. Here `all` is the whole problem: it reads as "any
 * area", the CLI still sends one, and the caller believes they said something about scope
 * when they said nothing. `--area all,web` is refused too — mixing the two spellings is the
 * same confusion with an extra step.
 *
 * Returns the message, or `undefined` when the invocation is fine.
 */
export function allAreasWriteRejection(
  path: string,
  area: string | undefined,
): string | undefined {
  if (!area || !DOCUMENT_WRITE_COMMANDS.includes(path)) return undefined;

  const refs = splitAreaRefs(area);
  if (!refs.some((ref) => ref.toLowerCase() === ALL_AREAS)) return undefined;

  const declaresScope =
    path === 'doc-import'
      ? 'Say where the new document belongs with --scope workspace|area (and --workspace-id ' +
        'to name which workspace).'
      : 'The document is reached by its own id or slug across the whole workspace, so ' +
        '--area only sets the context area — drop it, or name exactly one.';

  return (
    `--area all is a list filter, not a scope: \`${path}\` still sends exactly one area ` +
    `context, so "all" would quietly mean "whichever area this directory maps to". ` +
    `${declaresScope} ${DOCUMENT_SCOPE_NOTE}.`
  );
}
