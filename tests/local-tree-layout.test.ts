/**
 * Files mode lays the workspace out as a browsable tree (local schema v3; v4 nests an intent
 * linked to a mission inside it), and opens the older layouts by migrating them.
 *
 * Contract, one test per behaviour: where a record lands, how its file is named, and that
 * linking or unlinking moves the file so the folder always agrees with the record's link.
 */

import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import {
  LOCAL_SCHEMA_TOO_NEW,
  LOCAL_WRITE_CONFLICT,
  LocalStore,
  locationOf,
  parseFrontmatter,
  serialiseFrontmatter,
} from '../src/adapters/local/store.js';
import { serialiseContent } from '../src/adapters/local/store-content.js';
import { LOCAL_SCHEMA_VERSION, type EntityKind } from '../src/adapters/local/types.js';

type Envelope = { data: Record<string, unknown> };

const AREA = 'my-app';
/** A workspace exactly as CLI 0.20.1 wrote it: v2 layout, sequential codes. */
const FIXTURE_0_20_1 = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'workspace-cli-0.20.1');

let root: string;
let ws: string;
let adapter: LocalAdapter;

const numberOf = (response: unknown): string =>
  String((response as Envelope).data.display_number);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orbitmap-tree-layout-'));
  ws = join(root, 'workspace');
  await new LocalStore(ws).scaffold({ name: 'Tree', area: { name: 'My App', slug: AREA } });
  adapter = new LocalAdapter({ workspacePath: ws, area: AREA });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function newIntent(): Promise<string> {
  return numberOf(await adapter.createIntent({ name: 'Intent', outcome: 'Outcome.' } as never));
}

async function newMission(): Promise<string> {
  return numberOf(await adapter.createMission({ name: 'Mission', outcome: 'Ship it.' }));
}

async function newIssue(extra: Record<string, unknown> = {}): Promise<string> {
  return numberOf(
    await adapter.registerIssue({ title: 'Issue', description: 'Broken.', ...extra } as never),
  );
}

const at = (...parts: string[]): string => join(ws, ...parts);

describe('where records land', () => {
  it('files a task created under an intent in the intent folder', async () => {
    const intent = await newIntent();
    const task = numberOf(await adapter.createTask({ title: 'T', intent_id: intent }));

    expect(existsSync(at('intents', intent, 'tasks', `${task}.md`))).toBe(true);
  });

  it('files a task pinned to a mission (no intent) in the mission folder', async () => {
    const mission = await newMission();
    const task = numberOf(await adapter.createTask({ title: 'T', mission_id: mission }));

    expect(existsSync(at('missions', mission, 'tasks', `${task}.md`))).toBe(true);
  });

  it('files loose tasks and issues in inbox/', async () => {
    const task = numberOf(await adapter.createTask({ title: 'T' }));
    const issue = await newIssue();

    expect(existsSync(at('inbox', 'tasks', `${task}.md`))).toBe(true);
    expect(existsSync(at('inbox', 'issues', `${issue}.md`))).toBe(true);
  });

  it('names every record and log file by its number', async () => {
    const intent = await newIntent();
    const mission = await newMission();
    await adapter.logIntentWork(intent, 'note', 'Chose the tree layout for the intent.');
    await adapter.logMissionWork(mission, 'note', 'Chose the tree layout for the mission.');

    expect((await readdir(at('intents', intent))).sort()).toEqual([
      `${intent}.log.md`,
      `${intent}.md`,
    ]);
    expect((await readdir(at('missions', mission))).sort()).toEqual([
      `${mission}.log.md`,
      `${mission}.md`,
    ]);
    expect(existsSync(at('logs'))).toBe(false);
  });
});

