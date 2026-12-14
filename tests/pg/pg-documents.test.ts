/**
 * Documents on a Postgres workspace (ADR 0005 decision 7): area links (`import --scope`,
 * share / unshare, area-filtered lists), version history with author + changelog, the refusal
 * of per-agent visibility — and people as assignees end to end.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalAdapter } from '../../src/adapters/local/adapter.js';
import type { PgStore } from '../../src/adapters/postgres/pg-store.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

async function failure(call: Promise<unknown>): Promise<Record<string, any>> {
  return call.then(
    () => {
      throw new Error('expected a refusal');
    },
    (err: unknown) => err as Record<string, any>,
  );
}

describe.skipIf(!pgAvailable)('Postgres documents', () => {
  let ws: TeamWorkspace;
  let anna: { adapter: LocalAdapter; store: PgStore };
  let boris: { adapter: LocalAdapter; store: PgStore };
  let arealess: { adapter: LocalAdapter; store: PgStore };
  let webId: string;
  let apiId: string;
  let workspaceId: string;
  let workspaceSlug: string;
  let n = 0;

  const slugOf = (title: string): string => title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const importDoc = async (
    who: { adapter: LocalAdapter },
    title: string,
    extra: Record<string, unknown> = {},
  ): Promise<{ id: string; slug: string; data: any }> => {
    const res = (await who.adapter.importDocument({
      title,
      type: 'architecture',
      content: `# ${title}\n\n## One\n\nbody\n`,
      ...extra,
    })) as any;
    return { id: res.data.document_id, slug: res.data.slug, data: res.data };
  };
  const unique = (label: string): string => `${label} ${(n += 1)}`;
  const linked = async (id: string): Promise<string[]> =>
    (
      await ws.owner.query(
        `SELECT a.slug FROM orbitmap.document_areas x JOIN orbitmap.areas a ON a.id = x.area_id
          WHERE x.document_id = $1 ORDER BY a.slug`,
        [id],
      )
    ).rows.map((row: any) => row.slug);

  beforeAll(async () => {
    ws = await createTeamWorkspace();
    await ws.adapter(0).adapter.createArea({ name: 'Web' });
    await ws.adapter(0).adapter.createArea({ name: 'Api' });
    anna = ws.adapter(0, { area: 'web' });
    boris = ws.adapter(1, { area: 'api' });
    // two areas and none selected: nothing to attach to
    arealess = ws.adapter(0);
    const areas = (await anna.adapter.getAreas()) as any;
    webId = areas.data.find((a: any) => a.slug === 'web').id;
    apiId = areas.data.find((a: any) => a.slug === 'api').id;
    const row = (await ws.owner.query('SELECT workspace_id AS id, slug FROM orbitmap.workspace LIMIT 1')).rows[0];
    workspaceId = row.id;
    workspaceSlug = row.slug;
  });
  afterAll(async () => {
    await ws?.drop();
  });

  describe('scope on import', () => {
    it('links a new document to the context area by default, like the cloud', async () => {
      const doc = await importDoc(anna, unique('Default scope'));
      expect(doc.data).toMatchObject({ imported: true, version: 1, status: 'published', _workspace: false });
      expect(await linked(doc.id)).toEqual(['web']);
    });

    it('--scope workspace writes no link; --scope area links the context area', async () => {
      const ws1 = await importDoc(anna, unique('Workspace scope'), { scope: 'workspace' });
      expect(ws1.data._workspace).toBe(true);
      expect(await linked(ws1.id)).toEqual([]);
      const area = await importDoc(boris, unique('Area scope'), { scope: 'area' });
      expect(area.data._workspace).toBe(false);
      expect(await linked(area.id)).toEqual(['api']);
    });

    it('treats workspace_id naming this workspace (slug or id) as the deprecated alias for workspace scope', async () => {
      const bySlug = await importDoc(anna, unique('Alias'), { workspace_id: workspaceSlug });
      expect(bySlug.data._workspace).toBe(true);
      expect(await linked(bySlug.id)).toEqual([]);
      const byId = await importDoc(anna, unique('Alias id'), { workspace_id: workspaceId });
      expect(byId.data._workspace).toBe(true);
      expect(await linked(byId.id)).toEqual([]);
    });

    it("reads an empty workspace_id as absent and refuses any other value (WORKSPACE_NOT_FOUND 404)", async () => {
      const empty = await importDoc(anna, unique('Empty ref'), { workspace_id: '' });
      expect(empty.data._workspace).toBe(false);
      expect(await linked(empty.id)).toEqual(['web']);
      const title = unique('Wrong ref');
      const refused = await failure(
        anna.adapter.importDocument({ title, type: 'architecture', content: 'x', workspace_id: 'whatever' }),
      );
      expect(refused).toMatchObject({
        code: 'WORKSPACE_NOT_FOUND',
        status: 404,
        message: "Workspace 'whatever' not found in this account.",
      });
      const found = (await anna.adapter.getDocuments({ status: 'all', search: title })) as any;
      expect(found.data).toEqual([]);
    });

    it('without an area context: workspace-wide by default, AREA_CONTEXT_REQUIRED for --scope area', async () => {
      const doc = await importDoc(arealess, unique('No area'));
      expect(doc.data._workspace).toBe(true);
      const refused = await failure(
        arealess.adapter.importDocument({ title: unique('Needs area'), type: 'architecture', content: 'x', scope: 'area' }),
      );
      expect(refused['code']).toBe('AREA_CONTEXT_REQUIRED');
    });
  });

  describe('share / unshare', () => {
    it('shares with another area (by slug or uuid) with the cloud ack', async () => {
      const doc = await importDoc(anna, unique('Shared'));
      const ack = (await anna.adapter.shareDocument(doc.id, 'api')) as any;
      expect(ack).toEqual({
        data: { shared: true, document_id: doc.id, area_id: apiId, restricted_to_agents: [], scope: 'area' },
      });
      expect(await linked(doc.id)).toEqual(['api', 'web']);

      const workspaceLevel = await importDoc(anna, unique('Was global'), { scope: 'workspace' });
      const second = (await anna.adapter.shareDocument(workspaceLevel.slug, webId)) as any;
      expect(second.data).toMatchObject({ shared: true, area_id: webId, scope: 'area' });
      expect(await linked(workspaceLevel.id)).toEqual(['web']);
    });

    it('refuses a second share (ALREADY_SHARED 409) and an unknown area (AREA_NOT_FOUND 404)', async () => {
      const doc = await importDoc(anna, unique('Twice'));
      const again = await failure(anna.adapter.shareDocument(doc.id, 'web'));
      expect(again).toMatchObject({ code: 'ALREADY_SHARED', status: 409, message: 'Document is already shared with this area.' });
      const unknown = await failure(anna.adapter.shareDocument(doc.id, 'nope'));
      expect(unknown).toMatchObject({ code: 'AREA_NOT_FOUND', status: 404, message: 'Target area not found.' });
      const missing = await failure(anna.adapter.shareDocument('no-such-doc', 'api'));
      expect(missing['code']).toBe('NOT_FOUND');
    });

    it('refuses per-agent restriction: a Postgres workspace has people, not agents', async () => {
      const doc = await importDoc(anna, unique('Agents'));
      const refused = await failure(anna.adapter.shareDocument(doc.id, 'api', ['some-agent']));
      expect(refused).toMatchObject({ code: 'NOT_SUPPORTED_IN_LOCAL_MODE', status: 400 });
      expect(refused['message']).toContain('is not available in Postgres mode');
      expect(await linked(doc.id)).toEqual(['web']);
      // the document is looked up first: a missing one is NOT_FOUND, not the refusal
      const missing = await failure(anna.adapter.shareDocument('no-such-doc', 'api', ['some-agent']));
      expect(missing['code']).toBe('NOT_FOUND');
      // an empty list is no restriction
      await anna.adapter.shareDocument(doc.id, 'api', []);
      expect(await linked(doc.id)).toEqual(['api', 'web']);
    });

    it('unshares a non-last area without confirmation', async () => {
      const doc = await importDoc(anna, unique('Two areas'));
      await anna.adapter.shareDocument(doc.id, 'api');
      const ack = (await anna.adapter.unshareDocument(doc.id, 'web')) as any;
      expect(ack).toEqual({ data: { unshared: true, document_id: doc.id, area_id: webId, scope: 'area' } });
      expect(await linked(doc.id)).toEqual(['api']);
    });

    it('refuses to detach the last area (LAST_AREA_DETACH 409) until confirmed', async () => {
      const doc = await importDoc(anna, unique('Last area'));
      const refused = await failure(anna.adapter.unshareDocument(doc.id, 'web'));
      expect(refused).toMatchObject({ code: 'LAST_AREA_DETACH', status: 409 });
      expect(refused['message']).toContain("Area 'web' is the ONLY area");
      expect(await linked(doc.id)).toEqual(['web']);

      const ack = (await anna.adapter.unshareDocument(doc.id, 'web', true)) as any;
      expect(ack.data).toEqual({ unshared: true, document_id: doc.id, area_id: webId, scope: 'workspace' });
      expect(await linked(doc.id)).toEqual([]);
    });

    it('serialises two people unsharing the last two areas at once: one succeeds, one LAST_AREA_DETACH', async () => {
      const doc = await importDoc(anna, unique('Race unshare'));
      await anna.adapter.shareDocument(doc.id, 'api');
      const outcomes = await Promise.allSettled([
        anna.adapter.unshareDocument(doc.id, 'web'),
        boris.adapter.unshareDocument(doc.id, 'api'),
      ]);
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toMatchObject({ code: 'LAST_AREA_DETACH', status: 409 });
      expect(await linked(doc.id)).toHaveLength(1);
    });

    it('serialises two simultaneous shares of the same area: one succeeds, one ALREADY_SHARED', async () => {
      const doc = await importDoc(anna, unique('Race share'));
      const outcomes = await Promise.allSettled([
        anna.adapter.shareDocument(doc.id, 'api'),
        boris.adapter.shareDocument(doc.id, 'api'),
      ]);
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toMatchObject({ code: 'ALREADY_SHARED', status: 409 });
      expect(await linked(doc.id)).toEqual(['api', 'web']);
    });

    it('answers NOT_SHARED 404 for a link that is not there, naming where it is', async () => {
      const doc = await importDoc(anna, unique('Not there'));
      const elsewhere = await failure(anna.adapter.unshareDocument(doc.id, 'api'));
      expect(elsewhere).toMatchObject({ code: 'NOT_SHARED', status: 404 });
      expect(elsewhere['message']).toContain("attached to area(s) 'web'");
      const global = await importDoc(anna, unique('Global'), { scope: 'workspace' });
      const none = await failure(anna.adapter.unshareDocument(global.id, 'web', true));
      expect(none).toMatchObject({ code: 'NOT_SHARED', status: 404 });
      expect(none['message']).toContain('workspace-level and attached to no area at all');
      const unknown = await failure(anna.adapter.unshareDocument(doc.id, 'nope'));
      expect(unknown['code']).toBe('AREA_NOT_FOUND');
    });

    it('records the links in the audit trail with the person who made them', async () => {
      const doc = await importDoc(boris, unique('Audited'));
      await boris.adapter.shareDocument(doc.id, 'web');
      const rows = (
        await ws.owner.query(
          `SELECT c.action, u.name FROM orbitmap.changes c JOIN orbitmap.users u ON u.id = c.actor_id
            WHERE c.entity = 'document_areas' AND c.entity_id = $1 ORDER BY c.id`,
          [doc.id],
        )
      ).rows;
      expect(rows).toEqual([
        { action: 'insert', name: 'Boris' },
        { action: 'insert', name: 'Boris' },
      ]);
    });
  });

  describe('per-agent visibility', () => {
    it('is refused with the actual mode named', async () => {
      const doc = await importDoc(anna, unique('Visibility'));
      const refused = await failure(anna.adapter.setDocumentVisibility(doc.id, 'web', ['some-agent']));
      expect(refused).toMatchObject({ code: 'NOT_SUPPORTED_IN_LOCAL_MODE', status: 400 });
      expect(refused['message']).toMatch(/^Document visibility \(`doc-visibility`\) is not available in Postgres mode/);
    });

    it('names Postgres on the other refusals too (orbits, presigned uploads)', async () => {
      const orbit = await failure(anna.adapter.listOrbits());
      expect(orbit['message']).toContain('is not available in Postgres mode');
      expect(orbit['message']).toContain('Postgres mode has no orbits');
      const upload = await failure(anna.adapter.confirmUpload('x'));
      expect(upload['message']).toContain('is not available in Postgres mode');
      const byOrbit = await failure(anna.adapter.getTasks({ orbit: 'o' }));
      expect(byOrbit['message']).toContain('is not available in Postgres mode');
    });
  });

  describe('area-filtered lists', () => {
    let globalDoc: { id: string; slug: string };
    let webDoc: { id: string; slug: string };
    let apiDoc: { id: string; slug: string };
    let both: { id: string; slug: string };

    beforeAll(async () => {
      globalDoc = await importDoc(anna, 'List global', { scope: 'workspace' });
      webDoc = await importDoc(anna, 'List web only');
      apiDoc = await importDoc(boris, 'List api only');
      both = await importDoc(anna, 'List both');
      await anna.adapter.shareDocument(both.id, 'api');
    });

    const rows = async (adapter: LocalAdapter, options: Record<string, unknown> = {}): Promise<any> =>
      adapter.getDocuments({ status: 'all', limit: 100, ...options });
    const slugs = (list: any): string[] => list.data.map((row: any) => row.slug).filter((s: string) => s.startsWith('list-'));

    it('spans every area plus the workspace-level documents when no area is named', async () => {
      const list = await rows(anna.adapter);
      expect(slugs(list).sort()).toEqual(['list-both', 'list-global', 'list-web-only', 'list-api-only'].sort());
      const byslug = Object.fromEntries(list.data.map((r: any) => [r.slug, r]));
      expect(byslug['list-global']).toMatchObject({ _workspace: true, _shared: false, area_id: null, area: null });
      expect(byslug['list-web-only']).toMatchObject({ _workspace: false, area_id: webId, area: { slug: 'web', name: 'Web' } });
      // reported under the first listed area it is linked to (workspace order: api, web)
      expect(byslug['list-both'].area.slug).toBe('api');
      expect(list.meta.applied_filters.areas).toMatch(/^all reachable/);
    });

    it('a named area narrows to the documents linked to it — workspace-level ones drop out, as in the cloud', async () => {
      const web = await rows(anna.adapter, { areaId: 'web' });
      expect(slugs(web).sort()).toEqual(['list-both', 'list-web-only']);
      expect(web.meta.applied_filters.areas).toBe('web (1 of 2)');
      const api = await rows(anna.adapter, { areaId: 'api' });
      expect(slugs(api).sort()).toEqual(['list-api-only', 'list-both']);
      const either = await rows(anna.adapter, { areaId: 'web,api' });
      expect(slugs(either)).toHaveLength(3);
      expect(either.meta.applied_filters.areas).toMatch(/^all reachable/);
    });

    it('the adapter-level filter (--area) narrows the same way', async () => {
      const narrowed = ws.adapter(1, { area: 'api' });
      const filtered = new LocalAdapter({ workspacePath: '', store: narrowed.store, area: 'api', areas: ['web'] });
      const list = await rows(filtered);
      expect(slugs(list).sort()).toEqual(['list-both', 'list-web-only']);
    });

    it('counts every document once in per_area, workspace-level ones in the last null bucket', async () => {
      const list = await rows(anna.adapter, { search: 'list ' });
      const perArea = list.meta.per_area as Array<{ slug: string | null; shown: number; total: number }>;
      expect(perArea.map((e) => e.slug)).toEqual(['api', 'web', null]);
      expect(perArea.reduce((sum, e) => sum + e.total, 0)).toBe(list.meta.total);
      expect(perArea.find((e) => e.slug === null)!.total).toBeGreaterThanOrEqual(1);
    });

    it('a single read shows the linked area ids and ignores the area context (any area reads any document)', async () => {
      const shown = (await boris.adapter.getDocument(webDoc.slug)) as any;
      expect(shown.data.areas).toEqual([webId]);
      const both2 = (await boris.adapter.getDocument(both.id)) as any;
      expect([...both2.data.areas].sort()).toEqual([apiId, webId].sort());
      const global = (await boris.adapter.getDocument(globalDoc.slug)) as any;
      expect(global.data.areas).toEqual([]);
    });
  });

  describe('version history', () => {
    const versions = async (id: string): Promise<Array<Record<string, any>>> =>
      (
        await ws.owner.query(
          `SELECT v.version, v.kind, v.title, v.content, v.changelog, u.name AS author
             FROM orbitmap.document_versions v JOIN orbitmap.users u ON u.id = v.author_id
            WHERE v.document_id = $1 ORDER BY v.id`,
          [id],
        )
      ).rows;

    it('stores every content change with its author and changelog', async () => {
      const doc = await importDoc(anna, unique('History'));
      expect(doc.data.version).toBe(1);

      const updated = (await boris.adapter.updateDocument(doc.id, '# New\n\n## Two\n', 'Rewrote it')) as any;
      expect(updated.data).toEqual({ document_id: doc.id, version: 2, updated: true });
      const patched = (await anna.adapter.patchDocument(
        doc.id,
        [{ op: 'append', content: 'more' }],
        2,
        'Appended a line',
      )) as any;
      expect(patched.data).toMatchObject({ version: 3, updated: true });

      const history = await versions(doc.id);
      expect(history.map((v) => [v.version, v.kind, v.changelog, v.author])).toEqual([
        [1, 'content', 'Initial import', 'Anna'],
        [2, 'content', 'Rewrote it', 'Boris'],
        [3, 'content', 'Appended a line', 'Anna'],
      ]);
      expect(history[1]!.content).toBe('# New\n\n## Two\n');
      expect(history[2]!.content).toContain('more');
    });

    it('defaults the changelog like the cloud when none is given', async () => {
      const doc = await importDoc(anna, unique('Default log'));
      await boris.adapter.updateDocument(doc.id, 'second');
      await anna.adapter.patchDocument(doc.id, [{ op: 'append', content: 'third' }], 2);
      const history = await versions(doc.id);
      expect(history.map((v) => v.changelog)).toEqual(['Initial import', 'Updated by Boris', 'Patched by Anna']);
    });

    it('treats an empty or blank changelog as none, like the cloud', async () => {
      const doc = await importDoc(anna, unique('Blank log'));
      await boris.adapter.updateDocument(doc.id, 'second', '');
      await anna.adapter.patchDocument(doc.id, [{ op: 'append', content: 'third' }], 2, '   ');
      const history = await versions(doc.id);
      expect(history.map((v) => v.changelog)).toEqual(['Initial import', 'Updated by Boris', 'Patched by Anna']);
    });

    it('records a metadata or status change as a lifecycle row only with a changelog, without a version bump', async () => {
      const doc = await importDoc(anna, unique('Lifecycle'));
      const meta = (await anna.adapter.updateDocumentMetadata(doc.id, { context: 'when X', changelog: 'Added a hint' })) as any;
      expect(meta.data.version).toBe(1);
      await anna.adapter.updateDocumentMetadata(doc.id, { context: 'when Y' });
      const status = (await boris.adapter.setDocumentStatus(doc.id, 'archived', { changelog: 'Retired' })) as any;
      expect(status.data).toMatchObject({ status: 'archived', version: 1 });
      const history = await versions(doc.id);
      expect(history.map((v) => [v.version, v.kind, v.changelog, v.author, v.content === null])).toEqual([
        [1, 'content', 'Initial import', 'Anna', false],
        [1, 'lifecycle', 'Added a hint', 'Anna', true],
        [1, 'lifecycle', 'Retired', 'Boris', true],
      ]);
    });

    it('keeps the optimistic lock: a stale base_version is VERSION_CONFLICT and writes nothing', async () => {
      const doc = await importDoc(anna, unique('Lock'));
      await boris.adapter.updateDocument(doc.id, 'v2');
      const stale = await failure(anna.adapter.patchDocument(doc.id, [{ op: 'append', content: 'x' }], 1, 'late'));
      expect(stale).toMatchObject({ code: 'VERSION_CONFLICT', status: 409 });
      expect((await versions(doc.id)).map((v) => v.version)).toEqual([1, 2]);
    });

    it('leaves the history intact when an import fails halfway (unknown context area)', async () => {
      const broken = ws.adapter(0, { area: 'ghost' });
      const title = unique('Rolled back');
      const refused = await failure(broken.adapter.importDocument({ title, type: 'architecture', content: 'x' }));
      expect(refused['code']).toBe('NOT_FOUND');
      const found = (await anna.adapter.getDocuments({ status: 'all', search: title })) as any;
      expect(found.data).toEqual([]);
    });
  });

  describe('people as assignees', () => {
    it('assigns by user id and lists by person (me / number / name) for every kind that has an assignee', async () => {
      const task = (await anna.adapter.createTask({ title: unique('Person task') })) as any;
      const TS = task.data.display_number;
      // a new task is unassigned (as in a cloud team account)
      expect((await anna.adapter.getTask(TS) as any).data.task.assigned_user_id).toBeNull();

      await anna.adapter.assignTask(TS, { user_id: ws.people[1]!.number }, { confirmReassign: true });
      const mine = (await boris.adapter.getTasks({ agentId: 'me', all: true })) as any;
      expect(mine.data.map((t: any) => t.display_number)).toContain(TS);
      const byNumber = (await anna.adapter.getTasks({ agentId: String(ws.people[1]!.number), all: true })) as any;
      expect(byNumber.data.map((t: any) => t.display_number)).toContain(TS);
      const byName = (await anna.adapter.getTasks({ agentId: 'Boris', all: true })) as any;
      expect(byName.data.map((t: any) => t.display_number)).toContain(TS);
      const notAnnas = (await anna.adapter.getTasks({ agentId: 'me', all: true })) as any;
      expect(notAnnas.data.map((t: any) => t.display_number)).not.toContain(TS);

      // starting it as the assignee keeps the assignment
      const started = (await boris.adapter.startTask(TS)) as any;
      expect(started.data.task).toMatchObject({ status: 'in_progress', assigned_user_id: ws.people[1]!.number });
    });

    it('assignItem accepts user ids for issues and ideas, and refuses agents', async () => {
      const issue = (await anna.adapter.registerIssue({ title: unique('Issue'), description: 'd' })) as any;
      const issueRef = issue.data.display_number ?? issue.data.issue_number ?? issue.data.id;
      await anna.adapter.assignItem('issue', issueRef, { user_id: ws.people[1]!.number });
      const issues = (await boris.adapter.listIssues({ agentId: 'me' } as never)) as any;
      expect(JSON.stringify(issues.data)).toContain(String(issueRef));
      const refused = await failure(anna.adapter.assignItem('issue', issueRef, { agent_id: 'bot' }));
      expect(refused['message']).toContain('no agents');
      const unknown = await failure(anna.adapter.assignItem('issue', issueRef, { user_id: 4242 }));
      expect(unknown['status']).toBe(422);
    });
  });
});
