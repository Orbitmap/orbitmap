/**
 * Importing a files workspace into Postgres: all of it in one transaction, with the numbers,
 * links, dates and log order of the files; after a refusal or a failure the database is as before.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';

import { LocalStore } from '../../src/adapters/local/store.js';
import { importFilesWorkspace } from '../../src/adapters/postgres/files-import.js';
import {
  readFilesWorkspace,
  validateFilesWorkspace,
  type FilesWorkspaceSource,
} from '../../src/adapters/postgres/files-import-source.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

const CREATED = '2026-01-02T03:04:05.000Z';
const UPDATED = '2026-02-03T04:05:06.000Z';
const DATES = `created_at: ${CREATED}\nupdated_at: ${UPDATED}`;

describe.skipIf(!pgAvailable)('importing a files workspace', () => {
  let team: TeamWorkspace;
  let owner: pg.Client;
  let tmp: string;

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'orbitmap-files-import-'));
    team = await createTeamWorkspace(['Anna']);
    owner = team.owner;
    // The owner is a person of the workspace too, as after `init`.
    await owner.query(`INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Olga', 'olga@example.test', session_user)`);
  });

  afterEach(async () => {
    await team.drop();
    await rm(tmp, { recursive: true, force: true });
  });

  /** A files workspace from raw files: `path → text`. */
  async function filesWorkspace(files: Record<string, string>): Promise<FilesWorkspaceSource> {
    const ws = join(tmp, randomUUID());
    await new LocalStore(ws).scaffold({ name: 'Acme', area: { name: 'App', slug: 'app' } });
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(ws, path)), { recursive: true });
      await writeFile(join(ws, path), text);
    }
    const source = await readFilesWorkspace(ws);
    expect(validateFilesWorkspace(source)).toEqual([]);
    return source;
  }

  const task = (fields: string, log = ''): string =>
    `---\narea: app\npriority: high\n${DATES}\n${fields}\n---\n\n## Description\n\nText.\n${log ? `\n## Work Log\n\n${log}` : ''}`;
  const mission = (fields: string): string => `---\n${DATES}\n${fields}\n---\n`;
  const rows = async (sql: string): Promise<Record<string, unknown>[]> => (await owner.query(sql)).rows;

  /** Everything that must be unchanged after a refusal: row counts and the state of every trigger. */
  async function state(): Promise<unknown> {
    return rows(`
      SELECT (SELECT count(*) FROM orbitmap.areas) AS areas, (SELECT count(*) FROM orbitmap.tasks) AS tasks,
             (SELECT count(*) FROM orbitmap.entity_codes) AS codes, (SELECT count(*) FROM orbitmap.work_logs) AS logs,
             (SELECT count(*) FROM orbitmap.changes) AS changes, (SELECT settings FROM orbitmap.workspace) AS settings,
             (SELECT array_agg(tgname::text || tgenabled::text ORDER BY tgname) FROM pg_trigger WHERE NOT tgisinternal) AS triggers`);
  }

  it('keeps numbers, links, dates and the order of the log, and stamps normal writes again afterwards', async () => {
    const source = await filesWorkspace({
      'inbox/tasks/TS-aaaaa1.md': task(
        'title: First\nstatus: todo\nassigned_agent: local-agent\ndepends_on: [TS-aaaaa2]',
        // The second entry is dated before the first: the file order counts.
        '### 2026-01-05T00:00:00Z · note · agent:local-agent\n\nOne.\n\n### 2026-01-04T00:00:00Z · decision · agent:local-agent\n\nTwo.\n',
      ),
      'inbox/tasks/TS-aaaaa2.md': task('title: Second\nstatus: in_progress\nassigned_agent: local-agent\nparent_task: TS-aaaaa1'),
      'inbox/issues/IS-bbbbb1.md': `---\ntitle: Broken\nstatus: resolved\nseverity: low\nresolved_task: TS-aaaaa2\n${DATES}\n---\n`,
    });

    const result = await importFilesWorkspace(owner, source, { agentLabel: 'claude' });

    expect(result).toMatchObject({ counts: { task: 2, issue: 1, log: 2 }, deactivatedMissions: [] });
    expect(
      await rows(`SELECT t.code::text AS code, p.code::text AS parent, u.name AS assignee, a.slug AS area, t.created_at, t.updated_at
                    FROM orbitmap.tasks t JOIN orbitmap.areas a ON a.id = t.area_id
                    LEFT JOIN orbitmap.tasks p ON p.id = t.parent_task_id
                    LEFT JOIN orbitmap.users u ON u.id = t.assigned_user_id ORDER BY t.code`),
    ).toEqual([
      { code: 'aaaaa1', parent: null, assignee: null, area: 'app', created_at: new Date(CREATED), updated_at: new Date(UPDATED) },
      { code: 'aaaaa2', parent: 'aaaaa1', assignee: 'Olga', area: 'app', created_at: new Date(CREATED), updated_at: new Date(UPDATED) },
    ]);
    expect(
      await rows(`SELECT x.type, r.code::text AS code FROM orbitmap.task_relationships x JOIN orbitmap.tasks r ON r.id = x.related_task_id`),
    ).toEqual([{ type: 'depends_on', code: 'aaaaa2' }]);
    expect(await rows('SELECT content, created_at FROM orbitmap.work_logs ORDER BY id')).toEqual([
      { content: 'One.', created_at: new Date('2026-01-05T00:00:00Z') },
      { content: 'Two.', created_at: new Date('2026-01-04T00:00:00Z') },
    ]);
    expect(await rows('SELECT resolved_at FROM orbitmap.issues')).toEqual([{ resolved_at: new Date(UPDATED) }]);

    const { adapter } = team.adapter(0, { area: 'app' });
    await adapter.createTask({ title: 'After the move' });
    expect(
      await rows(`SELECT u.name, t.created_at > now() - interval '1 hour' AS now FROM orbitmap.tasks t
                    JOIN orbitmap.users u ON u.id = t.created_by WHERE t.title = 'After the move'`),
    ).toEqual([{ name: 'Anna', now: true }]);
  });

  it('refuses a second import of the same workspace', async () => {
    const source = await filesWorkspace({ 'inbox/tasks/TS-aaaaa1.md': task('title: First\nstatus: todo') });
    await importFilesWorkspace(owner, source);
    const before = await state();

    await expect(importFilesWorkspace(owner, source)).rejects.toMatchObject({ code: 'FILES_IMPORT_DONE', status: 409 });
    expect(await state()).toEqual(before);
  });

  it('lists every number and document slug that is taken, and changes nothing', async () => {
    const guide = `---\nslug: guide\ntitle: Guide\ntype: guide\nstatus: published\nversion: 3\n${DATES}\n---\nText.`;
    await importFilesWorkspace(
      owner,
      await filesWorkspace({
        'inbox/tasks/TS-aaaaa1.md': task('title: First\nstatus: todo'),
        'inbox/tasks/TS-000001.md': task('title: Counted\nstatus: todo'),
        'docs/guide.md': guide,
      }),
    );
    const before = await state();
    const other = await filesWorkspace({
      'inbox/tasks/TS-aaaaa1.md': task('title: Other\nstatus: todo'),
      'inbox/tasks/TS-aaaaa3.md': task('title: Free\nstatus: todo'),
      // a counter number is taken within its kind only
      'inbox/issues/IS-000001.md': `---\ntitle: Counted\nstatus: open\nseverity: low\n${DATES}\n---\n`,
      'docs/guide.md': guide,
    });

    await expect(importFilesWorkspace(owner, other)).rejects.toMatchObject({
      code: 'FILES_IMPORT_CONFLICT',
      status: 409,
      details: { numbers: ['TS-aaaaa1'], documents: ['guide'] },
    });
    expect(await state()).toEqual(before);
  });

  it('rolls back every row and the trigger state when it fails in the middle', async () => {
    const source = await filesWorkspace({ 'inbox/tasks/TS-aaaaa1.md': task('title: First\nstatus: todo') });
    const before = await state();
    // Passed by a check that missed it: the database refuses the last table.
    source.records[0]!.log.push({ created_at: CREATED, type: 'chatter', author: 'x', content: 'x' });

    await expect(importFilesWorkspace(owner, source)).rejects.toThrow(/work_logs/);
    expect(await state()).toEqual(before);
  });

  it('brings a second active mission in as new, with a note in its log', async () => {
    const source = await filesWorkspace({
      'missions/MS-ccccc1/MS-ccccc1.md': mission('name: Older\nstatus: active'),
      'missions/MS-ccccc2/MS-ccccc2.md': mission('name: Newer\nstatus: active').replace(UPDATED, '2026-03-01T00:00:00Z'),
    });

    expect((await importFilesWorkspace(owner, source)).deactivatedMissions).toEqual(['MS-ccccc1']);
    expect(await rows('SELECT code::text AS code, status FROM orbitmap.missions ORDER BY code')).toEqual([
      { code: 'ccccc1', status: 'new' },
      { code: 'ccccc2', status: 'active' },
    ]);
    expect(
      await rows('SELECT m.code::text AS code, l.content FROM orbitmap.work_logs l JOIN orbitmap.missions m ON m.id = l.mission_id'),
    ).toEqual([{ code: 'ccccc1', content: expect.stringContaining('MS-ccccc2') }]);
  });

  it('refuses a member who is not the owner', async () => {
    const source = await filesWorkspace({ 'inbox/tasks/TS-aaaaa1.md': task('title: First\nstatus: todo') });
    const member = await team.db.open(team.people[0]!.role);

    await expect(importFilesWorkspace(member, source)).rejects.toMatchObject({ code: 'FILES_IMPORT_FORBIDDEN', status: 403 });
  });
});
