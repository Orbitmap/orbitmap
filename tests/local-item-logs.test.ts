/**
 * Work logs on intents, missions and issues in files mode.
 *
 * `<DISPLAY-NUMBER>.log.md` (beside the record) is created on the first entry and is
 * append-only, and `--meta` is stored with the entry. The content guard every entry passes is
 * pinned by the golden rule cases (tests/contract/rules-replay-files.test.ts); a workspace
 * written by CLI 0.20.1 is opened in local-tree-layout.test.ts.
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';

type Dict = Record<string, unknown>;
type Envelope = { data: Dict };

let root: string;
let adapter: LocalAdapter;
/** Display numbers of the entities `beforeEach` creates — the codes are random. */
const N = { intent: '', mission: '', issue: '', task: '' };

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orbitmap-item-logs-'));
  const path = join(root, 'workspace');
  await new LocalStore(path).scaffold({ name: 'Logs', slug: 'logs', area: { name: 'Main', slug: 'main' } });
  adapter = new LocalAdapter({ workspacePath: path, area: 'main' });
  const number = (response: unknown): string => (response as Envelope).data.display_number as string;
  N.mission = number(await adapter.createMission({ name: 'Mission one', outcome: 'Ship it.' } as never));
  N.intent = number(await adapter.createIntent({ name: 'Intent one', outcome: 'Outcome.' } as never));
  N.issue = number(await adapter.registerIssue({ title: 'Issue one', description: 'Broken.' } as never));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** v3: every log sits beside its record — `intents/IN-x/IN-x.log.md`, `inbox/issues/IS-x.log.md`. */
const recordDir = (display: string): string =>
  display.startsWith('IS-')
    ? join(root, 'workspace', 'inbox', 'issues')
    : join(root, 'workspace', display.startsWith('IN-') ? 'intents' : 'missions', display);
const logPath = (display: string): string => join(recordDir(display), `${display}.log.md`);
const recordPath = (display: string): string => join(recordDir(display), `${display}.md`);

const TARGETS = [
  {
    name: 'intent',
    get display() { return N.intent; },
    log: (type: string, text: string, meta?: Dict) => adapter.logIntentWork(N.intent, type, text, meta),
    show: async () => ((await adapter.getIntent(N.intent)) as Envelope).data,
    idKey: 'intent_id',
  },
  {
    name: 'mission',
    get display() { return N.mission; },
    log: (type: string, text: string, meta?: Dict) => adapter.logMissionWork(N.mission, type, text, meta),
    show: async () => ((await adapter.getMission(N.mission)) as Envelope).data,
    idKey: 'mission_id',
  },
  {
    name: 'issue',
    get display() { return N.issue; },
    log: (type: string, text: string, meta?: Dict) => adapter.logIssueWork(N.issue, type, text, meta),
    show: async () => ((await adapter.getIssue(N.issue)) as Envelope).data,
    idKey: 'issue_id',
  },
] as const;

describe.each(TARGETS)('work log on a $name', (target) => {
  it('creates the log file on the first entry and leaves the entity file untouched', async () => {
    expect(await exists(logPath(target.display))).toBe(false);
    const entityBefore = await readFile(
      recordPath(target.display),
      'utf8',
    );

    const response = (await target.log('note', 'First entry for this target.')) as Envelope;

    expect(response.data).toMatchObject({ type: 'note', logged: true, log_id: `${target.display}-log-1` });
    expect(response.data[target.idKey]).toEqual(expect.any(String));
    expect(await exists(logPath(target.display))).toBe(true);

    const entityAfter = await readFile(
      recordPath(target.display),
      'utf8',
    );
    expect(entityAfter).toBe(entityBefore);
  });

  it('reads entries back oldest first with type, author and metadata', async () => {
    // `-->` and `<` in metadata must survive: the encoding lives inside an HTML comment.
    const meta = { ref: 'a --> b <c>', n: 2, nested: { ok: true } };
    await target.log('decision', 'Chose the batch approach over streaming.', meta);
    await target.log('blocker', 'Waiting on the vendor to answer.');

    const logs = (await target.show()).work_logs as Dict[];

    expect(logs.map((entry) => entry.type)).toEqual(['decision', 'blocker']);
    expect(logs[0]).toMatchObject({
      id: `${target.display}-log-1`,
      content: 'Chose the batch approach over streaming.',
      metadata: meta,
      author: 'agent:local-agent',
    });
    expect(logs[1]).toMatchObject({ id: `${target.display}-log-2`, content: 'Waiting on the vendor to answer.' });
    expect(logs[1]!.created_at).toEqual(expect.any(String));
  });

  it('keeps a `###` subheading inside an entry as content, with its metadata', async () => {
    const content = 'Phase build validated.\n\n### Decisions\n- picked the batch approach';
    await target.log('decision', content, { phase: 'build' });

    const logs = (await target.show()).work_logs as Dict[];

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ type: 'decision', content, metadata: { phase: 'build' } });
  });

  it('keeps every entry when appends race for the lock', async () => {
    const texts = [
      'Profiled the import path and found the slow query.',
      'Decided to drop the cache layer entirely for now.',
      'Rewrote the parser so it streams instead of buffering.',
      'Vendor confirmed the outage window for Thursday night.',
      'Added a migration that backfills the missing column.',
      'Reviewed the rollout plan with the whole team today.',
    ];
    const responses = await Promise.all(texts.map((text) => target.log('note', text)));

    const ids = responses.map((r) => (r as Envelope).data.log_id);
    expect(new Set(ids).size).toBe(texts.length);
    const logs = (await target.show()).work_logs as Dict[];
    expect(logs.map((entry) => entry.content).sort()).toEqual([...texts].sort());
  });
});

describe('work log metadata on tasks', () => {
  it('stores task metadata with the entry', async () => {
    N.task = ((await adapter.createTask({ title: 'T', description: 'D.' } as never)) as Envelope).data
      .display_number as string;
    await adapter.logWork(N.task, 'code_change', 'Implemented the parser end to end.', { files: 3 });
    const detail = (await adapter.getTask(N.task)) as Envelope;
    expect((detail.data.logs as Dict[])[0]).toMatchObject({
      content: 'Implemented the parser end to end.',
      metadata: { files: 3 },
    });
  });
});

describe('intent freshness marker', () => {
  it('moves last_log_id with the log, in show and slim', async () => {
    expect(((await adapter.getIntent(N.intent)) as Envelope).data.last_log_id).toBeNull();
    await adapter.logIntentWork(N.intent, 'note', 'Something worth recording here.');
    const full = ((await adapter.getIntent(N.intent)) as Envelope).data;
    const slim = ((await adapter.getIntent(N.intent, { slim: true })) as Envelope).data;
    expect(full.last_log_id).toBe(`${N.intent}-log-1`);
    expect(slim.last_log_id).toBe(`${N.intent}-log-1`);
  });
});
