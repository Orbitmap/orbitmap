/**
 * Loader for the golden RULE CASES (`fixtures/rules/`, schema in the app's
 * `GoldenRuleCasesContractTest` class docblock) — shared by every replay.
 *
 * A case is storage-neutral: a `state` (what exists before), one `request`, and the app's
 * verdict in `expect`. This module turns the two inputs into things a replay can act on,
 * without knowing WHERE the replay runs:
 *
 *  - {@link seedFromState}      state   → {@link RuleSeed} (items with stable display numbers and
 *                                          timestamped logs); an in-memory reader is built from
 *                                          it, a files workspace is seeded from it.
 *  - {@link operationFromRequest} request → {@link RuleOperation} (which operation, on which
 *                                          item, with which body) — the HTTP path is gone.
 *  - {@link observedToExpect}   normalises what a replay observed into the fixture's `expect`
 *                                vocabulary, so `expect(observed).toEqual(case.expect)` is the
 *                                whole comparison.
 *
 * The files replay (rules-replay-files.test.ts) and the Postgres one (pg/rules-replay-pg.test.ts)
 * both use these three, so they cannot drift apart on what a case means.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { RULES_DIR, loadRulesManifest } from './fixtures.js';

// ---------------------------------------------------------------------------
// Fixture shape
// ---------------------------------------------------------------------------

export interface CaseLog {
  type: string;
  content: string;
  /** Age at request time: smaller = newer. The ONLY thing that orders state logs. */
  seconds_ago: number;
  metadata?: Record<string, unknown>;
}

export interface CaseState {
  areas?: { ref: string; slug: string }[];
  missions?: { ref: string; status: string; logs?: CaseLog[] }[];
  intents?: {
    ref: string;
    status: string;
    outcome?: string;
    design?: string;
    plan?: string;
    mission?: string;
    logs?: CaseLog[];
  }[];
  tasks?: {
    ref: string;
    status: string;
    delivery_status?: string;
    intent?: string;
    logs?: CaseLog[];
  }[];
  issues?: {
    ref: string;
    status: string;
    delivery_status?: string;
    intent?: string;
    logs?: CaseLog[];
  }[];
  ideas?: { ref: string; status: string }[];
  demo?: { area: string; started?: boolean };
}

export interface CaseRequest {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  /** Area ref of the request's area context; default = the agent's main area. */
  area?: string;
}

export interface CaseExpect {
  status?: number;
  error?: Record<string, unknown> | null;
  instructions?: { rule: string; text: string } | null;
  authored_logs?: Record<string, ObservedLog[]>;
  after?: Record<string, Record<string, unknown>>;
  /** Matrix fixtures only: from-status → to-status → "accepted" | error code. */
  matrix?: Record<string, Record<string, string>>;
}

export interface RuleCase {
  name: string;
  rule: string;
  verdict: 'refused' | 'accepted' | 'matrix';
  summary: string;
  state: CaseState;
  request: CaseRequest;
  expect: CaseExpect;
}

export interface ObservedLog {
  type: string;
  content: string;
  metadata: Record<string, unknown>;
}

