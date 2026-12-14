/**
 * A parent task cannot go to `done` while any of its subtasks is unfinished.
 *
 * Pure function over plain records — the caller reads the subtasks from whatever storage it
 * has and hands them in.
 */

import { validationError } from './errors.js';

/**
 * Statuses that END a task's life. `cancelled` is FINISHED but never DONE: it closes the task
 * (a parent may complete over it) without counting as delivered work. Mirrors the server's
 * finished statuses.
 */
export const FINISHED_TASK_STATUSES: readonly string[] = ['done', 'cancelled'];

/** Minimal shape of a subtask the rule needs. */
export interface SubtaskLike {
  task_number: string;
  status: string;
}

/**
 * Reject moving a parent task to `done` while any of its subtasks is not finished
 * (`done` or `cancelled`).
 *
 * @param taskNumber  the parent task being transitioned
 * @param nextStatus  the requested status
 * @param subtasks    the parent's direct subtasks (already filtered by `parent_task`)
 * @param force       explicit bypass (`--force`)
 */
export function assertParentCompletable(
  taskNumber: string,
  nextStatus: string,
  subtasks: readonly SubtaskLike[],
  force = false,
): void {
  if (nextStatus !== 'done' || force) return;
  const open = subtasks.filter((subtask) => !FINISHED_TASK_STATUSES.includes(subtask.status));
  if (open.length === 0) return;
  const numbers = open.map((subtask) => subtask.task_number);
  throw validationError(
    'Parent task completion',
    `${taskNumber} cannot be marked done while ${open.length} subtask(s) are unfinished: ` +
      `${numbers.join(', ')}. Finish them first, or pass --force.`,
    { task: taskNumber, unfinished_subtasks: numbers },
  );
}
