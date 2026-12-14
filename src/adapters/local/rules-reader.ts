/**
 * `RulesReader` over the files-mode store (see `src/rules/reader.ts`).
 *
 * The rules layer reads state only through this: intents/missions with their linked items, the
 * active mission, and work logs (read through `store.readWorkLog`, whatever the kind stores them in:
 * a task file section or a `.log.md` beside the record). "Not found" is `null`/`[]`, never an error.
 */

import type {
  ActiveMissionView,
  IntentView,
  LogEntryRecord,
  LogTarget,
  MissionView,
  RulesReader,
} from '../../rules/index.js';
import type { LocalContext } from './context.js';
import { readWorkLogEntries } from './entities/logs.js';

function normalise(ref: string): string {
  const trimmed = ref.trim();
  return `${trimmed.slice(0, 2).toUpperCase()}${trimmed.slice(2).toLowerCase()}`;
}

function sinceLastStatusChange(entries: LogEntryRecord[]): LogEntryRecord[] {
  const last = entries.map((entry) => entry.type).lastIndexOf('status_change');
  return entries.slice(last + 1);
}

export function createFilesRulesReader(ctx: LocalContext): RulesReader {
  const readWorkLog = async (target: LogTarget): Promise<LogEntryRecord[]> =>
    (await readWorkLogEntries(ctx, target)).map((entry) => ({
      type: entry.type,
      content: entry.content,
      created_at: entry.created_at,
      // status_change entries carry {from, to}; the task close check anchors on it.
      ...(entry.metadata && typeof entry.metadata === 'object'
        ? { metadata: entry.metadata as { from?: string; to?: string } }
        : {}),
    }));

  return {
    async readIntent(ref): Promise<IntentView | null> {
      const file = await ctx.store.tryReadEntity('intent', normalise(ref));
      if (!file) return null;
      const intent = file.frontmatter;
      const tasks = (await ctx.store.listEntities('task', { intent: intent.intent_number, light: true })).filter(
        (entry) => entry.frontmatter.intent === intent.intent_number,
      );
      const issues = (await ctx.store.listEntities('issue', { intent: intent.intent_number })).filter(
        (entry) => entry.frontmatter.intent === intent.intent_number,
      );
      return {
        intent_number: intent.intent_number,
        status: intent.status,
        mission: intent.mission ?? null,
        outcome: file.content.outcome,
        design: intent.design ?? null,
        plan: intent.plan ?? null,
        tasks: tasks.map((entry) => ({
          task_number: entry.frontmatter.task_number,
          status: entry.frontmatter.status,
          parent_task: entry.frontmatter.parent_task ?? null,
        })),
        issues: issues.map((entry) => ({
          issue_number: entry.frontmatter.issue_number,
          status: entry.frontmatter.status,
          delivery_status: entry.frontmatter.delivery_status ?? null,
        })),
      };
    },

    async readMission(ref): Promise<MissionView | null> {
      const file = await ctx.store.tryReadEntity('mission', normalise(ref));
      if (!file) return null;
      const mission = file.frontmatter;
      const intents = (await ctx.store.listEntities('intent')).filter(
        (entry) => entry.frontmatter.mission === mission.mission_number,
      );
      return {
        mission_number: mission.mission_number,
        status: mission.status,
        intents: intents.map((entry) => ({
          intent_number: entry.frontmatter.intent_number,
          status: entry.frontmatter.status,
        })),
      };
    },

    // A store with its own clock (Postgres) is the time source; the files store has none.
    async now(): Promise<Date> {
      return ctx.store.now ? ctx.store.now() : new Date();
    },

    async readActiveMission(): Promise<ActiveMissionView | null> {
      const active = (await ctx.store.listEntities('mission')).find(
        (entry) => entry.frontmatter.status === 'active',
      );
      return active
        ? { mission_number: active.frontmatter.mission_number, name: active.frontmatter.name }
        : null;
    },

    readWorkLog,

    async readLogSinceLastStatusChange(target): Promise<LogEntryRecord[]> {
      return sinceLastStatusChange(await readWorkLog(target));
    },
  };
}
