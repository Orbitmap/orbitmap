/**
 * Reading a files workspace for the move to Postgres: everything the workspace holds is read, its
 * own files stay exactly as they are, and every defect is reported in one list.
 */
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { readFilesWorkspace, validateFilesWorkspace } from '../src/adapters/postgres/files-import-source.js';

const FIXTURE_0_20_1 = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'workspace-cli-0.20.1');
const DATES = 'created_at: 2026-01-02T03:04:05Z\nupdated_at: 2026-01-02T03:04:05Z';

let root: string;
let ws: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orbitmap-import-source-'));
  ws = join(root, 'workspace');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function snapshot(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(dir, path)] = await readFile(path, 'utf8');
  }
  return files;
}

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(join(ws, path)), { recursive: true });
  await writeFile(join(ws, path), text);
}

describe('reading', () => {
  it('reads a workspace in an older layout completely and leaves its files as they were', async () => {
    await cp(FIXTURE_0_20_1, ws, { recursive: true });
    const before = await snapshot(ws);

    const source = await readFilesWorkspace(ws);

    expect(source).toMatchObject({
      workspaceId: '11111111-1111-4111-8111-111111111111',
      name: 'Legacy Workspace',
      counts: { task: 1, issue: 1, intent: 1, mission: 1, idea: 0, vibe: 0, document: 0, log: 1 },
    });
    expect(source.areas.map((area) => area.slug)).toEqual(['legacy-area']);
    expect(source.records.map((record) => record.number).sort()).toEqual([
      'IN-000001',
      'IS-000001',
      'MS-000001',
      'TS-000001',
    ]);
    expect(source.records.find((record) => record.kind === 'task')?.log).toMatchObject([
      { created_at: '2026-12-02T08:38:42Z', type: 'note', content: 'Entry written by the old CLI.' },
    ]);
    expect(validateFilesWorkspace(source)).toEqual([]);
    expect(await snapshot(ws)).toEqual(before);
  });

  it('takes the documents of the workspace, not downloaded copies or other files next to them', async () => {
    await new LocalStore(ws).scaffold({ name: 'Acme', area: { name: 'App', slug: 'app' } });
    const adapter = new LocalAdapter({ workspacePath: ws, area: 'app' });
    await adapter.importDocument({ title: 'Own guide', type: 'guide', content: 'Own text.' } as never);
    await write('docs/pulled.md', 'Text of a document stored elsewhere.\n');
    // a download may start with frontmatter of its own
    await write('docs/other.md', '---\ntitle: Page of a site\n---\nText.\n');
    await write(
      'docs/.manifest.json',
      JSON.stringify({ pulled: { doc_id: 'x', version: 1, file: 'pulled.md' }, other: { doc_id: 'y', version: 1, file: 'other.md' } }),
    );
    await write('notes/private.md', 'No record.');
    await write('issues/README.md', 'A folder of the project, not of the workspace.');
    await symlink(join(ws, 'notes'), join(ws, 'issues/latest'));

    const source = await readFilesWorkspace(ws);

    expect(source.documents.map((doc) => doc.frontmatter.slug)).toEqual(['own-guide']);
    expect(validateFilesWorkspace(source)).toEqual([]);
  });
});

describe('text that no field holds', () => {
  it('keeps text above the description heading on top of the description', async () => {
    await new LocalStore(ws).scaffold({ name: 'Acme', area: { name: 'App', slug: 'app' } });
    await write(
      'inbox/tasks/TS-aaaaa1.md',
      `---\ntitle: A\narea: app\nstatus: todo\npriority: low\n${DATES}\n---\n\nSee the ticket.\n\n## Description\n\nText.\n`,
    );

    const source = await readFilesWorkspace(ws);

    expect(source.records[0]!.content).toEqual({ description: 'See the ticket.\n\nText.' });
    expect(validateFilesWorkspace(source)).toEqual([]);
  });
});

