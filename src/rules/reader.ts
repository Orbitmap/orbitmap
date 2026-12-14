/**
 * `RulesReader` — the ONLY way the rules layer reads state.
 *
 * Rules never touch a store, a file or the network; the adapter hands them a reader backed by
 * whatever it has (markdown files in files mode, an in-memory fixture in tests). That is what
 * keeps the layer storage-neutral. Reads are async so a file-backed reader needs no sync I/O.
 * Every method returns `null`/`[]` for "not found" — resolving a missing reference into an
 * error is the caller's job, not the reader's.
 */

/** What a work log entry can be attached to. */
export type LogTargetKind = 'task' | 'intent' | 'mission' | 'issue';

export interface LogTarget {
  kind: LogTargetKind;
  /** Display number (`TS-…`, `IN-…`, `MS-…`, `IS-…`). */
  ref: string;
}

/** One work log entry as the rules see it. */
export interface LogEntryRecord {
  /** `note|code_change|decision|blocker` from a caller, `status_change|outcomes_change` when authored by the layer. */
  type: string;
  content: string;
  created_at: string;
  /**
   * `{from, to}` of a `status_change` entry authored by the layer. Optional: readers that cannot
   * supply it leave it out, and the close checks then treat the task as having no in_progress anchor.
   */
  metadata?: { from?: string; to?: string };
}

/** A task as linked from an intent (only what rules need). */
export interface TaskView {
  task_number: string;
  status: string;
  parent_task?: string | null;
}

/** An issue as linked from an intent. */
export interface IssueView {
  issue_number: string;
  status: string;
  /** `on_branch|merged|released|null`. A resolved issue still `on_branch` counts as open for a close. */
  delivery_status?: string | null;
}

/** An intent with its linked work items. */
export interface IntentView {
  intent_number: string;
  status: string;
  mission?: string | null;
  outcome?: string | null;
  design?: string | null;
  plan?: string | null;
  tasks: readonly TaskView[];
  issues: readonly IssueView[];
}

/** A mission with its intents (items not expanded). */
export interface MissionView {
  mission_number: string;
  status: string;
  intents: readonly { intent_number: string; status: string }[];
}

/** The workspace's currently active mission (name is quoted in the one-active refusal). */
export interface ActiveMissionView {
  mission_number: string;
  name: string;
}

export interface RulesReader {
  /** The intent with its linked tasks and issues, or `null` when it does not exist. */
  readIntent(ref: string): Promise<IntentView | null>;

  /** The mission with its intents, or `null` when it does not exist. */
  readMission(ref: string): Promise<MissionView | null>;

  /**
   * The target's log entries written AFTER its most recent `status_change` entry (all of them
   * when it never changed status), oldest first. Status gates ask "was anything logged for
   * this stretch of work?".
   */
  readLogSinceLastStatusChange(target: LogTarget): Promise<LogEntryRecord[]>;

  /**
   * The target's complete work log, oldest first. For `kind: 'task'` this is a task's work log;
   * the content guard compares new entries against its tail.
   */
  readWorkLog(target: LogTarget): Promise<LogEntryRecord[]>;

  /**
   * The workspace's `active` mission, or `null` when none is. Optional: only the mission
   * activation gate needs it, which fails loudly when the reader cannot answer.
   */
  readActiveMission?(): Promise<ActiveMissionView | null>;

  /**
   * The store's clock. Optional: a reader that has none (files mode, fixtures) leaves it out and the
   * rules use the process clock. A database store answers with the database's own time, so a rule
   * that compares "now" against a stored timestamp (the reconstructed-log check) compares like with
   * like even when this machine's clock is skewed.
   */
  now?(): Promise<Date>;
}
