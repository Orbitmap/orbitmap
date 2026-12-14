/**
 * The rest of the entity surface through `LocalAdapter` on a `PgStore`: issues, ideas, vibes,
 * split tasks, mission/intent linking (documents: pg-documents.test.ts). Each step proves the entity module
 * works unchanged over the Postgres mapping.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocalAdapter } from '../../src/adapters/local/adapter.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

describe.skipIf(!pgAvailable)('PgStore through LocalAdapter: the entity surface', () => {
  let ws: TeamWorkspace;
  let a: LocalAdapter;

  beforeAll(async () => {
    ws = await createTeamWorkspace();
    await ws.adapter(0).adapter.createArea({ name: 'Web', description: 'web app', gitUrl: 'git@example.test:web.git' } as never);
    ({ adapter: a } = ws.adapter(0));
  });
  afterAll(async () => {
    await ws?.drop();
  });

  it('issues: register, edit, resolve (resolver stamped by the database), log, reopen clears it', async () => {
    const task = ((await a.createTask({ title: 'Related' })) as any).data.display_number as string;
    const created = (await a.registerIssue({ title: 'Broken thing', description: 'It breaks', severity: 'high', related_task_id: task })) as any;
    const IS = created.data.display_number as string;
    await a.editIssueContent(IS, { description: 'It breaks on Tuesdays', severity: 'critical' });
    await a.logIssueWork(IS, 'note', 'Reproduced on Tuesday');
    const resolved = (await a.updateIssueStatus(IS, { status: 'resolved', resolution: 'Fixed in the store', delivery_status: 'merged' })) as any;
    expect(resolved.data.status).toBe('resolved');
    const shown = (await a.getIssue(IS)) as any;
    expect(shown.data).toMatchObject({ severity: 'critical', description: 'It breaks on Tuesdays', resolution: 'Fixed in the store', delivery_status: 'merged' });
    expect(shown.data.resolved_by).toMatchObject({ type: 'user', name: 'Anna' });
    expect(shown.data.work_logs.map((l: any) => l.type)).toContain('note');
    const row = (await ws.owner.query(`SELECT resolved_by, resolved_at IS NOT NULL AS stamped FROM orbitmap.issues WHERE code = $1`, [IS.slice(3)])).rows[0];
    expect(row).toEqual({ resolved_by: ws.people[0]!.userId, stamped: true });
    await a.updateIssueStatus(IS, { status: 'open', delivery_status: null });
    const reopened = (await a.getIssue(IS)) as any;
    expect(reopened.data.resolved_by).toBeNull();

    // every closing status names who closed it, as in files mode
    for (const status of ['wont_fix', 'duplicate']) {
      await a.updateIssueStatus(IS, { status, resolution: `Closed as ${status} after a look.` });
      const closed = (await a.getIssue(IS)) as any;
      expect(closed.data.resolved_by, status).toMatchObject({ type: 'user', name: 'Anna' });
      await a.updateIssueStatus(IS, { status: 'open' });
    }
    const listed = (await a.listIssues({ status: 'open' } as never)) as any;
    expect(listed.data.map((i: any) => i.display_number)).toContain(IS);
  });

  it('ideas and vibes: create, edit, status, delete (vibes only)', async () => {
    const idea = (await a.createIdea({ content: 'Try a thing', title: 'Thing', priority: 'high', metadata: { source: 'test' } })) as any;
    const ID = idea.data.display_number as string;
    await a.editIdeaContent(ID, { content: 'Try a better thing' });
    await a.updateIdeaStatus(ID, { status: 'accepted' });
    const shown = (await a.getIdea(ID)) as any;
    expect(shown.data).toMatchObject({ status: 'accepted', content: 'Try a better thing', priority: 'high', title: 'Thing' });
    const workspaceIdea = (await a.createIdea({ content: 'For everyone', scope: 'workspace' })) as any;
    expect(workspaceIdea.data.display_number).toMatch(/^ID-/);

    const vibe = (await a.logVibe({ content: 'Noticed a thing', type: 'discovery', title: 'Noticed' })) as any;
    const VB = vibe.data.display_number as string;
    await a.updateVibe(VB, { content: 'Noticed two things', metadata: { n: 2 } });
    const vshown = (await a.getVibe(VB)) as any;
    expect(vshown.data).toMatchObject({ content: 'Noticed two things', type: 'discovery' });
    expect(vshown.data.author).toMatchObject({ type: 'user', name: 'Anna' });
    await a.deleteVibe(VB);
    await expect(a.getVibe(VB)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('split tasks, dependencies, mission and intent linking, mission wind-down', async () => {
    const parent = ((await a.createTask({ title: 'Big task', description: 'Split me' })) as any).data;
    const split = (await a.createSubtasks(parent.display_number, [{ title: 'Piece one' }, { title: 'Piece two', priority: 'high' }])) as any;
    expect(split.data.subtasks ?? split.data.tasks ?? split.data).toBeDefined();
    const detail = (await a.getTask(parent.display_number)) as any;
    expect(detail.data.dependencies.depends_on).toHaveLength(2);
    expect(detail.data.logs.map((l: any) => l.content).join(' ')).toContain('Split into 2 task(s)');

    const m1 = ((await a.createMission({ name: 'M one' })) as any).data.display_number as string;
    const m2 = ((await a.createMission({ name: 'M two' })) as any).data.display_number as string;
    const intent = ((await a.createIntent({ name: 'Linked intent', outcome: 'x' })) as any).data.display_number as string;
    await a.linkMissionItem(m1, { item_type: 'intent', item_id: intent });
    await a.linkMissionItem(m1, { item_type: 'task', item_id: parent.display_number });
    const loose = ((await a.createTask({ title: 'Loose' })) as any).data.display_number as string;
    await a.linkIntentItem(intent, { item_type: 'task', item_id: loose });
    // rule 4: a task under an intent cannot take a direct mission
    await expect(a.linkMissionItem(m1, { item_type: 'task', item_id: loose })).rejects.toBeDefined();
    const mission = (await a.getMission(m1)) as any;
    expect(JSON.stringify(mission.data)).toContain(intent);
    await a.unlinkMissionItem(m1, { item_type: 'task', item_id: parent.display_number });
    await a.unlinkIntentItem(intent, { item_type: 'task', item_id: loose });
    await a.linkMissionItem(m1, { item_type: 'task', item_id: loose });
    // wind the mission down: items move to the target mission
    await a.setMissionStatus(m1, { status: 'active', logs: [{ type: 'decision', content: 'Start mission one now' }] as never });
    await a.setMissionStatus(m1, {
      status: 'completed',
      move_target_mission_id: m2,
      logs: [{ type: 'decision', content: 'Done here, move the rest along' }] as never,
    });
    const target = (await a.getMission(m2)) as any;
    expect(JSON.stringify(target.data)).toContain(intent);
    expect(JSON.stringify(target.data)).toContain(loose);
  });

  it('the prompts and context answer on Postgres too', async () => {
    await a.importDocument({ title: 'Spec', type: 'spec', content: '# Spec\n\n## One\n\ntext\n', context: 'when speccing' });
    const prompt = (await a.getWorkPrompt()) as any;
    expect(prompt.data.content).toContain('Anna');
    const context = (await a.getContext()) as any;
    expect(context.data.areas.map((x: any) => x.slug)).toEqual(['web']);
    expect(context.data.documents.length).toBeGreaterThanOrEqual(1);
    const overview = (await a.getAreaOverview('web')) as any;
    expect(overview.data).toBeDefined();
  });
});