describe('checking', () => {
  it('reports every defect at once, each with the record it is in', async () => {
    await new LocalStore(ws).scaffold({ name: 'Acme', area: { name: 'App', slug: 'app' } });
    const task = (fields: string): string => `---\narea: app\npriority: medium\n${DATES}\n${fields}\n---\n`;
    await write('inbox/tasks/TS-aaaaa1.md', task('title: A\nstatus: someday\nparent_task: TS-zzzzz9'));
    await write('inbox/tasks/TS-aaaaa2.md', task('title: ""\nstatus: todo\nintent: IN-bbbbb1\nmission: MS-ccccc1'));
    await write(
      'inbox/tasks/TS-aaaaa3.md',
      `${task('title: C\nstatus: todo')}\n## Work Log\n\n### 2026-01-02T03:04:05Z · chatter · agent:x\n\nHello.\n`,
    );
    await write('inbox/tasks/TS-aaaaa4.md', '---\ntitle: [broken\n---\n');
    await write('inbox/tasks/TS-aaaaa5.md', `---\narea: gone\ntitle: E\nstatus: todo\npriority: low\ncreated_at: soon\n---\n`);
    await write('intents/IN-bbbbb1/IN-bbbbb1.md', `---\nname: I\nstatus: new\n${DATES}\n---\nOutcome.`);
    await write('missions/MS-ccccc1/MS-ccccc1.md', `---\nname: M\nstatus: new\n${DATES}\n---\nOutcome.`);
    const doc = `---\nslug: guide\ntitle: Guide\ntype: guide\nstatus: published\nversion: 1\n${DATES}\n---\nText.`;
    await write('docs/guide.md', doc);
    await write('docs/second.md', doc);
    await write('docs/sub/deep.md', doc);
    await write('areas/app/tasks/TS-aaaaa8 2.md', task('task_number: TS-aaaaa8\ntitle: H\nstatus: todo'));
    await write('inbox/issues/TS-aaaaa6.md', `---\ntitle: F\nstatus: open\nseverity: low\n${DATES}\n---\n`);
    await write('missions/MS-ccccc1/MS-ccccc1.log.md', 'Written by hand, without a heading.\n');
    await write('missions/TS-aaaaa7.md', task('title: G\nstatus: todo'));
    await symlink(join(ws, 'docs/guide.md'), join(ws, 'docs/linked.md'));

    const problems = validateFilesWorkspace(await readFilesWorkspace(ws));
    const of = (number: string): string =>
      problems.filter((item) => item.number === number).map((item) => item.problem).join('\n');

    expect(of('TS-aaaaa1')).toMatch(/unknown status: "someday"/);
    expect(of('TS-aaaaa1')).toMatch(/links to TS-zzzzz9 .*does not exist/);
    expect(of('TS-aaaaa2')).toMatch(/has no title/);
    expect(of('TS-aaaaa2')).toMatch(/an intent and to a mission/);
    expect(of('TS-aaaaa3')).toMatch(/unknown type: "chatter"/);
    expect(of('TS-aaaaa4')).not.toBe('');
    expect(of('TS-aaaaa5')).toMatch(/area "gone", which does not exist/);
    expect(of('TS-aaaaa5')).toMatch(/unreadable created_at: "soon"/);
    expect(of('docs/second.md')).toMatch(/same slug as docs\/guide\.md/);
    expect(of('areas/app/tasks/TS-aaaaa8 2.md')).toMatch(/not named by a record number/);
    expect(of('docs/sub/deep.md')).toMatch(/move it to docs\//);
    expect(of('TS-aaaaa6')).toMatch(/in a folder for issues/);
    expect(of('missions/MS-ccccc1/MS-ccccc1.log.md')).toMatch(/outside any dated entry/);
    expect(of('missions/TS-aaaaa7.md')).toMatch(/does not look for it/);
    expect(of('docs/linked.md')).toMatch(/symbolic link/);
  });
});
