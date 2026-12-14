/**
 * Store-agnostic end-to-end replay of one rule-case operation, through the WorkspaceAdapter
 * method the CLI command calls.
 *
 * A {@link ReplayTarget} supplies a fresh workspace (adapter + store + identity); the files
 * target lives in `rules-replay-files-target.ts`, a Postgres store adds its own and replays
 * the SAME golden cases. This module therefore touches the store ONLY through the
 * `WorkspaceStore` interface — no LocalStore API, no file I/O, no entity-module internals
 * (`rules-replay-store-guard.test.ts` enforces that on its imports).
 *
 * Seeding goes through the adapter wherever it has a write path (areas, missions, intents,
 * tasks, issues, ideas, links). What the adapter's gates would refuse to create directly —
 * an arbitrary status, a delivery marker, an outcome text, logs with chosen timestamps — is
 * written through the store (`tryReadEntity` / `writeEntity` / `appendWorkLog`) inside a write
 * transaction. The workspace allocates its own display numbers, so the seed's numbers are
 * mapped onto the real ones; observations are mapped back to case refs.
 */
import type { WorkspaceAdapter } from '../../src/adapters/types.js';
import type { WorkspaceIdentity } from '../../src/adapters/local/identity.js';
import type { WorkspaceStore } from '../../src/adapters/local/workspace-store.js';
import type { EntityKind, FoundEntity } from '../../src/adapters/local/types.js';
import { OrbitMapAPIError } from '../../src/errors.js';
import {
  CASE_ACTOR,
  normaliseNumbers,
  type Observed,
  type ObservedLog,
  type RuleOperation,
  type RuleSeed,
  type SeedLog,
} from './rules-cases.js';

export type LogKind = 'task' | 'intent' | 'mission' | 'issue';

/** A fresh, empty workspace of one storage kind, ready to be seeded. */
export interface ReplayWorkspace {
  adapter: WorkspaceAdapter;
  store: WorkspaceStore;
  /** Who the adapter acts as: the actor's name and log stamp replace the case's GoldenAgent. */
  identity: WorkspaceIdentity;
  /**
   * Optional test-only path for seeding log entries with the CHOSEN timestamp and author, for a
   * store that stamps both itself (Postgres: DB triggers). Absent = `store.appendWorkLog`.
   */
  appendSeedLogs?(target: { kind: LogKind; ref: string }, entries: SeedEntry[]): Promise<void>;
  /** Optional: the store's own clock, when the close-check windows compare against it. */
  now?(): Promise<Date>;
  /** Release the workspace (delete temp files / drop the schema). */
  close(): Promise<void>;
}

/** A log entry as seeded: the case's timestamp, the actor's stamp as author. */
export interface SeedEntry {
  created_at: string;
  type: string;
  author: string;
  content: string;
  metadata?: Record<string, unknown>;
}

/** One storage kind the golden cases are replayed on. */
export interface ReplayTarget {
  name: string;
  /** A new workspace with one area, nothing else; every call yields an independent one. */
  open(): Promise<ReplayWorkspace>;
}

/** The actor the app stamped into authored lines (GoldenAgent) becomes the target's actor. */
export const swapActor = <T>(value: T, actorName: string): T => {
  if (typeof value === 'string') return value.replaceAll(CASE_ACTOR, actorName) as T;
  if (Array.isArray(value)) return value.map((v) => swapActor(v, actorName)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swapActor(v, actorName)])) as T;
  }
  return value;
};

type Data = Record<string, unknown>;
const data = (envelope: unknown): Data => (envelope as { data: Data }).data;

export interface Seeded {
  /** Seed display number → the number the workspace allocated. */
  actual: Record<string, string>;
  /** Real number → case ref. */
  refOf: Record<string, string>;
}

async function writeLogs(ws: ReplayWorkspace, kind: LogKind, number: string, logs: SeedLog[]): Promise<void> {
  const stamp = ws.identity.actor.stamp;
  if (logs.length === 0) return;
  const entries = logs.map((l) => ({
    created_at: l.created_at,
    type: l.type,
    author: stamp,
    content: l.content,
    ...(l.metadata ? { metadata: l.metadata } : {}),
  }));
  if (ws.appendSeedLogs) await ws.appendSeedLogs({ kind, ref: number }, entries);
  else await ws.store.appendWorkLog({ kind, ref: number }, entries);
}

/**
 * Seed `seed` into the fresh workspace. `now` rebases the log timestamps: the seed's are
 * relative to CASE_NOW, the close check reads the real clock.
 */
