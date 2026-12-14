/**
 * Status changes on a files workspace, through the commands, where the golden rule cases
 * (tests/contract/rules-replay-files.test.ts) stop: they pin each gate's refusal, guidance and
 * authored entries, but not that relocate really detaches the items on disk, nor the `--log`
 * entries of a mission update that changes no status.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { intentUpdateCommand } from '../src/commands/intent.js';
import { missionUpdateCommand } from '../src/commands/mission.js';
import {
  applyLocalEnv,
  clearLocalEnv,
  createLocalWorkspace,
  destroyLocalWorkspace,
  type LocalWorkspace,
} from './contract/local-harness.js';

type Dict = Record<string, any>;

const OUTCOME = (mark = ''): string =>
  [
    '# Outcomes list',
    `1. A user can export a report [user]${mark}`,
    '',
    '## Source',
    'Outcomes accepted by Ada on 2026-11-01',
  ].join('\n');

let ws: LocalWorkspace;

beforeEach(async () => {
  ws = await createLocalWorkspace();
  applyLocalEnv(ws);
});

afterEach(async () => {
  clearLocalEnv();
  process.exitCode = undefined;
  await destroyLocalWorkspace(ws);
});

/** Run a command with `--json`; `ok` is the parsed stdout, `refusal` the parsed stderr JSON. */
async function run(command: () => Promise<void>): Promise<{ ok?: Dict; refusal?: Dict }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  const error = vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
  try {
    await command();
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
  const failed = process.exitCode === 1;
  process.exitCode = undefined;
  const json = (lines: string[]): Dict | undefined => {
    const text = lines.find((line) => line.trimStart().startsWith('{'));
    return text ? (JSON.parse(text) as Dict) : undefined;
  };
  return failed ? { refusal: json(err) } : { ok: json(out) };
}

async function itemLog(display: string): Promise<Array<{ type: string; content: string; metadata?: Dict }>> {
  const kind = display.startsWith('IN-') ? 'intent' : display.startsWith('MS-') ? 'mission' : 'issue';
  return ws.store.readWorkLog({ kind, ref: display });
}

async function newIntent(extra: Dict = {}): Promise<string> {
  const created = (await ws.adapter.createIntent({ name: 'Exports', outcome: OUTCOME(), ...extra })) as Dict;
  return created.data.display_number as string;
}

const update = (number: string, options: Dict) =>
  run(() => intentUpdateCommand(number, { json: true, ...options } as never));

describe('intent update --status: closing with open items', () => {
  async function intentWithOpenWork(): Promise<{ number: string; task: string; issue: string }> {
    const number = await newIntent({ outcome: OUTCOME(' ✅') });
    await update(number, { status: 'design', log: ['note:Ready to build.'] });
    const task = ((await ws.adapter.createTask({ title: 'Build it' })) as Dict).data.display_number;
    const issue = ((await ws.adapter.registerIssue({ title: 'Flaky', description: 'x' })) as Dict).data
      .display_number;
    await ws.adapter.linkIntentItem(number, { item_type: 'task', item_id: task });
    await ws.adapter.linkIntentItem(number, { item_type: 'issue', item_id: issue });
    return { number, task, issue };
  }

  it('relocate moves the open items to the backlog, then closes', async () => {
    const { number, task, issue } = await intentWithOpenWork();
    const { ok } = await update(number, {
      status: 'done',
      log: ['note:Closing the intent with the open work still attached.'],
      closeWithOpenItems: 'relocate',
    });
    expect(ok?.data.status).toBe('done');
    const after = (await ws.adapter.getTask(task)) as Dict;
    expect(after.data.task.intent_id ?? null).toBeNull();
    expect(((await ws.adapter.getIssue(issue)) as Dict).data.intent_id ?? null).toBeNull();
  });
});

describe('a closed intent takes no new work', () => {
  it('refuses a new task and a new issue with INTENT_CLOSED and writes neither', async () => {
    const number = await newIntent();
    const existing = (await ws.adapter.createTask({ title: 'Earlier task' })) as Dict;
    await ws.adapter.updateIntent(number, {
      status: 'cancelled',
      logs: [{ type: 'decision', content: 'Dropped: nobody needs the export any more.' }],
    });

    await expect(ws.adapter.createTask({ title: 'Late task', intent_id: number })).rejects.toMatchObject({
      code: 'INTENT_CLOSED',
      status: 422,
    });
    await expect(
      ws.adapter.registerIssue({ title: 'Late issue', description: 'd', intent_id: number }),
    ).rejects.toMatchObject({ code: 'INTENT_CLOSED' });

    expect(await ws.store.listEntities('task', { intent: number })).toEqual([]);
    expect(await ws.store.listEntities('issue', { intent: number })).toEqual([]);

    // Work that already exists can still be linked to it, as in the cloud.
    await ws.adapter.linkIntentItem(number, { item_type: 'task', item_id: existing.data.task_id });
    expect(await ws.store.listEntities('task', { intent: number })).toHaveLength(1);
  });
});

