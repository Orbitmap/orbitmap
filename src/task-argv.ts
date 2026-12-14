import { isObjectNumber, isUuid } from './id-resolve.js';

/**
 * Routing for `orbitmap task …`, the one command that takes both a reference and
 * subcommands.
 *
 * `orbitmap task TS-abc123` is the form every skill, doc and agent instruction types, but
 * `task` also carries subcommands (`task show`, `task update`), and Commander cannot have
 * both a positional argument and subcommands on one command. Rather than break that form,
 * the argv is rewritten before parsing: a second token that is a task REFERENCE gets an
 * explicit `show` in front of it, so `orbitmap task TS-x` runs `orbitmap task show TS-x`.
 *
 * A token that is neither a subcommand nor a reference is NOT routed to the show path,
 * where it would die as a NOT_FOUND lookup for a task nobody named: it is refused here,
 * naming the real subcommands.
 *
 * This is routing, not resolution — the reference itself is never rewritten, stripped or
 * looked up (`tests/reference-passthrough.test.ts`); only the word `show` is inserted.
 */

/** The subcommands `task` actually has. `help` is Commander's own and passes through. */
export const TASK_SUBCOMMANDS = ['show', 'update'] as const;

/** Program-level options that take a value, so their value is never read as the command. */
const VALUE_OPTIONS = new Set(['--area', '--workspace', '--workspace-id']);

/**
 * Does this token name a task?
 *
 * The three forms the task commands accept: a uuid, a display number / bare code
 * (`TS-abc123`, `abc123` — {@link isObjectNumber}), and a plain numeric task number, which
 * `isObjectNumber` does not match because it is not six base-36 characters.
 */
export function looksLikeTaskReference(token: string): boolean {
  const value = token.trim();
  if (value.length === 0) return false;
  return isUuid(value) || isObjectNumber(value) || /^\d+$/.test(value);
}

export interface TaskArgvRouting {
  /** The argv to parse. Unchanged unless a `show` was inserted. */
  argv: string[];
  /** Set instead when the second token is neither a subcommand nor a reference. */
  error?: string;
}

/** Index of the command word in `argv`, skipping program-level options and their values. */
function commandIndex(argv: readonly string[]): number {
  let i = 2;
  while (i < argv.length) {
    const token = argv[i] as string;
    if (token === '--') return i + 1;
    if (!token.startsWith('-')) return i;
    const next = argv[i + 1];
    const takesValue =
      VALUE_OPTIONS.has(token) && next !== undefined && !next.startsWith('-');
    i += takesValue ? 2 : 1;
  }
  return i;
}

/**
 * Rewrite `orbitmap task <reference>` to `orbitmap task show <reference>`.
 *
 * Everything else is returned untouched: another command, a bare `task`, `task --help`,
 * `task show`/`task update`, `task help`.
 */
export function routeTaskArgv(argv: readonly string[]): TaskArgvRouting {
  const copy = [...argv];
  const index = commandIndex(copy);
  if (copy[index] !== 'task') return { argv: copy };

  const token = copy[index + 1];
  if (token === undefined || token.startsWith('-')) return { argv: copy };
  // Subcommands first, and not only for tidiness: `update` is six lowercase alphanumerics,
  // which is exactly the shape of a bare task code, so the reference test below matches it.
  if (token === 'help' || (TASK_SUBCOMMANDS as readonly string[]).includes(token)) {
    return { argv: copy };
  }

  if (!looksLikeTaskReference(token)) {
    return {
      argv: copy,
      error:
        `\`task ${token}\` is neither a task reference nor a \`task\` subcommand. ` +
        `Subcommands: ${TASK_SUBCOMMANDS.join(', ')}. A reference is a UUID, a display ` +
        'number like TS-abc123, its bare code, or a task number.',
    };
  }

  copy.splice(index + 1, 0, 'show');
  return { argv: copy };
}
