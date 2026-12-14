/** Outcome 4 on display: who changed a record, with which agent tool. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCli, createProject, jsonOf, runCli, type CliProject, type CliRun, type CliWho } from './cli-support.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

describe.skipIf(!pgAvailable)('history and authors in the CLI', () => {
  let ws: TeamWorkspace;
  let project: CliProject;
  let anna: CliWho;
  let boris: CliWho;
  const ok = (r: CliRun): CliRun => {
    expect(r.status, r.all).toBe(0);
    return r;
  };
  const run = (who: CliWho, ...args: string[]) => runCli(project, who, args).then(ok);

  beforeAll(async () => {
    buildCli();
    ws = await createTeamWorkspace(['Anna', 'Boris']);
    await ws.adapter(0).adapter.createArea({ name: 'Web' });
    project = createProject('web');
    anna = { url: ws.people[0]!.url, home: project.home('anna'), agent: 'claude-code' };
    boris = { url: ws.people[1]!.url, home: project.home('boris'), agent: 'codex' };
  }, 180_000);
  afterAll(async () => {
    project?.cleanup();
    await ws?.drop();
  });

  it('a task shows who logged with which tool, and its history names person, tool and values', async () => {
    const intent = jsonOf(await run(anna, 'intent', 'create', 'Shared goal', '--json')).data.display_number;
    const task = jsonOf(await run(anna, 'create', 'Shared task', '--json')).data.display_number;
    await run(boris, 'start', task, '--json');
    await run(boris, 'log', task, 'Boris looked into the failing importer.', '--json');
    await run(boris, 'intent', 'link', intent, '--type', 'task', '--id', task, '--json');

    const logs = jsonOf(await run(anna, 'task', task, '--json')).data.logs;
    expect(logs.at(-1)).toMatchObject({ author_name: 'Boris', client: 'codex' });
    expect((await run(anna, 'task', task)).stdout).toContain('Boris (codex)');

    const history = jsonOf(await run(anna, 'history', task, '--json')).data;
    expect(history.at(-1)).toMatchObject({ action: 'insert', entity: 'task', ref: task, person: { name: 'Anna' }, client: 'claude-code' });
    const linked = history.find((e: any) => e.changes.intent_id);
    expect(linked).toMatchObject({ person: { name: 'Boris' }, client: 'codex', changes: { intent_id: { old: null, new: intent } } });
    expect((await run(anna, 'history', task)).stdout).toContain('status: todo → in_progress');

    // read by somebody else, the creator stays the creator
    expect(jsonOf(await run(boris, 'intent', 'show', intent, '--json')).data.created_by).toMatchObject({ name: 'Anna' });
  }, 60_000);

  it('a deleted record keeps its number and text in the history', async () => {
    const vibe = jsonOf(await run(anna, 'vibe', 'log', 'A thought worth keeping for later.', '--type', 'discovery', '--json')).data;
    const number = vibe.display_number ?? `VB-${vibe.vibe_number}`;
    await ws.adapter(1).adapter.deleteVibe(number);
    const [last] = jsonOf(await run(anna, 'history', '--limit', '1', '--json')).data;
    expect(last).toMatchObject({
      action: 'delete',
      ref: number,
      person: { name: 'Boris' },
      changes: { content: { old: 'A thought worth keeping for later.', new: null } },
    });
  }, 60_000);

  it('the whole workspace, capped, and an unknown record', async () => {
    const page = jsonOf(await run(anna, 'history', '--limit', '2', '--json'));
    expect(page.data).toHaveLength(2);
    expect(page.meta.has_more).toBe(true);
    const unknown = await runCli(project, anna, ['history', 'TS-zzzzzz', '--json']);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain('NOT_FOUND');
  }, 60_000);
});