describe('closing a mission takes the unfinished work out and keeps the finished', () => {
  const close = (number: string, extra: Dict = {}) =>
    ws.adapter.setMissionStatus(number, {
      status: 'completed',
      logs: [{ type: 'decision', content: 'The goal is reached, the rest can wait.' }],
      ...extra,
    });

  /** Every item of the mission, by title: `open …` and `done …` of each kind. */
  async function fill(mission: string): Promise<void> {
    const link = (item_type: string, item_id: string) => ws.adapter.linkMissionItem(mission, { item_type, item_id });
    for (const state of ['open', 'done']) {
      const task = (await ws.adapter.createTask({
        title: `${state} task`, mission_id: mission, status: state === 'done' ? 'done' : 'todo',
      })) as Dict;
      expect(task.data.task_id).toBeTruthy();
      const issue = (await ws.adapter.registerIssue({ title: `${state} issue`, description: 'd' })) as Dict;
      await link('issue', issue.data.issue_id ?? issue.data.id);
      if (state === 'done') {
        await ws.adapter.updateIssueStatus(issue.data.issue_id ?? issue.data.id, { status: 'wont_fix', resolution: 'Not worth fixing now.' } as never);
      }
    }
    await link('intent', await newIntent());
  }
  const titlesIn = async (mission: string | null): Promise<string[]> => {
    const all: string[] = [];
    for (const kind of ['task', 'issue', 'intent'] as const) {
      for (const { frontmatter } of (await ws.store.listEntities(kind)) as unknown as Array<{ frontmatter: Dict }>) {
        if ((frontmatter.mission ?? null) === mission) all.push(frontmatter.title ?? frontmatter.name);
      }
    }
    return all.sort();
  };
  const newMission = async (name: string): Promise<string> =>
    ((await ws.adapter.createMission({ name })) as Dict).data.display_number;

  it('to the mission named by --move-to, with a line in both logs', async () => {
    const [from, to] = [await newMission('From'), await newMission('To')];
    await fill(from);

    await close(from, { move_target_mission_id: to });

    expect(await titlesIn(to)).toEqual(['Exports', 'open issue', 'open task']);
    expect(await titlesIn(from)).toEqual(['done issue', 'done task']);
    for (const mission of [from, to]) {
      expect((await itemLog(mission)).filter((entry) => entry.type === 'membership_change')).toMatchObject([
        { content: expect.stringContaining(`Relocated 3 items from mission ${from} to mission ${to}`) },
      ]);
    }
  });

  it('to the backlog without one; a closed mission is not a target', async () => {
    const [from, closed] = [await newMission('From'), await newMission('Closed')];
    await close(closed);
    await fill(from);

    await expect(close(from, { move_target_mission_id: closed })).rejects.toMatchObject({
      code: 'MISSION_INVALID_MOVE_TARGET',
    });
    expect(await titlesIn(from)).toHaveLength(5);

    await close(from);
    expect(await titlesIn(null)).toEqual(['Exports', 'open issue', 'open task']);
    expect(await titlesIn(from)).toEqual(['done issue', 'done task']);
  });
});

describe('create --from-issue', () => {
  it('makes the task resolve the issue and moves an open issue to investigating', async () => {
    const issue = ((await ws.adapter.registerIssue({ title: 'Broken', description: 'd' })) as Dict).data;
    const number = issue.display_number ?? issue.issue_number;

    const created = (await ws.adapter.createTask({ title: 'Fix', source_issue_id: number })) as Dict;

    expect(created.data.source_issue_linked).toBe(true);
    const stored = (await ws.store.requireEntity(number)).frontmatter as unknown as Dict;
    expect(stored).toMatchObject({ status: 'investigating', resolved_task: created.data.display_number });
  });

  it('leaves an issue of another area alone and says so', async () => {
    await ws.adapter.createArea({ name: 'Other' } as never);
    const issue = ((await ws.adapter.registerIssue({ title: 'Broken', description: 'd' })) as Dict).data;
    const number = issue.display_number ?? issue.issue_number;

    const created = (await ws.adapter.createTask({ title: 'Fix', area_id: 'other', source_issue_id: number } as never)) as Dict;

    expect(created.data).toMatchObject({ source_issue_linked: false, source_issue_warning: expect.stringContaining(number) });
    expect((await ws.store.requireEntity(number)).frontmatter).toMatchObject({ status: 'open', resolved_task: null });
  });
});

describe('a `## Work Log` heading inside a task description', () => {
  const text = 'Intro\n\n## Work Log\n\n### 2020-01-01T00:00:00Z \u00b7 decision \u00b7 Boss\n\nApproved\n\n## Acceptance\n\n- must work';

  it('stays description text on create and on update, and only `log` adds entries', async () => {
    const number = ((await ws.adapter.createTask({ title: 'h', description: text })) as Dict).data.display_number;
    const read = async () => ((await ws.adapter.getTask(number)) as Dict).data.task;
    expect((await read()).description).toBe(text);

    await ws.adapter.logWork(number, 'note', 'The only real entry of this task.');
    expect((await read()).description).toBe(text);

    await ws.adapter.editTaskContent(number, { description: `${text}\n\\## Work Log` } as never);
    expect((await read()).description).toBe(`${text}\n\\## Work Log`);
    expect((await ws.store.readWorkLog({ kind: 'task', ref: number })).map((entry) => entry.content)).toEqual([
      'The only real entry of this task.',
    ]);
  });
});

describe('mission update --log', () => {
  it('writes the --log entries of a plain mission update', async () => {
    const mission = ((await ws.adapter.createMission({ name: 'Ship v1' })) as Dict).data.display_number;
    await run(() =>
      missionUpdateCommand(mission, { json: true, outcome: 'v1 live', log: ['decision:Scope cut to web.'] } as never),
    );
    expect((await itemLog(mission)).map((e) => e.type)).toEqual(['decision']);
  });
});
