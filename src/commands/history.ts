/**
 * `orbitmap history [ref]` — who changed what, when and with which agent tool (Postgres mode:
 * the database records every change itself, see ADR 0005 decision 4). The other modes refuse:
 * files mode has git for this, the cloud shows it in the app.
 */
import { createAdapter } from '../adapters/factory.js';
import type { HistoryEntry } from '../adapters/types.js';
import { OrbitMapAPIError } from '../errors.js';
import { formatOutput, printError } from '../output.js';

const MAX_VALUE = 80;

function shown(value: unknown): string {
  if (value === null || value === undefined) return '(none)';
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).replace(/\s+/g, ' ').trim();
  if (text === '') return '(empty)';
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE - 1)}…` : text;
}

const VERB = { insert: 'added', update: 'changed', delete: 'removed' } as const;

function lines(entry: HistoryEntry): string[] {
  const who = entry.person?.name ?? (entry.login ? `database login ${entry.login}` : 'unknown');
  const when = entry.at.slice(0, 16).replace('T', ' ');
  const head = `${when}  ${who}${entry.client ? ` (${entry.client})` : ''} ${VERB[entry.action]} ${entry.entity} ${entry.ref ?? entry.entity_id}`;
  return [
    head,
    ...Object.entries(entry.changes).map(([field, change]) =>
      'version' in change
        ? `    ${field}: new content (version ${shown(change.version)})`
        : `    ${field}: ${shown(change.old)} → ${shown(change.new)}`,
    ),
  ];
}

export async function historyCommand(
  ref: string | undefined,
  options: { json: boolean; limit?: string },
): Promise<void> {
  try {
    const limit = options.limit === undefined ? 30 : Number(options.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw OrbitMapAPIError.validation(`--limit must be a whole number from 1 to 500 (got "${options.limit}").`);
    }
    const client = await createAdapter();
    const response = await client.getHistory({ ...(ref ? { ref } : {}), limit });
    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }
    if (response.data.length === 0) {
      console.log('No changes recorded.');
      return;
    }
    for (const entry of response.data) console.log(lines(entry).join('\n'));
    if (response.meta.has_more) console.log(`\nThe newest ${limit} changes. Show more with --limit <n>.`);
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
