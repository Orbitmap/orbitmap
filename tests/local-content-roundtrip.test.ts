/**
 * A write that does not change the content leaves the body on disk alone, issue text keeps its
 * own `## ` subheadings, and edit/status commands echo what is stored.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore, locationOf } from '../src/adapters/local/store.js';

const AREA = 'my-app';

let dir: string;
let adapter: LocalAdapter;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-content-roundtrip-'));
  const workspacePath = join(dir, 'workspace');
  await new LocalStore(workspacePath).scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'My App', slug: AREA },
  });
  adapter = new LocalAdapter({ workspacePath, area: AREA });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Dict = Record<string, unknown>;

async function newIssue(description: string): Promise<{ number: string; path: string }> {
  const created = (await adapter.registerIssue({ title: 'Broken', description })) as { data: Dict };
  const number = created.data.display_number as string;
  const found = await new LocalStore(join(dir, 'workspace')).readEntity('issue', number);
  return { number, path: locationOf(found) };
}

async function newTask(description: string): Promise<string> {
  const created = (await adapter.createTask({ title: 'Do it', description })) as { data: Dict };
  return created.data.display_number as string;
}

async function bodyOf(path: string): Promise<string> {
  const raw = await readFile(path, 'utf8');
  return raw.slice(raw.indexOf('\n---\n', 4) + 5);
}

describe('rewrite when the content changed', () => {
  it('issue edit drops a `## Repro` section that the previous description carried', async () => {
    const { number, path } = await newIssue('placeholder');
    await adapter.editIssueContent(number, { description: 'foo\n\n## Repro\nsteps' });
    expect(await bodyOf(path)).toBe('\n## Description\n\nfoo\n\n## Repro\nsteps\n');

    const edited = (await adapter.editIssueContent(number, { description: 'foo' })) as { data: Dict };
    expect(edited.data.description).toBe('foo');
    expect(await bodyOf(path)).toBe('\n## Description\n\nfoo\n');
  });

  it('issue edit with unchanged content keeps a hand-edited file as it is', async () => {
    const { number, path } = await newIssue('foo');
    await adapter.editIssueContent(number, { description: 'foo' });
    expect(await bodyOf(path)).toBe('\n## Description\n\nfoo\n');
  });
});

describe('edit and status commands echo what is stored', () => {
  it('issue description and resolution keep their own `## ` subheadings', async () => {
    const { number } = await newIssue('placeholder');
    const edited = (await adapter.editIssueContent(number, {
      description: 'foo\n\n## Repro\nsteps',
    })) as { data: Dict };
    expect(edited.data.description).toBe('foo\n\n## Repro\nsteps');
    const resolved = (await adapter.updateIssueStatus(number, {
      status: 'resolved',
      resolution: 'Fixed.\n\n## Notes\nmore',
    })) as { data: Dict };
    expect(resolved.data.resolution).toBe('Fixed.\n\n## Notes\nmore');
    const shown = (await adapter.getIssue(number)) as { data: Dict };
    expect(shown.data.description).toBe('foo\n\n## Repro\nsteps');
  });

  it('task description: CRLF input is echoed as stored (LF)', async () => {
    const number = await newTask('placeholder');
    const edited = (await adapter.editTaskContent(number, {
      description: 'line one\r\nline two',
    })) as { data: Dict };
    expect(edited.data.description).toBe('line one\nline two');
  });
});

describe('a write that does not change the content keeps the body on disk', () => {
  const HAND = 'A hand-written line above the heading.\n\n';

  async function handEdit(path: string): Promise<string> {
    const raw = await readFile(path, 'utf8');
    await writeFile(path, raw.replace('## Description', `${HAND}## Description`));
    return bodyOf(path);
  }

  async function handEditedIssue(): Promise<{ number: string; path: string; body: string }> {
    const issue = await newIssue('Intro line.\n\n## Steps to reproduce\n1. go\n\n## Expected\nworks');
    return { ...issue, body: await handEdit(issue.path) };
  }

  async function handEditedTask(): Promise<{ number: string; path: string; body: string }> {
    const number = await newTask('Do it.');
    const path = locationOf(await new LocalStore(join(dir, 'workspace')).readEntity('task', number));
    return { number, path, body: await handEdit(path) };
  }

  it('issue severity', async () => {
    const { number, path, body } = await handEditedIssue();
    await adapter.editIssueContent(number, { severity: 'high' });
    expect(await bodyOf(path)).toBe(body);
  });

  it('task assign', async () => {
    const { number, path, body } = await handEditedTask();
    await adapter.assignTask(number, { user_id: 1 });
    expect(await bodyOf(path)).toBe(body);
  });

  it('task log: the description part stays, the entry is appended', async () => {
    const { number, path, body } = await handEditedTask();
    await adapter.logWork(number, 'note', 'Looked at the failing parser.');
    const after = await bodyOf(path);
    expect(after).toContain(`${HAND}## Description\n\nDo it.`);
    expect(after.startsWith(body.trimEnd())).toBe(true);
    expect(after).toContain('Looked at the failing parser.');
  });

  it('issue linked to an intent', async () => {
    const { number, body } = await handEditedIssue();
    const intent = (await adapter.createIntent({ name: 'Goal' })) as { data: Dict };
    await adapter.linkIntentItem(intent.data.display_number as string, {
      item_type: 'issue',
      item_id: number,
    });
    const moved = await new LocalStore(join(dir, 'workspace')).readEntity('issue', number);
    expect(await bodyOf(locationOf(moved))).toBe(body);
  });
});

describe('a content change keeps text no field holds', () => {
  it('resolving an issue written by hand, with no heading or with a line above it', async () => {
    for (const replace of [
      (raw: string) => raw.replace('## Description\n\n', ''),
      (raw: string) => raw.replace('## Description', 'A note on top.\n\n## Description'),
    ]) {
      const { number, path } = await newIssue('Login crashes on Tuesdays.');
      const before = replace(await readFile(path, 'utf8'));
      await writeFile(path, before);
      await adapter.updateIssueStatus(number, { status: 'resolved', resolution: 'Fixed the calendar.' });
      const body = await bodyOf(path);
      expect(body).toContain('Login crashes on Tuesdays.');
      expect(body).toContain('Fixed the calendar.');
      if (before.includes('A note on top.')) expect(body).toContain('A note on top.\n\n## Description');
    }
  });

  it('a `## Description` line inside a work log entry does not duplicate the log', async () => {
    const number = await newTask('Do it.');
    await adapter.logWork(number, 'note', 'Copied the old text here.\n\n## Description\nfoo');
    const path = locationOf(await new LocalStore(join(dir, 'workspace')).readEntity('task', number));
    await writeFile(path, (await readFile(path, 'utf8')).replace('## Description\n\nDo it.', 'Do it.'));
    await adapter.editTaskContent(number, { description: 'Do it twice.' });
    const body = await bodyOf(path);
    expect(body.startsWith('\n## Description\n\nDo it twice.\n\n## Work Log')).toBe(true);
    expect(body.split('Copied the old text here.')).toHaveLength(2);
  });

  it('a `## Resolution` heading inside a description stays in the description', async () => {
    const text = 'Broken.\n\n## Resolution\nProposed: rewrite it.';
    const { number } = await newIssue(text);
    const open = (await adapter.getIssue(number)) as { data: Dict };
    expect(open.data).toMatchObject({ description: text, resolution: null });
    await adapter.updateIssueStatus(number, { status: 'resolved', resolution: 'Patched instead.' });
    const closed = (await adapter.getIssue(number)) as { data: Dict };
    expect(closed.data).toMatchObject({ description: text, resolution: 'Patched instead.' });
  });
});

describe('outcomes summary', () => {
  it('intent show counts the lines of an accepted outcomes list', async () => {
    const created = (await adapter.createIntent({
      name: 'Goal',
      outcome:
        '# Outcomes list\n\n1. A user can sign in. [user] ✅\n2. A user can sign out. [user]\n\n' +
        '## Source\n\nOutcomes accepted by Ada on 2026-12-01',
    })) as { data: Dict };
    const shown = (await adapter.getIntent(created.data.display_number as string)) as { data: Dict };
    expect(shown.data.outcomes_summary).toEqual({ count: 2, verified: 1, struck: 0, accepted_on: '2026-12-01' });
  });
});