describe('linking moves the file', () => {
  it('moves a task into the intent folder on link and back to inbox/ on unlink', async () => {
    const intent = await newIntent();
    const task = numberOf(await adapter.createTask({ title: 'T' }));

    await adapter.linkIntentItem(intent, { item_type: 'task', item_id: task });
    expect(existsSync(at('intents', intent, 'tasks', `${task}.md`))).toBe(true);
    expect(existsSync(at('inbox', 'tasks', `${task}.md`))).toBe(false);

    await adapter.unlinkIntentItem(intent, { item_type: 'task', item_id: task });
    expect(existsSync(at('inbox', 'tasks', `${task}.md`))).toBe(true);
    // The emptied tasks/ folder of the intent does not linger.
    expect(existsSync(at('intents', intent, 'tasks'))).toBe(false);
  });

  it('moves a task into and out of the mission folder on pin and unpin', async () => {
    const mission = await newMission();
    const task = numberOf(await adapter.createTask({ title: 'T' }));

    await adapter.linkMissionItem(mission, { item_type: 'task', item_id: task });
    expect(existsSync(at('missions', mission, 'tasks', `${task}.md`))).toBe(true);
    expect(existsSync(at('inbox', 'tasks', `${task}.md`))).toBe(false);

    await adapter.unlinkMissionItem(mission, { item_type: 'task', item_id: task });
    expect(existsSync(at('inbox', 'tasks', `${task}.md`))).toBe(true);
    expect(existsSync(at('missions', mission, 'tasks'))).toBe(false);
  });

  it('moves an issue together with its log when it is linked to an intent', async () => {
    const intent = await newIntent();
    const issue = await newIssue();
    await adapter.logIssueWork(issue, 'note', 'Seen on staging.');
    expect(existsSync(at('inbox', 'issues', `${issue}.log.md`))).toBe(true);

    await adapter.linkIntentItem(intent, { item_type: 'issue', item_id: issue });

    expect(existsSync(at('intents', intent, 'issues', `${issue}.md`))).toBe(true);
    expect(existsSync(at('intents', intent, 'issues', `${issue}.log.md`))).toBe(true);
    expect(existsSync(at('inbox', 'issues', `${issue}.md`))).toBe(false);
    expect(existsSync(at('inbox', 'issues', `${issue}.log.md`))).toBe(false);
    const shown = (await adapter.getIssue(issue)) as Envelope;
    expect((shown.data.work_logs as unknown[]).length).toBe(1);
  });

  it('refuses a write from a command that read the record before another command moved it', async () => {
    const intent = await newIntent();
    const task = numberOf(await adapter.createTask({ title: 'T' }));
    const stale = await new LocalStore(ws).readEntity('task', task);

    await adapter.linkIntentItem(intent, { item_type: 'task', item_id: task });
    stale.frontmatter.title = 'Edited from a stale read';

    await expect(new LocalStore(ws).writeEntity(stale)).rejects.toMatchObject({
      code: LOCAL_WRITE_CONFLICT,
    });
    expect(existsSync(at('inbox', 'tasks', `${task}.md`))).toBe(false);
    expect((await new LocalStore(ws).listEntities('task')).length).toBe(1);
  });

  it('files a record by its link however the link is spelled', async () => {
    const intent = await newIntent();
    const task = numberOf(await adapter.createTask({ title: 'T', intent_id: intent }));
    const store = new LocalStore(ws);
    const file = await store.readEntity('task', task);

    file.frontmatter.intent = intent.toLowerCase();
    await store.writeEntity(file);

    expect(await readdir(at('intents', intent, 'tasks'))).toEqual([`${task}.md`]);
  });

  it('leaves an issue and its log together when the log cannot be moved', async () => {
    const intent = await newIntent();
    const issue = await newIssue();
    await adapter.logIssueWork(issue, 'note', 'Seen on staging before the link.');
    // Something (a folder) already occupies the place the log would move to.
    await mkdir(at('intents', intent, 'issues', `${issue}.log.md`), { recursive: true });

    await expect(
      adapter.linkIntentItem(intent, { item_type: 'issue', item_id: issue }),
    ).rejects.toThrow();

    expect(existsSync(at('inbox', 'issues', `${issue}.md`))).toBe(true);
    expect(existsSync(at('inbox', 'issues', `${issue}.log.md`))).toBe(true);
    expect(existsSync(at('intents', intent, 'issues', `${issue}.md`))).toBe(false);
  });

  it('never resolves a log file as a record', async () => {
    const issue = await newIssue();
    await adapter.logIssueWork(issue, 'note', 'Seen on staging, not a record.');

    await expect(adapter.getIssue(`${issue}.log`)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('files a split piece by its own intent field', async () => {
    const intent = await newIntent();
    const parent = numberOf(await adapter.createTask({ title: 'Parent', intent_id: intent }));

    await adapter.createSubtasks(parent, [{ title: 'Piece' }]);
    const piece = (await new LocalStore(ws).listEntities('task')).find(
      (file) => file.frontmatter.title === 'Piece',
    )!;

    expect(piece.frontmatter.intent).toBe(intent);
    expect(locationOf(piece)).toBe(at('intents', intent, 'tasks', `${piece.frontmatter.task_number}.md`));
  });
});

// ── Migration from the v2 layout (local schema 2) ───────────────────────────

const OTHER_AREA = 'other-app';

/**
 * A populated workspace: tasks in two areas, a task and an issue under an intent, a task
 * pinned only to a mission, a loose issue with an area and one without, a vibe, and work logs
 * on the intent, the mission and an issue. Returns the numbers.
 */
async function populate(): Promise<Record<string, string>> {
  await new LocalStore(ws).scaffoldArea({ name: 'Other App', slug: OTHER_AREA });
  const other = new LocalAdapter({ workspacePath: ws, area: OTHER_AREA });
  const n: Record<string, string> = {};
  n.intent = await newIntent();
  n.mission = await newMission();
  n.intentTask = numberOf(await adapter.createTask({ title: 'Under intent', intent_id: n.intent }));
  n.missionTask = numberOf(await adapter.createTask({ title: 'On mission', mission_id: n.mission }));
  n.otherTask = numberOf(await other.createTask({ title: 'Other area, loose' }));
  n.intentIssue = await newIssue({ intent_id: n.intent });
  n.looseIssue = numberOf(
    await other.registerIssue({ title: 'Loose', description: 'Loose issue.' } as never),
  );
  n.workspaceIssue = numberOf(
    await new LocalAdapter({ workspacePath: ws }).registerIssue({
      title: 'Workspace-level',
      description: 'No area at all.',
    } as never),
  );
  n.vibe = numberOf(await adapter.logVibe({ content: 'Poked at the parser.', type: 'exploration' }));
  await adapter.logIntentWork(n.intent, 'decision', 'Chose files over the cloud store.');
  await adapter.logMissionWork(n.mission, 'note', 'Mission kicked off with two areas.');
  await adapter.logIssueWork(n.intentIssue, 'note', 'Reproduced on the staging copy.');
  return n;
}

describe('an intent in a mission lives inside it', () => {
  it('moves the whole intent folder into the mission on link and back to intents/ on unlink', async () => {
    const mission = await newMission();
    const intent = await newIntent();
    await adapter.logIntentWork(intent, 'note', 'Started before the mission existed.');
    const task = numberOf(await adapter.createTask({ title: 'T', intent_id: intent }));
    const inside = (...parts: string[]): string => at('missions', mission, 'intents', intent, ...parts);

    await adapter.linkMissionItem(mission, { item_type: 'intent', item_id: intent });
    expect(existsSync(inside(`${intent}.md`))).toBe(true);
    expect(existsSync(inside(`${intent}.log.md`))).toBe(true);
    expect(existsSync(inside('tasks', `${task}.md`))).toBe(true);
    expect(existsSync(at('intents', intent))).toBe(false);
    // Work created under the intent now lands inside the mission too, and reads back.
    const later = numberOf(await adapter.createTask({ title: 'Later', intent_id: intent }));
    expect(existsSync(inside('tasks', `${later}.md`))).toBe(true);
    await expect(adapter.getTask(later)).resolves.toBeDefined();

    await adapter.unlinkMissionItem(mission, { item_type: 'intent', item_id: intent });
    expect(existsSync(at('intents', intent, `${intent}.md`))).toBe(true);
    expect(existsSync(at('intents', intent, 'tasks', `${later}.md`))).toBe(true);
    // The emptied intents/ folder of the mission does not linger.
    expect(existsSync(at('missions', mission, 'intents'))).toBe(false);
  });

  it('keeps finding an intent in its mission when a stray folder of the same number appears in intents/', async () => {
    const mission = await newMission();
    const intent = await newIntent();
    await adapter.linkMissionItem(mission, { item_type: 'intent', item_id: intent });
    // What a git merge from an older branch can leave: a task under intents/IN-y/ only.
    await mkdir(at('intents', intent, 'tasks'), { recursive: true });

    await expect(adapter.getIntent(intent)).resolves.toBeDefined();
    const later = numberOf(await adapter.createTask({ title: 'Later', intent_id: intent }));
    expect(existsSync(at('missions', mission, 'intents', intent, 'tasks', `${later}.md`))).toBe(true);
  });

  it('unlinks an intent when a git merge left an empty folder of the same number in intents/, but not one holding a file', async () => {
    const mission = await newMission();
    const intent = await newIntent();
    await adapter.linkMissionItem(mission, { item_type: 'intent', item_id: intent });
    await mkdir(at('intents', intent, 'tasks'), { recursive: true });

    await adapter.unlinkMissionItem(mission, { item_type: 'intent', item_id: intent });
    expect(existsSync(at('intents', intent, `${intent}.md`))).toBe(true);
    expect(existsSync(at('missions', mission, 'intents', intent))).toBe(false);

    // A folder with a file in it is not the CLI's to delete: the move stops, nothing is lost.
    await adapter.linkMissionItem(mission, { item_type: 'intent', item_id: intent });
    await mkdir(at('intents', intent, 'tasks'), { recursive: true });
    await writeFile(at('intents', intent, 'tasks', 'notes.txt'), 'keep me', 'utf8');
    await expect(adapter.unlinkMissionItem(mission, { item_type: 'intent', item_id: intent })).rejects.toThrow(
      /another folder is already there/,
    );
    expect(existsSync(at('intents', intent, 'tasks', 'notes.txt'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('never cleans a folder through a symlink in the way of an unlink', async () => {
    const mission = await newMission();
    const intent = await newIntent();
    await adapter.linkMissionItem(mission, { item_type: 'intent', item_id: intent });
    const outside = await mkdtemp(join(tmpdir(), 'orbitmap-outside-'));
    await mkdir(join(outside, 'empty'), { recursive: true });
    await symlink(outside, at('intents', intent));

    await expect(adapter.unlinkMissionItem(mission, { item_type: 'intent', item_id: intent })).rejects.toThrow(
      /another folder is already there/,
    );
    expect(existsSync(join(outside, 'empty'))).toBe(true);
    await rm(outside, { recursive: true, force: true });
  });

  it.each([
    ['an unlink', 'unlink'],
    ['a move to another mission', 'move'],
  ])('after a git merge, keeps %s made on one branch while the other edited the old copy', async (_label, change) => {
    // The stale copy sits in the mission folder that sorts first, which is the copy the
    // folder order alone would pick.
    const [first, second] = [await newMission(), await newMission()].sort();
    const intent = await newIntent();
    await adapter.linkMissionItem(first, { item_type: 'intent', item_id: intent });
    const old = at('missions', first, 'intents', intent, `${intent}.md`);
    const { frontmatter, body } = parseFrontmatter(await readFile(old, 'utf8'));

    if (change === 'unlink') await adapter.unlinkMissionItem(first, { item_type: 'intent', item_id: intent });
    else await adapter.linkMissionItem(second, { item_type: 'intent', item_id: intent });
    // The other branch edited the copy in the first mission, linked earlier.
    await mkdir(dirname(old), { recursive: true });
    const staleRecord = { ...frontmatter, name: 'Stale', mission_changed_at: '2026-01-01T00:00:00.000Z' };
    await writeFile(old, serialiseFrontmatter(staleRecord, body), 'utf8');

    const shown = JSON.stringify(await adapter.getIntent(intent));
    expect(shown).toContain('"name":"Intent"');
    const listed = JSON.stringify(await adapter.listIntents());
    expect(listed).not.toContain('Stale');
    // The stamp is a files-mode field; the Agent API envelopes have no such key.
    expect(shown + listed).not.toContain('mission_changed_at');
  });

  it.each([
    ['the mission copy over a loose copy from before the link', 'loose-unlinked'],
    ['a loose copy over a copy in a mission folder that names no mission', 'mission-unlinked'],
  ])('after a git merge left an intent in two folders, reads and lists %s', async (_label, staleShape) => {
    const mission = await newMission();
    const intent = await newIntent();
    const linked = staleShape === 'loose-unlinked';
    const task = numberOf(await adapter.createTask({ title: 'Task', intent_id: intent }));
    if (linked) await adapter.linkMissionItem(mission, { item_type: 'intent', item_id: intent });
    const live = linked ? at('missions', mission, 'intents', intent) : at('intents', intent);
    const stale = linked ? at('intents', intent) : at('missions', mission, 'intents', intent);
    // The other branch still had the record elsewhere, with no mission and an older name.
    const { frontmatter, body } = parseFrontmatter(await readFile(join(live, `${intent}.md`), 'utf8'));
    await mkdir(stale, { recursive: true });
    // Records from before `mission_changed_at` existed: neither copy carries it.
    const { mission_changed_at: _stamp, ...beforeTheLink } = frontmatter;
    await writeFile(join(live, `${intent}.md`), serialiseFrontmatter(beforeTheLink, body), 'utf8');
    const staleRecord = { ...beforeTheLink, mission: null, name: 'Stale', updated_at: '2099-01-01T00:00:00Z' };
    await writeFile(join(stale, `${intent}.md`), serialiseFrontmatter(staleRecord, body), 'utf8');
    // The task under the intent came along twice too.
    const taskFile = parseFrontmatter(await readFile(join(live, 'tasks', `${task}.md`), 'utf8'));
    await mkdir(join(stale, 'tasks'), { recursive: true });
    const staleTask = serialiseFrontmatter({ ...taskFile.frontmatter, title: 'Stale task' }, taskFile.body);
    await writeFile(join(stale, 'tasks', `${task}.md`), staleTask, 'utf8');

    expect(JSON.stringify(await adapter.getIntent(intent))).toContain('"name":"Intent"');
    const listed = JSON.stringify(await adapter.listIntents());
    expect(listed.split(`"display_number":"${intent}"`).length - 1).toBe(1);
    expect(listed).not.toContain('Stale');
    expect(JSON.stringify(await adapter.getTask(task))).toContain('"title":"Task"');
    const tasksListed = JSON.stringify(await adapter.getTasks({ status: 'backlog,todo', all: true }));
    expect(tasksListed).toContain('"title":"Task"');
    expect(tasksListed).not.toContain('Stale task');
    await expect(adapter.updateTaskStatus(task, 'in_progress')).resolves.toBeDefined();
  });

  it('moves a v3 workspace\'s mission-linked intent folder into its mission on the first command', async () => {
    const mission = await newMission();
    const intent = await newIntent();
    const task = numberOf(await adapter.createTask({ title: 'T', intent_id: intent }));
    await adapter.linkMissionItem(mission, { item_type: 'intent', item_id: intent });
    // What a v3 CLI left behind: the linked intent still in intents/.
    await rm(at('intents'), { recursive: true, force: true });
    await mkdir(at('intents'), { recursive: true });
    await rename(at('missions', mission, 'intents', intent), at('intents', intent));
    const yml = await readFile(at('workspace.yml'), 'utf8');
    await writeFile(at('workspace.yml'), yml.replace(/^schema_version: \d+$/m, 'schema_version: 3'));

    const fresh = new LocalAdapter({ workspacePath: ws, area: AREA });
    await fresh.getTask(task);

    expect(existsSync(at('missions', mission, 'intents', intent, 'tasks', `${task}.md`))).toBe(true);
    expect(existsSync(at('intents', intent))).toBe(false);
  });
});

/**
 * Rewrite the workspace into the v2 layout an older CLI (<= 0.21.x) wrote: tasks and vibes in
 * `areas/<slug>/{tasks,vibes}/` without an `area` field, issues in their area folder or root
 * `issues/`, flat `intents/IN-x.md` / `missions/MS-x.md`, logs in `logs/`, schema 2.
 */
async function downgradeToV2(): Promise<void> {
  const store = new LocalStore(ws);
  const kinds: EntityKind[] = ['task', 'issue', 'vibe', 'intent', 'mission'];
  const files = (await Promise.all(kinds.map((kind) => store.listEntities(kind)))).flat();
  const logs: Array<{ number: string; text: string }> = [];
  for (const file of files) {
    const number = String(file.frontmatter[`${file.kind}_number`]);
    const log = join(dirname(locationOf(file)), `${number}.log.md`);
    if (existsSync(log)) logs.push({ number, text: await readFile(log, 'utf8') });
  }
  for (const dir of ['inbox', 'vibes', 'intents', 'missions']) {
    await rm(join(ws, dir), { recursive: true, force: true });
  }
  for (const file of files) {
    const number = String(file.frontmatter[`${file.kind}_number`]);
    const frontmatter = { ...file.frontmatter } as Record<string, unknown>;
    let target: string;
    if (file.kind === 'task' || file.kind === 'vibe') {
      delete frontmatter.area;
      target = join(ws, 'areas', file.area!, `${file.kind}s`, `${number}.md`);
    } else if (file.kind === 'issue') {
      target = file.area
        ? join(ws, 'areas', file.area, 'issues', `${number}.md`)
        : join(ws, 'issues', `${number}.md`);
    } else {
      target = join(ws, `${file.kind}s`, `${number}.md`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, serialiseFrontmatter(frontmatter, serialiseContent(file.kind, file.content as never)), 'utf8');
  }
  await mkdir(join(ws, 'logs'), { recursive: true });
  for (const log of logs) await writeFile(join(ws, 'logs', `${log.number}.md`), log.text, 'utf8');
  const yml = await readFile(join(ws, 'workspace.yml'), 'utf8');
  await writeFile(join(ws, 'workspace.yml'), yml.replace(/^schema_version: \d+$/m, 'schema_version: 2'));
}

/** Every record file under the workspace: number → parsed body, plus the paths. */
async function recordBodies(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/^(TS|IS|VB|IN|MS)-[^.]+\.md$/.test(entry.name) && !relative(ws, path).startsWith('logs')) {
        out.set(entry.name.slice(0, -3), parseFrontmatter(await readFile(path, 'utf8')).body);
      }
    }
  };
  await walk(ws);
  return out;
}

/** The read results a migration must keep: shows of every kind, and the lists. */
async function readResults(n: Record<string, string>): Promise<unknown> {
  const a = new LocalAdapter({ workspacePath: ws, area: AREA });
  return {
    intent: await a.getIntent(n.intent!),
    mission: await a.getMission(n.mission!),
    tasks: await Promise.all(
      [n.intentTask, n.missionTask, n.otherTask].map((t) => a.getTask(t!)),
    ),
    issues: await Promise.all(
      [n.intentIssue, n.looseIssue, n.workspaceIssue].map((i) => a.getIssue(i!)),
    ),
    vibes: await a.listVibes(),
  };
}

describe('v2 -> v3 migration', () => {
  it('converges when an earlier run stopped between writing the target and removing the source', async () => {
    const n = await populate();
    await downgradeToV2();
    const source = at('areas', OTHER_AREA, 'tasks', `${n.otherTask}.md`);
    const target = at('inbox', 'tasks', `${n.otherTask}.md`);
    await mkdir(dirname(target), { recursive: true });
    const raw = await readFile(source, 'utf8');
    await writeFile(target, raw.replace('---\n', `---\narea: ${OTHER_AREA}\n`), 'utf8');

    await new LocalStore(ws).migrate();

    expect(existsSync(source)).toBe(false);
    expect((await new LocalStore(ws).listEntities('task')).length).toBe(3);
    expect((await new LocalStore(ws).readEntity('task', n.otherTask!)).frontmatter.area).toBe(OTHER_AREA);
  });

  it('sweeps in a task an older CLI writes to a v2 place after the migration', async () => {
    const n = await populate();
    const stray = (await new LocalStore(ws).readEntity('task', n.otherTask!)).frontmatter;
    const strayNumber = 'TS-zzzz22';
    const { area: _area, ...v2 } = { ...stray, task_number: strayNumber, id: 'stray', title: 'Stray' };
    const strayPath = at('areas', OTHER_AREA, 'tasks', `${strayNumber}.md`);
    await mkdir(dirname(strayPath), { recursive: true });
    await writeFile(strayPath, serialiseFrontmatter(v2, '## Description\n\nFrom 0.21.0.'), 'utf8');

    // The next command — a fresh process, so a fresh adapter — opens the workspace.
    await new LocalAdapter({ workspacePath: ws, area: AREA }).getTask(strayNumber);

    expect(existsSync(strayPath)).toBe(false);
    const swept = await new LocalStore(ws).readEntity('task', strayNumber);
    expect(locationOf(swept)).toBe(at('inbox', 'tasks', `${strayNumber}.md`));
    expect(swept.frontmatter.area).toBe(OTHER_AREA);
  });

  it('keeps both files and stops when a v2 record and a v3 record share a number', async () => {
    const n = await populate();
    await downgradeToV2();
    const source = at('areas', OTHER_AREA, 'tasks', `${n.otherTask}.md`);
    const raw = await readFile(source, 'utf8');
    const clash = at('inbox', 'tasks', `${n.otherTask}.md`);
    await mkdir(dirname(clash), { recursive: true });
    await writeFile(clash, raw.replace(/^title: .*$/m, 'title: Another task, same number'), 'utf8');

    await expect(new LocalStore(ws).migrate()).rejects.toThrow(/already holds a different version/);
    expect(await readFile(source, 'utf8')).toBe(raw);
    expect(existsSync(clash)).toBe(true);
  });

  it('merges a v2 work log into an existing v3 log entry by entry', async () => {
    const n = await populate();
    await adapter.logIntentWork(n.intent!, 'note', 'Second entry, carried by both copies.\n\n### Next steps\n\n- none', { k: 1 });
    const v3Log = at('intents', n.intent!, `${n.intent}.log.md`);
    const both = await readFile(v3Log, 'utf8');
    // An older CLI's copy: the same two entries plus one it added on its own.
    await mkdir(at('logs'), { recursive: true });
    await writeFile(
      at('logs', `${n.intent}.md`),
      `${both.trimEnd()}\n\n### 2026-12-09T10:00:00Z · note · agent:local-agent\n\nThird entry, written by 0.21.0.\n\n### Next steps\n\n- none\n`,
      'utf8',
    );

    await new LocalStore(ws).migrate();

    const logs = ((await adapter.getIntent(n.intent!)) as Envelope).data.work_logs as Array<{
      content: string;
      metadata: Record<string, unknown>;
    }>;
    // A `### Next steps` subheading is content, not an entry: the third entry keeps it.
    expect(logs.map((entry) => entry.content)).toEqual([
      'Chose files over the cloud store.',
      'Second entry, carried by both copies.\n\n### Next steps\n\n- none',
      'Third entry, written by 0.21.0.\n\n### Next steps\n\n- none',
    ]);
    expect(logs[1]!.metadata).toEqual({ k: 1 });
  });

  it('does not take the lock for a file in an old place that is not a record', async () => {
    await writeFile(at('intents', 'README.md'), '# Our intents\n', 'utf8');
    // A lock held by a live process: a command that tried to take it would time out.
    await writeFile(at('.lock'), `${process.pid}\n${new Date().toISOString()}\n`, 'utf8');
    const store = new LocalStore(ws, { lockRetries: 1, lockRetryDelayMs: 1 });

    await expect(store.migrate()).resolves.toMatchObject({ migrated: false });
    expect(existsSync(at('intents', 'README.md'))).toBe(true);
  });

  it('refuses a workspace written by a newer CLI', async () => {
    const yml = await readFile(at('workspace.yml'), 'utf8');
    await writeFile(at('workspace.yml'), yml.replace(/^schema_version: \d+$/m, `schema_version: ${LOCAL_SCHEMA_VERSION + 1}`));

    await expect(adapter.listIntents()).rejects.toMatchObject({ code: LOCAL_SCHEMA_TOO_NEW });
  });

  // A v2 workspace migrates by itself on the first command: every record moves into the tree
  // with the same body and the area stamped, every command reads the same results as before,
  // and the lifecycle keeps folder and link in agreement on the migrated tree.
  it('migrates on the first command with unchanged records and results, then links, unlinks and logs', async () => {
    const n = await populate();
    const before = await readResults(n);
    await downgradeToV2();
    const bodies = await recordBodies();

    expect(await readResults(n)).toEqual(before);
    expect(await readFile(at('workspace.yml'), 'utf8')).toMatch(new RegExp(`^schema_version: ${LOCAL_SCHEMA_VERSION}$`, 'm'));
    expect(await recordBodies()).toEqual(bodies);
    expect(existsSync(at('missions', n.mission!, `${n.mission}.md`))).toBe(true);
    expect(existsSync(at('missions', n.mission!, 'tasks', `${n.missionTask}.md`))).toBe(true);
    expect(existsSync(at('intents', n.intent!, 'issues', `${n.intentIssue}.log.md`))).toBe(true);
    expect(existsSync(at('inbox', 'issues', `${n.workspaceIssue}.md`))).toBe(true);
    const store = new LocalStore(ws);
    expect((await store.readEntity('task', n.otherTask!)).frontmatter.area).toBe(OTHER_AREA);
    expect((await store.readEntity('vibe', n.vibe!)).frontmatter.area).toBe(AREA);
    for (const legacy of ['logs', 'issues', join('areas', AREA, 'tasks'), join('areas', AREA, 'vibes')]) {
      expect(existsSync(at(legacy))).toBe(false);
    }
    expect(await new LocalStore(ws).migrate()).toMatchObject({ migrated: false, movedRecords: 0 });

    await adapter.linkIntentItem(n.intent!, { item_type: 'task', item_id: n.otherTask! });
    expect(existsSync(at('intents', n.intent!, 'tasks', `${n.otherTask}.md`))).toBe(true);
    const bundle = ((await adapter.getIntent(n.intent!)) as Envelope).data.bundle as {
      items: Array<{ number: string }>;
    };
    expect(bundle.items.map((item) => item.number).filter((x) => x.startsWith('TS-')).sort()).toEqual(
      [n.intentTask, n.otherTask].sort(),
    );

    await adapter.unlinkIntentItem(n.intent!, { item_type: 'task', item_id: n.otherTask! });
    expect(existsSync(at('inbox', 'tasks', `${n.otherTask}.md`))).toBe(true);

    await adapter.logIssueWork(n.intentIssue!, 'note', 'Still failing after the migration.');
    const logs = ((await adapter.getIssue(n.intentIssue!)) as Envelope).data.work_logs as unknown[];
    expect(logs.length).toBe(2);
  });
  it('a real 0.20.1 workspace opens: the old code resolves, the old log reads, a new code is random', async () => {
    const path = join(root, 'legacy');
    await cp(FIXTURE_0_20_1, path, { recursive: true });
    const legacy = new LocalAdapter({ workspacePath: path, area: 'legacy-area' });
    const taskBefore = await readFile(join(path, 'areas', 'legacy-area', 'tasks', 'TS-000001.md'), 'utf8');

    // The sequential code resolves, prefixed or bare, and its old work log reads back.
    const opened = (await legacy.getTask('TS-000001')) as Envelope;
    expect((opened.data.task as Record<string, unknown>).display_number).toBe('TS-000001');
    expect((opened.data.logs as Array<{ content: string }>).map((e) => e.content)).toEqual([
      'Entry written by the old CLI.',
    ]);
    expect(((await legacy.getTask('000001')) as Envelope).data.task).toMatchObject({ display_number: 'TS-000001' });

    // New writes land: task metadata, and logs on the old intent and issue.
    await legacy.logWork('TS-000001', 'decision', 'Chose files over the cloud store.', { why: 'offline --> ok' });
    await legacy.logIntentWork('IN-000001', 'note', 'Intent log in an old workspace.');
    await legacy.logIssueWork('IS-000001', 'note', 'Issue log in an old workspace.');
    expect((((await legacy.getIntent('IN-000001')) as Envelope).data.work_logs as unknown[]).length).toBe(1);
    // The migrated task body only grew: the old bytes are untouched.
    const taskFile = join(path, 'inbox', 'tasks', 'TS-000001.md');
    const taskAfter = await readFile(taskFile, 'utf8');
    expect(parseFrontmatter(taskAfter, taskFile).body.startsWith(parseFrontmatter(taskBefore, taskFile).body)).toBe(true);

    const created = numberOf(await legacy.createTask({ title: 'New in an old workspace' }));
    expect(created).toMatch(/^TS-[abcdefghjkmnpqrstuvwxyz23456789]{6}$/);
  });
});
