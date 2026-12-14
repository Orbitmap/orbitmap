/**
 * Leaf module (no local imports): the Markdown section headings and heading patterns shared by
 * `shapes.ts`, `store.ts` and `store-content.ts`. Those three import each other in a cycle, so
 * anything used at module-load time must live here, where it is always initialised first.
 */

export const WORK_LOG_HEADING = '## Work Log';
export const WORK_LOG_NOTE =
  '<!-- Append-only. Written by `orbitmap log` only. One entry per call. -->';
export const WORK_LOG_HEADING_RE = /^##[ \t]+work log[ \t]*$/i;
export const DESCRIPTION_HEADING_RE = /^##[ \t]+description[ \t]*$/i;

/**
 * A work-log entry heading, `### <iso timestamp> · <type> · <author>`. It must start with a
 * date so a `### Decisions` subheading inside an entry's content stays content instead of
 * splitting the entry. Shared by the log parser and the log merge.
 */
export const ENTRY_HEADING_RE = /^###[ \t]+(\d{4}-\d{2}-\d{2}.*)$/;