/** What a replay reports, in the vocabulary of `expect` (already normalised). */
export interface Observed {
  status: number;
  error: Record<string, unknown> | null;
  instructions: { rule: string; text: string } | null;
  authored_logs: Record<string, ObservedLog[]>;
  after: Record<string, Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export function ruleCaseNames(): string[] {
  return loadRulesManifest().fixtures.map((e) => e.name);
}

export function loadRuleCase(name: string): RuleCase {
  const entry = loadRulesManifest().fixtures.find((e) => e.name === name);
  if (!entry) throw new Error(`No rule case named ${name} in the rules manifest`);
  return JSON.parse(readFileSync(join(RULES_DIR, entry.file), 'utf8')) as RuleCase;
}

/** Matrix cases (`verdict: "matrix"`) are replayed once per from/to cell; everything else once. */
export const isMatrix = (c: RuleCase): boolean => c.verdict === 'matrix';

// ---------------------------------------------------------------------------
// state → seed
// ---------------------------------------------------------------------------

/** The instant "now" stands for; log timestamps are `NOW - seconds_ago`. */
export const CASE_NOW = new Date('2026-09-09T12:00:00.000Z');

/** The actor the app stamped into the authored lines ("... by GoldenAgent."). */
export const CASE_ACTOR = 'GoldenAgent';

export type ItemKind = 'mission' | 'intent' | 'task' | 'issue' | 'idea';

export interface SeedLog {
  type: string;
  content: string;
  created_at: string;
  metadata?: Record<string, unknown>;
}

interface SeedBase {
  ref: string;
  /** Display number, e.g. `TS-t00001`; unique per case, 6 chars after the prefix like the app's. */
  number: string;
  status: string;
  /** Oldest first. */
  logs: SeedLog[];
}

export interface SeedMission extends SeedBase {
  /** The app seeds `Mission <ref>`; the one-active refusal quotes it. */
  name: string;
}
export interface SeedIntent extends SeedBase {
  outcome: string | null;
  design: string | null;
  plan: string | null;
  /** Display number of the mission, or null. */
  mission: string | null;
}
export interface SeedTask extends SeedBase {
  delivery_status: string | null;
  /** Display number of the intent, or null. */
  intent: string | null;
}
export interface SeedIssue extends SeedBase {
  delivery_status: string | null;
  intent: string | null;
}
export type SeedIdea = Omit<SeedBase, 'logs'>;

export interface SeedDemo {
  area_ref: string;
  area_slug: string;
  started: boolean;
  mission: string;
  /** Display numbers in demo order (index 0 = the FIRST demo intent). */
  intents: string[];
  documents: [string, string];
}

export interface RuleSeed {
  areas: { ref: string; slug: string }[];
  missions: SeedMission[];
  intents: SeedIntent[];
  tasks: SeedTask[];
  issues: SeedIssue[];
  ideas: SeedIdea[];
  demo: SeedDemo | null;
  /** Case ref → display number, for every seeded item (areas excluded). */
  numberOf: Record<string, string>;
}

const PREFIX: Record<ItemKind, string> = { mission: 'MS', intent: 'IN', task: 'TS', issue: 'IS', idea: 'ID' };

/** Deterministic display number: `<PREFIX>-<kind letter><5 digits>`, unique across a case. */
export function displayNumber(kind: ItemKind, index: number): string {
  return `${PREFIX[kind]}-${kind[0]}${String(index + 1).padStart(5, '0')}`;
}

function seedLogs(logs: CaseLog[] | undefined): SeedLog[] {
  return [...(logs ?? [])]
    .sort((a, b) => b.seconds_ago - a.seconds_ago)
    .map((l) => ({
      type: l.type,
      content: l.content,
      created_at: new Date(CASE_NOW.getTime() - l.seconds_ago * 1000).toISOString(),
      ...(l.metadata ? { metadata: l.metadata } : {}),
    }));
}

/** Turn a fixture `state` into storage-neutral seed data. Pure; no I/O. */
export function seedFromState(state: CaseState | []): RuleSeed {
  // PHP encodes an empty state as `[]`.
  const s: CaseState = Array.isArray(state) ? {} : state;
  const numberOf: Record<string, string> = {};
  const num = (kind: ItemKind, ref: string, index: number): string => (numberOf[ref] = displayNumber(kind, index));

  // Numbers first, so `mission` / `intent` links resolve regardless of declaration order.
  (s.missions ?? []).forEach((m, i) => num('mission', m.ref, i));
  (s.intents ?? []).forEach((x, i) => num('intent', x.ref, i));
  (s.tasks ?? []).forEach((x, i) => num('task', x.ref, i));
  (s.issues ?? []).forEach((x, i) => num('issue', x.ref, i));
  (s.ideas ?? []).forEach((x, i) => num('idea', x.ref, i));
  const link = (ref: string | undefined): string | null => (ref === undefined ? null : numberOf[ref]!);

  const seed: RuleSeed = {
    areas: s.areas ?? [],
    missions: (s.missions ?? []).map((m) => ({
      ref: m.ref,
      number: numberOf[m.ref]!,
      status: m.status,
      name: `Mission ${m.ref}`,
      logs: seedLogs(m.logs),
    })),
    intents: (s.intents ?? []).map((x) => ({
      ref: x.ref,
      number: numberOf[x.ref]!,
      status: x.status,
      outcome: x.outcome ?? null,
      design: x.design ?? null,
      plan: x.plan ?? null,
      mission: link(x.mission),
      logs: seedLogs(x.logs),
    })),
    tasks: (s.tasks ?? []).map((x) => ({
      ref: x.ref,
      number: numberOf[x.ref]!,
      status: x.status,
      delivery_status: x.delivery_status ?? null,
      intent: link(x.intent),
      logs: seedLogs(x.logs),
    })),
    issues: (s.issues ?? []).map((x) => ({
      ref: x.ref,
      number: numberOf[x.ref]!,
      status: x.status,
      delivery_status: x.delivery_status ?? null,
      intent: link(x.intent),
      logs: seedLogs(x.logs),
    })),
    ideas: (s.ideas ?? []).map((x) => ({ ref: x.ref, number: numberOf[x.ref]!, status: x.status })),
    demo: null,
    numberOf,
  };

  if (s.demo) {
    const area = seed.areas.find((a) => a.ref === s.demo!.area);
    if (!area) throw new Error(`demo area ref '${s.demo.area}' is not among state.areas`);
    // Numbers continue after the case's own items so they never collide with them.
    seed.demo = {
      area_ref: area.ref,
      area_slug: area.slug,
      started: s.demo.started ?? false,
      mission: displayNumber('mission', seed.missions.length),
      intents: [1, 2, 3].map((n) => displayNumber('intent', seed.intents.length + n - 1)),
      documents: ['demo-booking-app-architecture-and-constraints', 'demo-booking-app-domain-and-api'],
    };
  }

  return seed;
}

// ---------------------------------------------------------------------------
// request → operation
// ---------------------------------------------------------------------------

/** A reference to a seeded item: the case-local alias and its display number. */
export interface ItemRef {
  ref: string;
  number: string;
}

export type RuleOperation =
  | { op: 'intent.update'; item: ItemRef; body: Record<string, unknown> }
  | { op: 'mission.status'; item: ItemRef; body: Record<string, unknown> }
  | { op: 'issue.status'; item: ItemRef; body: Record<string, unknown> }
  | { op: 'idea.status'; item: ItemRef; body: Record<string, unknown> }
  | { op: 'task.status'; item: ItemRef; body: Record<string, unknown> }
  | { op: 'task.split'; item: ItemRef; body: Record<string, unknown> }
  | { op: 'log.add'; kind: 'task' | 'intent' | 'mission' | 'issue'; item: ItemRef; body: Record<string, unknown> }
  | { op: 'context'; area: string | null };

const ROUTES: Array<[RegExp, string, (m: RegExpMatchArray) => Omit<RuleOperation, 'item' | 'body'> | null]> = [
  [/^\/api\/agent\/intents\/\{(\w+)\}$/, 'PATCH', () => ({ op: 'intent.update' })],
  [/^\/api\/agent\/missions\/\{(\w+)\}\/status$/, 'PATCH', () => ({ op: 'mission.status' })],
  [/^\/api\/agent\/issues\/\{(\w+)\}\/status$/, 'PATCH', () => ({ op: 'issue.status' })],
  [/^\/api\/agent\/ideas\/\{(\w+)\}\/status$/, 'PATCH', () => ({ op: 'idea.status' })],
  [/^\/api\/agent\/tasks\/\{(\w+)\}\/status$/, 'PATCH', () => ({ op: 'task.status' })],
  [/^\/api\/agent\/tasks\/\{(\w+)\}\/split$/, 'POST', () => ({ op: 'task.split' })],
  [/^\/api\/agent\/(task|intent|mission|issue)s\/\{(\w+)\}\/logs$/, 'POST', (m) => ({ op: 'log.add', kind: m[1] as 'task' })],
];

/** Turn a fixture `request` into an operation description against `seed`'s items. */
export function operationFromRequest(request: CaseRequest, seed: RuleSeed): RuleOperation {
  if (request.method === 'GET' && request.path === '/api/agent/context') {
    return { op: 'context', area: request.area ?? null };
  }
  for (const [pattern, method, build] of ROUTES) {
    const match = request.path.match(pattern);
    if (!match || request.method !== method) continue;
    const refName = match[match.length - 1]!;
    const number = seed.numberOf[refName];
    if (number === undefined) throw new Error(`request path names unseeded ref '${refName}'`);
    return { ...build(match), item: { ref: refName, number }, body: request.body ?? {} } as RuleOperation;
  }
  throw new Error(`No operation for ${request.method} ${request.path}`);
}

/** A matrix case's state/request carry `<from>` / `<to>`; fill them for one cell. */
export function matrixCell(c: RuleCase, from: string, to: string): { state: CaseState; request: CaseRequest } {
  const fill = <T>(value: T): T =>
    JSON.parse(JSON.stringify(value).replaceAll('<from>', from).replaceAll('<to>', to)) as T;
  return { state: fill(c.state), request: fill(c.request) };
}

// ---------------------------------------------------------------------------
// Normalising what a replay observed
// ---------------------------------------------------------------------------

/** Display numbers → `PREFIX-<code>`, the app's placeholder (also inside free text). */
export function normaliseNumbers<T>(value: T): T {
  if (typeof value === 'string') {
    return value.replace(/\b(IN|TS|IS|MS|ID|VB)-[a-z0-9]{6}\b/g, '$1-<code>') as T;
  }
  if (Array.isArray(value)) return value.map(normaliseNumbers) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normaliseNumbers(v)])) as T;
  }
  return value;
}

/**
 * The fixture's `expect`, made comparable: PHP encodes an empty map as `[]`, so an empty
 * `authored_logs` / `after` and an empty log `metadata` become `{}`. Nothing else is touched.
 */
export function canonicalExpect(expectation: CaseExpect): CaseExpect {
  const emptyMap = <T>(v: T | []): T => (Array.isArray(v) && v.length === 0 ? ({} as T) : (v as T));
  const out: CaseExpect = { ...expectation };
  if ('authored_logs' in out) {
    out.authored_logs = Object.fromEntries(
      Object.entries(emptyMap(out.authored_logs) ?? {}).map(([ref, logs]) => [
        ref,
        logs.map((l) => ({ ...l, metadata: emptyMap(l.metadata) })),
      ]),
    );
  }
  if ('after' in out) out.after = emptyMap(out.after);
  return out;
}

/** What a replay's raw findings look like once numbers are placeholders — see {@link Observed}. */
export function observedToExpect(observed: Observed): Observed {
  return normaliseNumbers(observed);
}
