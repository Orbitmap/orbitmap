/**
 * Store-private: how an entity's typed content (`ContentFor<K>`) is laid out in the Markdown
 * body of its record file. Only `store.ts` imports this — entity code reads
 * and writes `file.content` and never sees a heading, a separator or a section.
 *
 * Parsing accepts everything the older readers accepted; serialising writes exactly the
 * format earlier versions wrote.
 */

import { DESCRIPTION_HEADING_RE, WORK_LOG_HEADING, WORK_LOG_HEADING_RE, WORK_LOG_NOTE } from './markdown-sections.js';
import { splitTaskBody } from './shapes.js';
import type { ContentFor, EntityKind } from './types.js';

// ── Task body: `## Description` + `## Work Log` ─────────────────────────────

const DESCRIPTION_HEADING = '## Description';

/**
 * Separate a stored task body into the description part and the raw `## Work Log` section
 * (from its heading to the end, verbatim). `description` loses the trailing whitespace before
 * the heading; that run comes back as `separator`, so {@link joinWorkLogSection} can restore
 * a hand-edited file byte for byte. A body without the heading comes back whole, with an
 * empty `workLog`.
 */
export function splitWorkLogSection(body: string): {
  description: string;
  separator: string;
  workLog: string;
} {
  let offset = 0;
  for (const line of body.split('\n')) {
    if (WORK_LOG_HEADING_RE.test(line.replace(/\r$/, ''))) {
      const head = body.slice(0, offset);
      const description = head.replace(/\s+$/, '');
      return { description, separator: head.slice(description.length), workLog: body.slice(offset) };
    }
    offset += line.length + 1;
  }
  return { description: body, separator: '', workLog: '' };
}

/** Inverse of {@link splitWorkLogSection}; `separator` defaults to one blank line. */
export function joinWorkLogSection(description: string, workLog: string, separator = '\n\n'): string {
  return workLog.length > 0 ? `${description}${separator}${workLog}` : description;
}

/** A fresh, empty `## Work Log` section (heading + the append-only note). */
export const EMPTY_WORK_LOG_SECTION = `${WORK_LOG_HEADING}\n\n${WORK_LOG_NOTE}`;

// ── Issue body: `## Description` + optional `## Resolution` ─────────────────

const RESOLUTION_HEADING_RE = /^##[ \t]+resolution[ \t]*$/i;

/**
 * Only the two headings this format writes are section boundaries: any other `## ` line is part
 * of the text around it (a description with `## Repro` reads back whole, as in the cloud). The
 * resolution is written last, so its heading is the LAST `## Resolution` line; such a line inside
 * a text is written as `\\## Resolution` ({@link escapeHeading}). A hand-written body without a
 * `## Description` heading is a description, as a task's is.
 */
function parseIssueSections(body: string): { description: string | null; resolution: string | null } {
  const lines = body.split(/\r?\n/);
  const text = (from: number, to: number): string | null => {
    const part = lines.slice(from, to).join('\n').replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');
    return part.length > 0 ? unescapeHeading(part) : null;
  };
  const description = lines.findIndex((line) => DESCRIPTION_HEADING_RE.test(line));
  let resolution = lines.length - 1;
  while (resolution >= 0 && !RESOLUTION_HEADING_RE.test(lines[resolution]!)) resolution--;
  const end = (start: number, other: number): number => (other > start ? other : lines.length);
  return {
    description:
      description < 0
        ? text(0, resolution < 0 ? lines.length : resolution)
        : text(description + 1, end(description, resolution)),
    resolution: resolution < 0 ? null : text(resolution + 1, end(resolution, description)),
  };
}

const escapeHeading = (text: string): string => text.replace(/^(\\*##[ \t]+resolution[ \t]*)$/gim, '\\$1');
const unescapeHeading = (text: string): string => text.replace(/^\\(\\*##[ \t]+resolution[ \t]*)$/gim, '$1');

/**
 * A `## Work Log` line inside a task's description is written as `\\## Work Log`: unescaped it would
 * start the log section, cut the description there and turn what follows into entries nobody logged.
 */
const escapeWorkLogHeading = (text: string): string => text.replace(/^(\\*##[ \t]+work log[ \t]*)$/gim, '\\$1');
const unescapeWorkLogHeading = (text: string): string => text.replace(/^\\(\\*##[ \t]+work log[ \t]*)$/gim, '$1');

/**
 * Hand-written text above the first heading of a task or issue file: no field holds it, so a
 * rewrite of the sections puts it back. Empty when there is none (or no heading at all: then the
 * text is the description).
 */
export function unmappedPreamble(kind: EntityKind, body: string): string {
  if (kind !== 'task' && kind !== 'issue') return '';
  // A `## Description` line inside a task's work log is log text, not the section.
  const lines = (kind === 'task' ? splitWorkLogSection(body).description : body).split('\n');
  const isHeading = (line: string): boolean =>
    DESCRIPTION_HEADING_RE.test(line) || (kind === 'issue' && RESOLUTION_HEADING_RE.test(line));
  const first = lines.findIndex((line) => isHeading(line.replace(/\r$/, '')));
  if (first < 0 || !lines.some((line) => DESCRIPTION_HEADING_RE.test(line.replace(/\r$/, '')))) return '';
  return lines.slice(0, first).join('\n').trim();
}

// ── Per-kind parse / serialise ──────────────────────────────────────────────

/** An entity's content from its (frontmatter-less, normalised) Markdown body. */
export function parseContent<K extends EntityKind>(kind: K, body: string): ContentFor<K> {
  const whole = body.length > 0 ? body : null;
  const content: ContentFor<EntityKind> =
    kind === 'task'
      ? { description: unescapeWorkLogHeading(splitTaskBody(body).description) || null }
      : kind === 'issue'
        ? parseIssueSections(body)
        : kind === 'intent'
          ? { outcome: whole }
          : kind === 'mission'
            ? { description: whole }
            : { content: whole };
  return content as ContentFor<K>;
}

/**
 * The Markdown body for an entity's content. A task's work log is not part of it — the store
 * attaches the section separately.
 */
export function serialiseContent<K extends EntityKind>(kind: K, content: ContentFor<K>): string {
  const c = content as Record<string, string | null>;
  switch (kind) {
    case 'task':
      return `${DESCRIPTION_HEADING}\n\n${escapeWorkLogHeading((c['description'] ?? '').trim())}`;
    case 'issue': {
      let body = `${DESCRIPTION_HEADING}\n\n${escapeHeading((c['description'] ?? '').trim())}`;
      const resolution = escapeHeading((c['resolution'] ?? '').trim());
      if (resolution.length > 0) body += `\n\n## Resolution\n\n${resolution}`;
      return body;
    }
    case 'intent':
      return c['outcome'] ?? '';
    case 'mission':
      return c['description'] ?? '';
    default:
      return c['content'] ?? '';
  }
}

/** Whether two contents of one kind carry the same fields. */
export function sameContent(a: ContentFor<EntityKind>, b: ContentFor<EntityKind>): boolean {
  const left = a as Record<string, string | null>;
  const right = b as Record<string, string | null>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(
    (key) => (left[key] ?? null) === (right[key] ?? null),
  );
}
