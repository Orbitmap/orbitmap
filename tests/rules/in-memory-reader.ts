import type {
  IntentView,
  LogEntryRecord,
  LogTarget,
  MissionView,
  RulesReader,
} from '../../src/rules/index.js';

/** In-memory `RulesReader` for rules tests — the layer's only dependency on state. */
export function inMemoryReader(
  seed: {
    intents?: IntentView[];
    missions?: MissionView[];
    /** The workspace's active mission, if any. */
    activeMission?: { mission_number: string; name: string } | null;
    logs?: Record<string, LogEntryRecord[]>;
  } = {},
): RulesReader {
  const key = (target: LogTarget): string => `${target.kind}:${target.ref}`;
  const log = (target: LogTarget): LogEntryRecord[] => seed.logs?.[key(target)] ?? [];
  return {
    readIntent: async (ref) => seed.intents?.find((i) => i.intent_number === ref) ?? null,
    readMission: async (ref) => seed.missions?.find((m) => m.mission_number === ref) ?? null,
    readActiveMission: async () => seed.activeMission ?? null,
    readWorkLog: async (target) => log(target),
    readLogSinceLastStatusChange: async (target) => {
      const entries = log(target);
      const last = entries.map((e) => e.type).lastIndexOf('status_change');
      return entries.slice(last + 1);
    },
  };
}

export const entry = (content: string, type = 'note'): LogEntryRecord => ({
  type,
  content,
  created_at: '2026-01-01T00:00:00Z',
});