export async function seedWorkspace(ws: ReplayWorkspace, seed: RuleSeed, now: Date, caseNow: Date): Promise<Seeded> {
  const a = ws.adapter;
  const actual: Record<string, string> = {};
  const rebase = (logs: SeedLog[]): SeedLog[] =>
    logs.map((l) => ({ ...l, created_at: new Date(now.getTime() - (caseNow.getTime() - Date.parse(l.created_at))).toISOString() }));

  for (const area of seed.areas) {
    await a.createArea({ name: `Area ${area.ref}`, slug: area.slug });
  }
  for (const m of seed.missions) actual[m.number] = data(await a.createMission({ name: m.name })).display_number as string;
  for (const i of seed.intents) actual[i.number] = data(await a.createIntent({ name: `Intent ${i.ref}` })).display_number as string;
  for (const t of seed.tasks) actual[t.number] = data(await a.createTask({ title: `Task ${t.ref}` })).display_number as string;
  for (const x of seed.issues) {
    actual[x.number] = data(await a.registerIssue({ title: `Issue ${x.ref}`, description: 'Seeded for a rule case.' })).display_number as string;
  }
  for (const x of seed.ideas) actual[x.number] = data(await a.createIdea({ title: `Idea ${x.ref}`, content: 'Seeded for a rule case.' })).display_number as string;

  for (const i of seed.intents) {
    if (i.mission) await a.linkMissionItem(actual[i.mission]!, { item_type: 'intent', item_id: actual[i.number]! });
  }
  for (const t of seed.tasks) {
    if (t.intent) await a.linkIntentItem(actual[t.intent]!, { item_type: 'task', item_id: actual[t.number]! });
  }
  for (const x of seed.issues) {
    if (x.intent) await a.linkIntentItem(actual[x.intent]!, { item_type: 'issue', item_id: actual[x.number]! });
  }

  // Fields the adapter's gates own: written through the store, in one write transaction.
  await ws.store.transaction('write', async () => {
    for (const m of seed.missions) {
      const f = await must(ws.store, 'mission', actual[m.number]!);
      f.frontmatter.status = m.status as typeof f.frontmatter.status;
      await ws.store.writeEntity(f);
    }
    for (const i of seed.intents) {
      const f = await must(ws.store, 'intent', actual[i.number]!);
      f.frontmatter.status = i.status as typeof f.frontmatter.status;
      f.frontmatter.design = i.design;
      f.frontmatter.plan = i.plan;
      f.content.outcome = i.outcome || null;
      await ws.store.writeEntity(f);
    }
    for (const t of seed.tasks) {
      const f = await must(ws.store, 'task', actual[t.number]!);
      f.frontmatter.status = t.status as typeof f.frontmatter.status;
      f.frontmatter.delivery_status = t.delivery_status as typeof f.frontmatter.delivery_status;
      await ws.store.writeEntity(f);
    }
    for (const x of seed.issues) {
      const f = await must(ws.store, 'issue', actual[x.number]!);
      f.frontmatter.status = x.status as typeof f.frontmatter.status;
      f.frontmatter.delivery_status = x.delivery_status as typeof f.frontmatter.delivery_status;
      await ws.store.writeEntity(f);
    }
    for (const x of seed.ideas) {
      const f = await must(ws.store, 'idea', actual[x.number]!);
      f.frontmatter.status = x.status as typeof f.frontmatter.status;
      await ws.store.writeEntity(f);
    }
  });

  // Logs last, so nothing the seeding itself wrote can precede or mix with them.
  await ws.store.transaction('write', async () => {
    for (const m of seed.missions) await writeLogs(ws, 'mission', actual[m.number]!, rebase(m.logs));
    for (const i of seed.intents) await writeLogs(ws, 'intent', actual[i.number]!, rebase(i.logs));
    for (const t of seed.tasks) await writeLogs(ws, 'task', actual[t.number]!, rebase(t.logs));
    for (const x of seed.issues) await writeLogs(ws, 'issue', actual[x.number]!, rebase(x.logs));
  });

  // Invariant: every tracked item carries exactly the seed's logs, whatever the target.
  const expected: Array<[LogKind, string, string, number]> = [
    ...seed.missions.map((x): [LogKind, string, string, number] => ['mission', x.number, x.ref, x.logs.length]),
    ...seed.intents.map((x): [LogKind, string, string, number] => ['intent', x.number, x.ref, x.logs.length]),
    ...seed.tasks.map((x): [LogKind, string, string, number] => ['task', x.number, x.ref, x.logs.length]),
    ...seed.issues.map((x): [LogKind, string, string, number] => ['issue', x.number, x.ref, x.logs.length]),
  ];
  await ws.store.transaction('read', async () => {
    for (const [kind, seedNumber, ref, count] of expected) {
      const got = (await ws.store.readWorkLog({ kind, ref: actual[seedNumber]! })).length;
      if (got !== count) throw new Error(`Replay seed: ${kind} ${ref} has ${got} work log entries after seeding, expected ${count}`);
    }
  });

  const refOf = Object.fromEntries(Object.entries(actual).map(([seedNumber, real]) => {
    const ref = Object.entries(seed.numberOf).find(([, n]) => n === seedNumber)![0];
    return [real, ref];
  }));
  return { actual, refOf };
}

/** Read a seeded record through the store; it must exist. */
async function must<K extends EntityKind>(store: WorkspaceStore, kind: K, number: string): Promise<FoundEntity<K>> {
  const found = await store.tryReadEntity(kind, number);
  if (!found) throw new Error(`Replay seed: ${kind} ${number} is missing from the workspace`);
  return found;
}

interface Tracked { ref: string; kind: LogKind; number: string }

