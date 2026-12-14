/**
 * `orbitmap areas` — the areas this agent can reach.
 *
 * The last column is not headed "Current" with a bare `*`, which would read as user state
 * ("this is where I am working"). It is not: it is whichever area the resolution ladder
 * happens to produce from the current directory, i.e. a technical default for fetching
 * context. It is headed **"Resolves to"** and annotated with the
 * rung that produced it, so the difference between "my project's config says so" and
 * "a machine-wide leftover says so" is visible at a glance.
 */
import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, formatTable } from '../output.js';
import { loadConfig } from '../config.js';
import { resolveArea, type AreaSource } from '../workspace-resolve.js';
import { isStrongAreaSource } from '../write-target.js';

interface AreasResponse {
  data: Array<{
    id: string;
    name: string;
    slug: string;
    description: string | null;
    role: string;
    workspace: {
      id: string;
      name: string;
      slug: string;
    } | null;
    _current: boolean;
  }>;
  meta: { count: number };
}

export async function areasCommand(options: {
  json: boolean;
}): Promise<void> {
  try {
    const client = await createAdapter();
    const response = (await client.getAreas()) as AreasResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const areas = response.data;

    if (areas.length === 0) {
      console.log('No areas found.');
      return;
    }

    // `_current` is the server's answer to "which area did this request carry"; the rung
    // is purely local, so it is resolved here rather than read off the response. The global
    // config must be passed in explicitly — it is the (weak) rung this column exists to expose.
    const source = resolveArea({ config: await loadConfig() }).source;

    console.log(
      formatTable(
        ['Name', 'Slug', 'Workspace', 'Role', 'Resolves to'],
        areas.map((a) => [
          a.name,
          a.slug,
          a.workspace?.name ?? '',
          a.role,
          a._current ? `* ${sourceNote(source)}` : '',
        ]),
      ),
    );
    console.log(
      '\n"Resolves to *" is where commands run from this directory land by default — a ' +
        'resolution default, not a choice you made. Pass --area <slug> to target another ' +
        'area; `orbitmap context` shows the directory → area map.',
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}

/** Short parenthetical naming the rung, flagged when it is the weak machine-wide one. */
function sourceNote(source: AreaSource | undefined): string {
  if (!source) return '';
  return isStrongAreaSource(source)
    ? `(from ${source})`
    : `(from ${source} — machine-wide default, not this project)`;
}
