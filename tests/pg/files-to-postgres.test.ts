/**
 * From working alone on files to a team on Postgres, through the BUILT CLI: a workspace with every
 * kind of record, first a setup without the move, then one with it, a full comparison of the two
 * stores, and a second person who carries on with the moved work.
 */
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../../src/adapters/local/adapter.js';
import { LocalStore } from '../../src/adapters/local/store.js';
import type { EntityKind } from '../../src/adapters/local/types.js';
import { PgStore } from '../../src/adapters/postgres/pg-store.js';
import { buildCli, createProject, jsonOf, runCli, type CliProject, type CliRun } from './cli-support.js';
import { createTestDatabase, pgAvailable, type TestDatabase } from './support.js';
import { plainUrl } from './team-support.js';

/** A workspace written by CLI 0.20.1: its counter numbers repeat across kinds (TS-000001, IS-000001, …). */
const FIXTURE_0_20_1 = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'workspace-cli-0.20.1');
const KINDS: readonly EntityKind[] = ['task', 'issue', 'idea', 'vibe', 'intent', 'mission'];
const LOGGED = ['task', 'issue', 'intent', 'mission'] as const;

describe.skipIf(!pgAvailable)('a files workspace moves to Postgres', () => {
  let db: TestDatabase;
  let project: CliProject;
  let ownerUrl: string;
  let saved: string;
  const workspaceDir = (): string => join(project.project, '.orbitmap');
  const ok = (r: CliRun): CliRun => {
    expect(r.status, r.all).toBe(0);
    return r;
  };
  const as = (label: string, url: string) => ({ home: project.home(label), url });

  beforeAll(async () => {
    buildCli();
    db = await createTestDatabase();
    ownerUrl = plainUrl(db.url);
    project = createProject();
    saved = mkdtempSync(join(tmpdir(), 'orbitmap-files-saved-'));
    cpSync(FIXTURE_0_20_1, workspaceDir(), { recursive: true });
    writeFileSync(
      join(workspaceDir(), 'config.json'),
      JSON.stringify({ mode: 'local', areas: { '.': 'legacy-area', 'packages/api': 'api' } }),
    );
    await fillWorkspace();
    cpSync(workspaceDir(), saved, { recursive: true });
  }, 120_000);

  afterAll(async () => {
    project?.cleanup();
    if (saved) rmSync(saved, { recursive: true, force: true });
    await db?.drop();
  });

  /** Every kind, every link, logs on every kind that has one, a document above version 1, two areas. */
  async function fillWorkspace(): Promise<void> {
    const first = new LocalAdapter({ workspacePath: workspaceDir(), area: 'legacy-area' });
    await first.createArea({ name: 'API', slug: 'api', description: 'The server.' });
    const api = new LocalAdapter({ workspacePath: workspaceDir(), area: 'api' });
    const number = (res: unknown): string => String((res as { data: { display_number: string } }).data.display_number);

    const mission = number(await api.createMission({ name: 'Launch', outcome: 'Ship it.' } as never));
    const intent = number(await api.createIntent({ name: 'Sign in', outcome: '# Outcomes list\n1. People sign in. [user]' } as never));
    await api.linkMissionItem(mission, { item_type: 'intent', item_id: intent });
    const build = number(
      await api.createTask({ title: 'Build "sign in" — ąę', description: 'Text.\n\n- a list', priority: 'high', intent_id: intent, agent_instructions: 'Read first.' }),
    );
    const pinned = number(await api.createTask({ title: 'Pinned', mission_id: mission, branch_name: 'feat/pinned' }));
    await api.addTaskDependency(pinned, { target_task_id: build, type: 'depends_on' });
    await api.addTaskDependency(pinned, { target_task_id: 'TS-000001', type: 'related' });
    await api.createSubtasks(build, [{ title: 'A part' }]);
    const issue = number(await api.registerIssue({ title: 'Broken', description: 'Seen.', severity: 'high', related_task_id: build }));
    const inIntent = number(await api.registerIssue({ title: 'In the intent', description: 'Seen too.', intent_id: intent }));
    const idea = number(await api.createIdea({ title: 'Dark mode', content: 'Maybe later.', metadata: { votes: 2 } }));
    await api.linkMissionItem(mission, { item_type: 'idea', item_id: idea });
    await api.logVibe({ content: 'Tried a library.', type: 'discovery', title: 'Library', task_id: build });

    await api.startTask(pinned);
    await api.logWork(pinned, 'decision', 'Chose sessions over tokens, because revoking a token needs a list.', { source: 'review' });
    await api.logWork(pinned, 'note', '## A heading in the text\n\nand more.');
    await api.logIntentWork(intent, 'note', 'The outcome was agreed with the team.');
    await api.logMissionWork(mission, 'note', 'The launch waits for the sign-in work.');
    await api.logIssueWork(inIntent, 'note', 'Happens only in one browser.');
    await api.updateIssueStatus(issue, { status: 'resolved', resolution: 'Fixed the redirect.', resolved_task_id: build });

    await api.importDocument({ title: 'Guide', type: 'guide', content: 'One.', context: 'Read before a release.' });
    await api.updateDocument('guide', '# Guide\n\nTwo.\n');
  }

  /** The same view of either store: what must survive the move, without who, internal ids and
   *  the fields Postgres has no column for. */
  async function contentOf(store: LocalStore | PgStore): Promise<Record<string, unknown>> {
    const date = (value: unknown): string => new Date(String(value)).toISOString();
    const result: Record<string, unknown> = {};
    for (const kind of KINDS) {
      for (const found of await store.listEntities(kind)) {
        const fm = { ...(found.frontmatter as unknown as Record<string, unknown>) };
        const number = String(fm[`${kind}_number`]);
        for (const key of ['id', 'assigned_agent', 'assigned_user', 'created_by', 'reported_by', 'resolved_by', 'author', 'source_issue', 'orbit', 'mission_changed_at']) delete fm[key];
        for (const key of ['depends_on', 'related', 'areas']) if (Array.isArray(fm[key])) fm[key] = [...(fm[key] as string[])].sort();
        const log = (LOGGED as readonly string[]).includes(kind)
          ? (await store.readWorkLog({ kind: kind as (typeof LOGGED)[number], ref: number })).map((entry) => ({
              at: date(entry.created_at),
              type: entry.type,
              content: entry.content,
              metadata: entry.metadata ?? null,
            }))
          : [];
        result[number] = {
          ...Object.fromEntries(Object.entries(fm).filter(([, value]) => value !== null && value !== undefined)),
          metadata: fm['metadata'] ?? {},
          created_at: date(fm['created_at']),
          updated_at: date(fm['updated_at'] ?? fm['created_at']),
          content: Object.fromEntries(Object.entries(found.content).filter(([, value]) => value)),
          log,
        };
      }
    }
    for (const doc of await store.listDocuments()) {
      const { id: _id, created_by: _by, ...fm } = doc.frontmatter as unknown as Record<string, unknown>;
      result[`document ${String(fm['slug'])}`] = {
        ...fm,
        created_at: date(fm['created_at']),
        updated_at: date(fm['updated_at']),
        body: doc.body.trim(),
      };
    }
    result['areas'] = (await store.listAreas()).map(({ slug, name, description }) => ({ slug, name, description })).sort((a, b) => (a.slug < b.slug ? -1 : 1));
    return result;
  }

  function workspaceFiles(dir: string): Record<string, string> {
    const files: Record<string, string> = {};
    for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile() && path !== join(dir, 'config.json')) files[path.slice(dir.length + 1)] = readFileSync(path, 'utf8');
    }
    return files;
  }

  it('keeps everything, leaves the files alone, and a teammate carries on', async () => {
    const owner = as('owner', ownerUrl);
    const flags = ['--name', 'Olga', '--email', 'olga@example.test', '--no-skills'];

    expect(ok(await runCli(project, owner, ['init', '--postgres', ...flags])).stdout).toContain('Nothing was moved.');
    expect(jsonOf(ok(await runCli(project, owner, ['tasks', '--json']))).data).toEqual([]);

    const moved = ok(await runCli(project, owner, ['init', '--postgres', '--import-files', '--no-skills'])).stdout;
    expect(moved).toMatch(/Moved to Postgres: 4 tasks, 2 intents, 2 missions, 3 issues, 1 idea, 1 vibe, 1 document, \d+ log entries\./);

    const store = new PgStore({ url: ownerUrl });
    await store.open();
    const before = await contentOf(new LocalStore(saved));
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['TS-000001', 'IS-000001', 'IN-000001', 'MS-000001']));
    expect(await store.transaction('read', () => contentOf(store))).toEqual(before);
    expect(workspaceFiles(workspaceDir())).toEqual(workspaceFiles(saved));

    const teammate = await db.createRole();
    const client = await db.open();
    await client.query('INSERT INTO orbitmap.users (name, email, db_role) VALUES ($1, $2, $3)', ['Ben', 'ben@example.test', teammate.name]);
    const ben = as('ben', plainUrl(teammate.url));
    ok(await runCli(project, ben, ['start', 'TS-000001', '--json']));
    ok(await runCli(project, ben, ['log', 'TS-000001', 'Finished the work that came over from the local files.', '--type', 'code_change', '--json']));
    ok(await runCli(project, ben, ['status', 'TS-000001', 'done', '--json']));
    const done = (
      await client.query(
        `SELECT t.status, u.name, t.created_at < t.updated_at AS later FROM orbitmap.tasks t
           JOIN orbitmap.users u ON u.id = t.updated_by WHERE t.code = '000001'`,
      )
    ).rows;
    expect(done).toEqual([{ status: 'done', name: 'Ben', later: true }]);
  }, 120_000);
});