function tracked(seed: RuleSeed, seeded: Seeded): Tracked[] {
  const of = (kind: LogKind, items: Array<{ ref: string; number: string }>): Tracked[] =>
    items.map((i) => ({ ref: i.ref, kind, number: seeded.actual[i.number]! }));
  return [...of('mission', seed.missions), ...of('intent', seed.intents), ...of('task', seed.tasks), ...of('issue', seed.issues)];
}

async function logCounts(ws: ReplayWorkspace, items: Tracked[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  await ws.store.transaction('read', async () => {
    for (const t of items) counts[t.ref] = (await ws.store.readWorkLog({ kind: t.kind, ref: t.number })).length;
  });
  return counts;
}

/** Remap a case body's seed numbers onto the workspace's real ones (bodies carry none today). */
const callerLogs = (body: Data): Array<{ type: string; content: string }> =>
  (body['logs'] as Array<{ type: string; content: string }> | undefined) ?? [];

async function perform(ws: ReplayWorkspace, op: RuleOperation, number: string): Promise<unknown> {
  const a = ws.adapter;
  switch (op.op) {
    case 'intent.update':
      return a.updateIntent(number, op.body as Parameters<typeof a.updateIntent>[1]);
    case 'mission.status':
      return a.setMissionStatus(number, { status: op.body['status'] as string, ...(op.body['logs'] ? { logs: callerLogs(op.body) as never } : {}) });
    case 'issue.status':
      return a.updateIssueStatus(number, op.body as Parameters<typeof a.updateIssueStatus>[1]);
    case 'idea.status':
      return a.updateIdeaStatus(number, { status: op.body['status'] as string });
    case 'task.status':
      return a.updateTaskStatus(
        number,
        op.body['status'] as string | undefined,
        'delivery_status' in op.body ? (op.body['delivery_status'] as string | null) : undefined,
      );
    case 'task.split':
      return a.createSubtasks(number, op.body['subtasks'] as Array<{ title: string }>);
    case 'log.add': {
      const type = op.body['type'] as string;
      const content = op.body['content'] as string;
      if (op.kind === 'task') return a.logWork(number, type, content);
      if (op.kind === 'intent') return a.logIntentWork(number, type, content);
      if (op.kind === 'mission') return a.logMissionWork(number, type, content);
      return a.logIssueWork(number, type, content);
    }
    case 'context':
      return a.getContext();
  }
}

/** Run the operation and report what the workspace did, in the fixture's vocabulary. */
export async function replayOnStore(
  ws: ReplayWorkspace,
  seed: RuleSeed,
  seeded: Seeded,
  op: RuleOperation,
): Promise<Observed> {
  const items = tracked(seed, seeded);
  const before = await logCounts(ws, items);
  const number = op.op === 'context' ? '' : seeded.actual[op.item.number]!;

  let status = op.op === 'task.split' || op.op === 'log.add' ? 201 : 200;
  let error: Observed['error'] = null;
  let instructions: Observed['instructions'] = null;

  try {
    const envelope = (await perform(ws, op, number)) as { instructions?: { rule: string; text: string } };
    instructions = envelope.instructions ?? null;
  } catch (err) {
    if (!(err instanceof OrbitMapAPIError)) throw err;
    status = err.status;
    error = { code: err.code, message: err.message, status: err.status, ...(err.details ?? {}) };
    instructions = err.instructions ?? null;
  }

  const { authored, after } = await ws.store.transaction('read', async () => {
    const authored: Observed['authored_logs'] = {};
    for (const t of items) {
      const entries = (await ws.store.readWorkLog({ kind: t.kind, ref: t.number })).slice(before[t.ref]);
      if (entries.length === 0) continue;
      authored[t.ref] = entries.map((e): ObservedLog => ({ type: e.type, content: e.content, metadata: (e.metadata as Record<string, unknown> | undefined) ?? {} }));
    }

    const after: Observed['after'] = {};
    const refOfIntent = (n: unknown): string | null => (typeof n === 'string' ? (seeded.refOf[n] ?? 'other') : null);
    for (const x of seed.missions) after[x.ref] = { status: (await must(ws.store, 'mission', seeded.actual[x.number]!)).frontmatter.status };
    for (const x of seed.intents) after[x.ref] = { status: (await must(ws.store, 'intent', seeded.actual[x.number]!)).frontmatter.status };
    for (const x of seed.tasks) {
      const f = (await must(ws.store, 'task', seeded.actual[x.number]!)).frontmatter;
      after[x.ref] = { status: f.status, delivery_status: f.delivery_status ?? null, intent: refOfIntent(f.intent) };
    }
    for (const x of seed.issues) {
      const f = (await must(ws.store, 'issue', seeded.actual[x.number]!)).frontmatter;
      after[x.ref] = { status: f.status, delivery_status: f.delivery_status ?? null, intent: refOfIntent(f.intent) };
    }
    for (const x of seed.ideas) after[x.ref] = { status: (await must(ws.store, 'idea', seeded.actual[x.number]!)).frontmatter.status };
    return { authored, after };
  });

  return normaliseNumbers({ status, error, instructions, authored_logs: authored, after });
}
