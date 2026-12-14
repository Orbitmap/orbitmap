/**
 * Fence-aware structural parser for Markdown — a port of the server's section parser
 * (the `replace_section` / `insert_section` / `delete_section` bounds), so `doc-patch` finds the same sections in a local file as it does in the cloud.
 *
 * CommonMark rules, as the server applies them:
 * - Opening fence: 0-3 spaces, then 3+ backticks or tildes and an optional info string
 *   (which may not hold a backtick when the fence is made of backticks).
 * - Closing fence: the same character, at least as long as the opener, no info string,
 *   0-3 spaces. A backtick fence never closes a tilde block and vice versa.
 * - ATX heading: 0-3 spaces, 1-6 `#`, then a space or the end of the line. No line inside
 *   an open fence is a heading.
 *
 * Line numbers are 1-indexed and `line_end` is inclusive. Keep this in step with the server's
 * parser — the point of the port is identical answers for the same document.
 */

export interface Heading {
  heading: string;
  level: number;
  line_start: number;
  line_end: number;
}

export interface FenceReport {
  balanced: boolean;
  open_line: number | null;
  open_marker: string | null;
}

// `[^\n]*` rather than `.`: PCRE's `.` matches a lone `\r`, JS's does not.
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const ATX_HEADING = /^ {0,3}(#{1,6})( |$)/;

/** The server-side `trim()` — exactly space, tab, LF, CR, NUL and VT, unlike JS `trim()`. */
export function phpTrim(value: string): string {
  return value.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');
}

/** Split into lines, normalising CRLF first. */
function toLines(markdown: string): string[] {
  return markdown.replaceAll('\r\n', '\n').split('\n');
}

function opensFence(line: string): string | null {
  const match = FENCE_LINE.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  if (marker[0] === '`' && match[2]!.includes('`')) return null;
  return marker;
}

function closesFence(line: string, openMarker: string): boolean {
  const match = FENCE_LINE.exec(line);
  if (!match) return false;
  const marker = match[1]!;
  if (marker[0] !== openMarker[0]) return false;
  if (marker.length < openMarker.length) return false;
  return phpTrim(match[2]!) === '';
}

/** One pass: headings outside fences plus the fence still open at the end, if any. */
function scan(lines: string[]): {
  headings: Heading[];
  open_line: number | null;
  open_marker: string | null;
} {
  const headings: Heading[] = [];
  let openMarker: string | null = null;
  let openLine: number | null = null;

  lines.forEach((line, index) => {
    if (openMarker !== null) {
      if (closesFence(line, openMarker)) {
        openMarker = null;
        openLine = null;
      }
      return;
    }

    const marker = opensFence(line);
    if (marker !== null) {
      openMarker = marker;
      openLine = index + 1;
      return;
    }

    const match = ATX_HEADING.exec(line);
    if (match) {
      headings.push({
        heading: phpTrim(line),
        level: match[1]!.length,
        line_start: index + 1,
        line_end: 0,
      });
    }
  });

  return { headings, open_line: openLine, open_marker: openMarker };
}

/**
 * Headings outside fenced code. `line_end` runs to the line before the next heading of the
 * same or a higher level (parents include their subsections), or to the end of the document.
 */
export function headings(markdown: string): Heading[] {
  const lines = toLines(markdown);
  const found = scan(lines).headings;

  for (let i = 0; i < found.length; i += 1) {
    let lineEnd = lines.length;
    for (let j = i + 1; j < found.length; j += 1) {
      if (found[j]!.level <= found[i]!.level) {
        lineEnd = found[j]!.line_start - 1;
        break;
      }
    }
    found[i]!.line_end = lineEnd;
  }
  return found;
}

/** Whether every fenced block is closed; otherwise where the last open one started. */
export function fenceReport(markdown: string): FenceReport {
  const { open_line, open_marker } = scan(toLines(markdown));
  return { balanced: open_marker === null, open_line, open_marker };
}

/**
 * Line range of the section a heading introduces. The heading is matched by `trim()`
 * equality against the heading line — the rule the patch operations use. `null` when absent.
 */
export function sectionBounds(
  markdown: string,
  heading: string,
): { start: number; end: number } | null {
  const wanted = phpTrim(heading);
  for (const entry of headings(markdown)) {
    if (phpTrim(entry.heading) === wanted) {
      return { start: entry.line_start, end: entry.line_end };
    }
  }
  return null;
}
