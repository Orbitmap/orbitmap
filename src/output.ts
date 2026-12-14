import { CLI_UPGRADE_REQUIRED, OrbitMapAPIError } from './errors.js';
import { installKind, updateCommand } from './version.js';

export function formatOutput(data: unknown, jsonMode: boolean): string {
  if (jsonMode) {
    return JSON.stringify(data, null, 2);
  }
  if (typeof data === 'string') {
    return data;
  }
  return JSON.stringify(data, null, 2);
}

/**
 * Report a client-side argument rejection and mark the process as failed.
 *
 * A hand-rolled `console.error(JSON.stringify({ error: { message } }))` would produce a
 * `--json` envelope with no `code`, no `status` and no `details` — so a consumer could not
 * branch on `error.code` the way it can for server errors. Routing
 * these through {@link printError} with {@link OrbitMapAPIError.validation} gives client and
 * server rejections one identical envelope (`VALIDATION_ERROR` / 422).
 *
 * Sets `process.exitCode = 1` itself — call sites only need to `return`.
 */
export function printValidationError(
  message: string,
  jsonMode: boolean,
  details?: Record<string, unknown>,
): void {
  printError(OrbitMapAPIError.validation(message, details), jsonMode);
  process.exitCode = 1;
}

/**
 * The update command to print with a 426 CLI_UPGRADE_REQUIRED refusal, or null for any other
 * error. It depends on how THIS copy was installed; the server's `update_command` is the
 * fallback (dev checkouts have no local command).
 */
export function upgradeCommandFor(error: unknown): string | null {
  if (!(error instanceof OrbitMapAPIError) || error.canonicalCode !== CLI_UPGRADE_REQUIRED) return null;
  const serverCommand = error.details?.['update_command'];
  return (
    updateCommand(installKind()) ??
    (typeof serverCommand === 'string' && serverCommand !== '' ? serverCommand : null)
  );
}

export function printError(error: unknown, jsonMode: boolean): void {
  if (error instanceof OrbitMapAPIError) {
    if (jsonMode) {
      console.error(
        JSON.stringify(
          {
            error: {
              code: error.code,
              message: error.message,
              status: error.status,
              details: error.details,
              ...(error.requestId ? { request_id: error.requestId } : {}),
            },
            // The refusal carrier (API 10.8.0): an `instructions` sibling of `error`,
            // present only when the server has something to say about the refusal (today:
            // `intent_close_blocked`). Passed through raw, same as the success-path
            // `instructions` sibling of `data` — never present when the server sent none.
            ...(error.instructions ? { instructions: error.instructions } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`Error [${error.code}] (${error.status}): ${error.message}`);
      if (error.canonicalCode === CLI_UPGRADE_REQUIRED) {
        // The generic details dump (versions) is skipped — the message already names them.
        const command = upgradeCommandFor(error);
        if (command) console.error(`Update: ${command}`);
      } else if (error.details) {
        for (const [field, messages] of Object.entries(error.details)) {
          if (field === 'mapped_directories' && isMappedDirectories(messages)) {
            // `AREA_CONTEXT_REQUIRED` details (see `requireArea`): the whole point of this
            // list is that the user can `cd` into one of the directories, so it must render
            // as paths, not as the generic `[object Object]` the branch below would print.
            console.error('  Mapped directories (cd into one, or pass --area <slug>):');
            for (const { area, dir } of messages) {
              console.error(`    ${area}: ${dir}`);
            }
          } else if (Array.isArray(messages)) {
            for (const msg of messages) {
              const text = msg !== null && typeof msg === 'object' ? JSON.stringify(msg) : String(msg);
              console.error(`  ${field}: ${text}`);
            }
          } else if (messages !== null && typeof messages === 'object') {
            // `sent_context` and friends are plain objects; `String(...)` renders them as
            // the useless `[object Object]`, which hides the very headers the hint is
            // asking the user to check.
            console.error(`  ${field}: ${JSON.stringify(messages)}`);
          } else {
            console.error(`  ${field}: ${String(messages)}`);
          }
        }
      }
      // The refusal carrier: a blank line, then the server's text byte-for-byte —
      // same rendering contract as the success-path Instructions section (see
      // `intent.ts`/`status.ts`). A refusal the agent is meant to act on and retry must
      // not go unseen just because it rode the error path instead of a success envelope.
      if (error.instructions) {
        console.error(`\n${error.instructions.text}`);
      }
      if (error.requestId) console.error(`request id: ${error.requestId}`);
    }
  } else if (error instanceof Error) {
    if (jsonMode) {
      console.error(JSON.stringify({ error: { message: error.message } }, null, 2));
    } else {
      console.error(`Error: ${error.message}`);
    }
  } else {
    console.error(jsonMode ? JSON.stringify({ error: String(error) }) : String(error));
  }
}

/** `[{ area, dir }]` as produced by `requireArea` for `AREA_CONTEXT_REQUIRED`. */
function isMappedDirectories(value: unknown): value is Array<{ area: string; dir: string }> {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as { area?: unknown }).area === 'string' &&
        typeof (entry as { dir?: unknown }).dir === 'string',
    )
  );
}

export function printSuccess(message: string, jsonMode: boolean): void {
  if (jsonMode) {
    console.log(JSON.stringify({ message }));
  } else {
    console.log(message);
  }
}

export function formatTable(
  headers: string[],
  rows: string[][],
): string {
  const colWidths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)),
  );

  const sep = colWidths.map((w) => '-'.repeat(w + 2)).join('+');
  const formatRow = (cells: string[]) =>
    cells.map((c, i) => ` ${(c ?? '').padEnd(colWidths[i]!)} `).join('|');

  const lines: string[] = [];
  lines.push(formatRow(headers));
  lines.push(sep);
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  return lines.join('\n');
}
