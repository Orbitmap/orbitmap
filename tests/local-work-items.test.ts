import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { OrbitMapAPIError } from '../src/errors.js';

const AREA_SLUG = 'my-app';
const FIXTURES = join(process.cwd(), 'tests', 'contract', 'fixtures');

let dir: string;
let workspacePath: string;
let store: LocalStore;
let adapter: LocalAdapter;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orbitmap-work-items-'));
  workspacePath = join(dir, 'workspace');
  store = new LocalStore(workspacePath);
  await store.scaffold({
    name: 'My Orbit',
    slug: 'my-orbit',
    area: { name: 'My App', slug: AREA_SLUG },
  });
  adapter = new LocalAdapter({ workspacePath, area: AREA_SLUG });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ── Helpers ─────────────────────────────────────────────────────────────────

type Dict = Record<string, unknown>;

interface Envelope<T> {
  data: T;
  meta?: { count: number };
}

async function fixtureKeys(name: string, path: 'data' | 'data.0'): Promise<string[]> {
  const raw = JSON.parse(await readFile(join(FIXTURES, `${name}.json`), 'utf8')) as Dict;
  const data = raw.data;
  const node = path === 'data' ? data : (data as Dict[])[0];
  return Object.keys(node as Dict).sort();
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function bodyOf(path: string): Promise<string> {
  const raw = await readFile(path, 'utf8');
  return raw.slice(raw.indexOf('\n---\n', 4) + 5);
}

/**
 * Drop the workspace's own `default_area` pin so that "no area context" is
 * actually reachable — with a pin, an unscoped adapter always resolves to it.
 */
async function unpinDefaultArea(): Promise<void> {
  const workspace = await store.readWorkspace();
  delete workspace.default_area;
  await store.writeWorkspace(workspace);
}

async function expectApiError(
  run: () => Promise<unknown>,
  code: string,
): Promise<OrbitMapAPIError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OrbitMapAPIError);
  expect((caught as OrbitMapAPIError).code).toBe(code);
  return caught as OrbitMapAPIError;
}

/**
 * Entity codes are random and creates within one second share a `created_at`, so tests that
 * check list order write distinct, increasing timestamps (oldest = first argument) first.
 */
async function spreadCreatedAt(
  kind: 'issue' | 'idea' | 'vibe',
  numbers: string[],
  area?: string,
): Promise<void> {
  for (const [index, number] of numbers.entries()) {
    const file = await store.readEntity(kind, number, area ? { area } : undefined);
    file.frontmatter.created_at = `2026-01-01T00:00:0${index}Z`;
    await store.writeEntity(file);
  }
}

async function registerIssue(
  title: string,
  extra: Dict = {},
  target: LocalAdapter = adapter,
): Promise<Dict> {
  const response = (await target.registerIssue({
    title,
    description: `${title} description.`,
    ...extra,
  })) as Envelope<Dict>;
  return response.data;
}

// ── Issues ──────────────────────────────────────────────────────────────────

describe('issues', () => {
  it('files an issue created with area context in inbox/ with that area as a field', async () => {
    const issue = await registerIssue('Broken login', { severity: 'critical' });

    const number = issue.display_number as string;
    expect(number).toMatch(/^IS-[a-hj-km-np-z2-9]{6}$/);
    expect(issue.issue_number).toBe(number.slice(3));
    expect(issue.severity).toBe('critical');
    expect(issue.status).toBe('open');
    expect(issue.created).toBe(true);
    expect(Object.keys(issue).sort()).toEqual(await fixtureKeys('issue-create', 'data'));

    const inboxPath = join(workspacePath, 'inbox', 'issues', `${number}.md`);
    expect(await exists(inboxPath)).toBe(true);
    expect((await store.readEntity('issue', number)).frontmatter.area).toBe(AREA_SLUG);
    expect(await bodyOf(inboxPath)).toContain('## Description');
  });

  it('files an issue created without area context in inbox/ with no area', async () => {
    // Two areas, no pinned default and no explicit area → no area context at all.
    await store.scaffoldArea({ name: 'Other App', slug: 'other-app' });
    await unpinDefaultArea();
    const noArea = new LocalAdapter({ workspacePath });

    const issue = await registerIssue('Workspace-level problem', {}, noArea);

    const number = issue.display_number as string;
    expect(number).toMatch(/^IS-[a-hj-km-np-z2-9]{6}$/);
    expect(await exists(join(workspacePath, 'inbox', 'issues', `${number}.md`))).toBe(true);
    expect((await store.readEntity('issue', number)).frontmatter.area).toBeNull();
  });

  it('filters the list by status, severity and limit', async () => {
    const alpha = await registerIssue('Alpha', { severity: 'high' });
    const beta = await registerIssue('Beta', { severity: 'medium' });
    const gamma = await registerIssue('Gamma', { severity: 'high' });
    const numbers = [alpha, beta, gamma].map((issue) => issue.display_number as string);
    await spreadCreatedAt('issue', numbers, AREA_SLUG);
    await adapter.updateIssueStatus(numbers[1]!, { status: 'investigating' });

    const all = (await adapter.listIssues()) as Envelope<Dict[]>;
    expect(all.meta?.count).toBe(3);
    expect(Object.keys(all.data[0]).sort()).toEqual(
      await fixtureKeys('issues-list', 'data.0'),
    );
    // Newest first.
    expect(all.data.map((item) => item.display_number)).toEqual([...numbers].reverse());

    const open = (await adapter.listIssues({ status: 'open' })) as Envelope<Dict[]>;
    expect(open.data.map((item) => item.title)).toEqual(['Gamma', 'Alpha']);

    const high = (await adapter.listIssues({ severity: 'high' })) as Envelope<Dict[]>;
    expect(high.meta?.count).toBe(2);

    const limited = (await adapter.listIssues({ limit: '1' })) as Envelope<Dict[]>;
    expect(limited.data).toHaveLength(1);
    expect(limited.meta?.count).toBe(1);
  });

  it('lists workspace-level issues alongside the area ones', async () => {
    await store.scaffoldArea({ name: 'Other App', slug: 'other-app' });
    const noArea = new LocalAdapter({ workspacePath });
    await registerIssue('Workspace issue', {}, noArea);
    await registerIssue('Area issue');

    const listed = (await adapter.listIssues()) as Envelope<Dict[]>;
    expect(listed.data.map((item) => item.title).sort()).toEqual([
      'Area issue',
      'Workspace issue',
    ]);
  });

  it('shows an issue by number and by uuid', async () => {
    const created = await registerIssue('Detailed issue', { severity: 'critical' });

    const byNumber = (await adapter.getIssue(String(created.issue_number))) as Envelope<Dict>;
    expect(Object.keys(byNumber.data).sort()).toEqual(
      await fixtureKeys('issue-show', 'data'),
    );
    expect(byNumber.data.title).toBe('Detailed issue');
    expect(byNumber.data.description).toBe('Detailed issue description.');
    expect(byNumber.data.resolution).toBeNull();
    expect(byNumber.data.reported_by).toEqual({
      type: 'agent',
      id: 'local-agent',
      name: expect.any(String),
    });
    expect(byNumber.data.area_id).toEqual(expect.any(String));

    const byId = (await adapter.getIssue(String(created.id))) as Envelope<Dict>;
    expect(byId.data.id).toBe(created.id);

    const byDisplay = (await adapter.getIssue(String(created.display_number))) as Envelope<Dict>;
    expect(byDisplay.data.display_number).toBe(created.display_number);

    await expectApiError(() => adapter.getIssue('IS-999999'), 'NOT_FOUND');
  });

  it('starts with delivery_status null and no work log entries (API 10.12.0)', async () => {
    const fresh = await registerIssue('Fresh issue');
    const shown = (await adapter.getIssue(fresh.display_number as string)) as Envelope<Dict>;
    expect(shown.data.delivery_status).toBeNull();
    expect(shown.data.work_logs).toEqual([]);
  });

  it('edits title, description and severity, and refuses when nothing is given', async () => {
    const original = await registerIssue('Original title', { severity: 'low' });
    const number = original.display_number as string;

    const edited = (await adapter.editIssueContent(number, {
      title: 'Issue After Edit',
      description: 'Root cause understood: the cache is stale after a rename.',
      severity: 'high',
    })) as Envelope<Dict>;

    expect(edited.data).toEqual({
      issue_id: expect.any(String),
      display_number: number,
      title: 'Issue After Edit',
      description: 'Root cause understood: the cache is stale after a rename.',
      severity: 'high',
      updated: true,
    });

    const shown = (await adapter.getIssue(number)) as Envelope<Dict>;
    expect(shown.data.title).toBe('Issue After Edit');
    expect(shown.data.severity).toBe('high');
    expect(shown.data.description).toBe(
      'Root cause understood: the cache is stale after a rename.',
    );

    await expectApiError(
      () => adapter.editIssueContent(number, {}),
      'VALIDATION_ERROR',
    );
  });

  it('accepts delivery_status alongside status, cloud/local contract identical', async () => {
    const leak = await registerIssue('Fix the leak');
    const number = leak.display_number as string;

    const resolved = (await adapter.updateIssueStatus(number, {
      status: 'resolved',
      resolution: 'Patched.',
      delivery_status: 'on_branch',
    })) as Envelope<Dict>;
    expect(resolved.data.delivery_status).toBe('on_branch');

    const shown = (await adapter.getIssue(number)) as Envelope<Dict>;
    expect(shown.data.delivery_status).toBe('on_branch');

    // A delivery-only move on an already-resolved issue — same call shape the server
    // treats as an independent field update, not a transition.
    const merged = (await adapter.updateIssueStatus(number, {
      status: 'resolved',
      delivery_status: 'merged',
    })) as Envelope<Dict>;
    expect(merged.data.delivery_status).toBe('merged');
  });

  it('updates the status and rejects an invalid one', async () => {
    const flaky = await registerIssue('Flaky test');
    const number = flaky.display_number as string;

    const investigating = (await adapter.updateIssueStatus(number, {
      status: 'investigating',
    })) as Envelope<Dict>;
    expect(investigating.data.status).toBe('investigating');
    expect(investigating.data.updated).toBe(true);
    expect(investigating.data.display_number).toBe(number);

    const backlog = (await adapter.updateIssueStatus(number.slice(3), {
      status: 'backlog',
    })) as Envelope<Dict>;
    expect(backlog.data.status).toBe('backlog');

    const error = await expectApiError(
      () => adapter.updateIssueStatus(number, { status: 'nope' }),
      'VALIDATION_ERROR',
    );
    expect(error.message).toBe('The selected status is invalid.');

    const unchanged = (await adapter.getIssue(number)) as Envelope<Dict>;
    expect(unchanged.data.status).toBe('backlog');
  });

  it('resolves an issue with a task link and a resolution section', async () => {
    const race = await registerIssue('Race condition');
    const number = race.display_number as string;
    const task = (await adapter.createTask({ title: 'Fix the race' })) as Envelope<Dict>;

    // `issue resolve` rides on the status route — the API has no `/issues/{id}/resolve`.
    const resolved = (await adapter.updateIssueStatus(number.slice(3), {
      status: 'resolved',
      resolution: 'Serialised the writes behind the store lock.',
      resolved_task_id: String(task.data.display_number),
    })) as Envelope<Dict>;

    expect(resolved.data.status).toBe('resolved');
    expect(resolved.data.updated).toBe(true);
    expect(resolved.data.resolution).toBe(
      'Serialised the writes behind the store lock.',
    );
    expect(resolved.data.resolved_task).toBe(task.data.display_number);

    const detail = (await adapter.getIssue(number)) as Envelope<Dict>;
    expect(detail.data.resolution).toBe('Serialised the writes behind the store lock.');
    expect(detail.data.resolved_task).toBe(task.data.display_number);
    expect(detail.data.resolved_by).toEqual({
      type: 'agent',
      id: 'local-agent',
      name: expect.any(String),
    });
    expect(detail.data.description).toBe('Race condition description.');

    const body = await bodyOf(join(workspacePath, 'inbox', 'issues', `${number}.md`));
    expect(body).toContain('## Resolution');
    expect(body).toContain('Serialised the writes behind the store lock.');

    await expectApiError(
      () =>
        adapter.updateIssueStatus(number, {
          status: 'resolved',
          resolved_task_id: 'TS-zzzzzz',
        }),
      'VALIDATION_ERROR',
    );
  });

  it('rejects an unknown intent reference', async () => {
    await expectApiError(
      () =>
        adapter.registerIssue({
          title: 'Dangling intent',
          description: 'x',
          intent_id: 'IN-zzzzzz',
        }),
      'VALIDATION_ERROR',
    );
  });

  // The server validates `intent_id` and `related_task_id` on POST /issues as
  // EntityRef (uuid, display number or bare code) — the local adapter resolves the same
  // three forms.
  it('accepts the intent reference as uuid, display number and bare code', async () => {
    const intent = (await adapter.createIntent({ name: 'Auth rework' })) as Envelope<Dict>;

    const byUuid = await registerIssue('By uuid', { intent_id: String(intent.data.id) });
    const intentNumber = String(intent.data.display_number);
    expect(byUuid.intent_id).toBe(intentNumber);

    const byNumber = await registerIssue('By display number', { intent_id: intentNumber });
    expect(byNumber.intent_id).toBe(intentNumber);

    const byCode = await registerIssue('By bare code', { intent_id: intentNumber.slice(3) });
    expect(byCode.intent_id).toBe(intentNumber);

    await expectApiError(
      () =>
        adapter.registerIssue({
          title: 'Dangling intent',
          description: 'x',
          intent_id: '019cc8a1-621b-71fa-ad96-75eb06a7aa9a',
        }),
      'VALIDATION_ERROR',
    );
  });

  it('accepts the related task reference as uuid, display number and bare code', async () => {
    const task = (await adapter.createTask({ title: 'Fix the race' })) as Envelope<Dict>;

    for (const ref of [
      String(task.data.task_id),
      String(task.data.display_number),
      String(task.data.task_number),
    ]) {
      const issue = await registerIssue(`Linked via ${ref}`, { related_task_id: ref });
      const shown = (await adapter.getIssue(String(issue.display_number))) as Envelope<Dict>;
      expect(shown.data.related_task, ref).toBe(task.data.display_number);
    }
  });
});

// ── Ideas ───────────────────────────────────────────────────────────────────

describe('ideas', () => {
  it('creates an idea at workspace level', async () => {
    const response = (await adapter.createIdea({
      content: 'Ship a local mode.',
      title: 'Local mode',
      priority: 'high',
    })) as Envelope<Dict>;

    expect(Object.keys(response.data).sort()).toEqual(
      await fixtureKeys('idea-create', 'data'),
    );
    const number = String(response.data.display_number);
    expect(number).toMatch(/^ID-[a-hj-km-np-z2-9]{6}$/);
    expect(response.data).toMatchObject({
      idea_number: number.slice(3),
      title: 'Local mode',
      status: 'pending',
      priority: 'high',
      created: true,
    });

    expect(await exists(join(workspacePath, 'ideas', `${number}.md`))).toBe(true);
  });

  it('lists and filters ideas', async () => {
    const one = (await adapter.createIdea({ content: 'One', priority: 'low' })) as Envelope<Dict>;
    const two = (await adapter.createIdea({ content: 'Two', priority: 'high' })) as Envelope<Dict>;
    const twoNumber = String(two.data.display_number);
    await spreadCreatedAt('idea', [String(one.data.display_number), twoNumber]);
    await adapter.updateIdeaStatus(twoNumber.slice(3), { status: 'accepted' });

    const listed = (await adapter.listIdeas()) as Envelope<Dict[]>;
    expect(listed.meta?.count).toBe(2);
    expect(Object.keys(listed.data[0]).sort()).toEqual(
      await fixtureKeys('ideas-list', 'data.0'),
    );
    expect(listed.data[0].display_number).toBe(twoNumber);
    expect(listed.data[0].content).toBe('Two');
    expect(listed.data[0].created_by).toEqual({
      type: 'agent',
      id: 'local-agent',
      name: expect.any(String),
    });

    const pending = (await adapter.listIdeas({ status: 'pending' })) as Envelope<Dict[]>;
    expect(pending.data.map((item) => item.content)).toEqual(['One']);

    const high = (await adapter.listIdeas({ priority: 'high' })) as Envelope<Dict[]>;
    expect(high.meta?.count).toBe(1);

    const limited = (await adapter.listIdeas({ limit: '1' })) as Envelope<Dict[]>;
    expect(limited.data).toHaveLength(1);
  });

  it('shows an idea by number and by uuid', async () => {
    const created = (await adapter.createIdea({
      content: 'Promote ideas to tasks.',
    })) as Envelope<Dict>;

    const byNumber = (await adapter.getIdea(String(created.data.idea_number))) as Envelope<Dict>;
    expect(byNumber.data.content).toBe('Promote ideas to tasks.');
    expect(byNumber.data.title).toBeNull();
    expect(byNumber.data.priority).toBe('medium');
    expect(Object.keys(byNumber.data).sort()).toEqual(
      await fixtureKeys('ideas-list', 'data.0'),
    );

    const byId = (await adapter.getIdea(String(created.data.id))) as Envelope<Dict>;
    expect(byId.data.display_number).toBe(created.data.display_number);

    await expectApiError(() => adapter.getIdea('ID-zzzzzz'), 'NOT_FOUND');
  });

  it('moves an idea through used and rejected, and rejects invalid statuses', async () => {
    const usedIdea = (await adapter.createIdea({ content: 'Used idea.' })) as Envelope<Dict>;
    const rejectedIdea = (await adapter.createIdea({ content: 'Rejected idea.' })) as Envelope<Dict>;
    const usedNumber = String(usedIdea.data.display_number);

    const used = (await adapter.updateIdeaStatus(usedNumber, {
      status: 'used',
    })) as Envelope<Dict>;
    expect(used.data).toMatchObject({
      display_number: usedNumber,
      idea_number: usedNumber.slice(3),
      status: 'used',
      updated: true,
    });

    const rejected = (await adapter.updateIdeaStatus(String(rejectedIdea.data.idea_number), {
      status: 'rejected',
    })) as Envelope<Dict>;
    expect(rejected.data.status).toBe('rejected');

    await expectApiError(
      () => adapter.updateIdeaStatus(usedNumber, { status: 'archived' }),
      'VALIDATION_ERROR',
    );
  });
});

// ── Vibes ───────────────────────────────────────────────────────────────────

describe('vibes', () => {
  it('logs a vibe in the area, with and without a task link', async () => {
    const plain = (await adapter.logVibe({
      content: 'Poked at the parser.',
      type: 'exploration',
    })) as Envelope<Dict>;

    const number = String(plain.data.display_number);
    expect(number).toMatch(/^VB-[a-hj-km-np-z2-9]{6}$/);
    expect(plain.data).toMatchObject({
      vibe_number: number.slice(3),
      type: 'exploration',
      logged: true,
    });
    expect(await exists(join(workspacePath, 'vibes', `${number}.md`))).toBe(true);
    expect((await store.readEntity('vibe', number)).frontmatter.area).toBe(AREA_SLUG);

    const task = (await adapter.createTask({ title: 'Parser work' })) as Envelope<Dict>;
    const linked = (await adapter.logVibe({
      content: 'Found the off-by-one.',
      type: 'discovery',
      title: 'Off-by-one',
      task_id: String(task.data.display_number),
    })) as Envelope<Dict>;

    const detail = (await adapter.getVibe(String(linked.data.id))) as Envelope<Dict>;
    expect(detail.data.task).toBe(task.data.display_number);
    expect(detail.data.title).toBe('Off-by-one');

    await expectApiError(
      () => adapter.logVibe({ content: 'x', type: 'rambling' }),
      'VALIDATION_ERROR',
    );
    await expectApiError(
      () => adapter.logVibe({ content: 'x', type: 'note', task_id: 'TS-zzzzzz' }),
      'VALIDATION_ERROR',
    );
  });

  it('lists vibes by type with a limit', async () => {
    const vibes = [
      await adapter.logVibe({ content: 'First', type: 'note', title: 'Alpha Vibe' }),
      await adapter.logVibe({ content: 'Second', type: 'fix' }),
      await adapter.logVibe({ content: 'Third', type: 'note' }),
    ] as Envelope<Dict>[];
    const vibeNumbers = vibes.map((vibe) => String(vibe.data.display_number));
    await spreadCreatedAt('vibe', vibeNumbers, AREA_SLUG);

    const all = (await adapter.listVibes()) as Envelope<Dict[]>;
    expect(all.meta?.count).toBe(3);
    expect(Object.keys(all.data[0]).sort()).toEqual(
      await fixtureKeys('vibes-list', 'data.0'),
    );
    expect(all.data[0].display_number).toBe(vibeNumbers[2]);
    expect(all.data[0].task_id).toBeNull();
    expect(all.data[0].area_id).toEqual(expect.any(String));

    const notes = (await adapter.listVibes({ type: 'note' })) as Envelope<Dict[]>;
    expect(notes.data.map((item) => item.content)).toEqual(['Third', 'First']);

    const limited = (await adapter.listVibes({ type: 'note', limit: '1' })) as Envelope<
      Dict[]
    >;
    expect(limited.data).toHaveLength(1);
    expect(limited.meta?.count).toBe(1);
  });

  it('shows a vibe by number and uuid', async () => {
    const created = (await adapter.logVibe({
      content: 'A vibe with full detail.',
      type: 'decision',
      title: 'Detailed Vibe',
    })) as Envelope<Dict>;

    const byNumber = (await adapter.getVibe(String(created.data.display_number))) as Envelope<Dict>;
    expect(Object.keys(byNumber.data).sort()).toEqual(
      await fixtureKeys('vibe-show', 'data'),
    );
    expect(byNumber.data).toMatchObject({
      type: 'decision',
      title: 'Detailed Vibe',
      content: 'A vibe with full detail.',
      task: null,
    });
    expect(byNumber.data.author).toEqual({
      type: 'agent',
      id: 'local-agent',
      name: expect.any(String),
    });
    expect(byNumber.data.metadata).toEqual([]);

    const byId = (await adapter.getVibe(String(created.data.id))) as Envelope<Dict>;
    expect(byId.data.vibe_number).toBe(String(created.data.display_number).slice(3));

    await expectApiError(() => adapter.getVibe('VB-zzzzzz'), 'NOT_FOUND');
  });

  it('updates a vibe', async () => {
    const initial = (await adapter.logVibe({ content: 'Initial', type: 'note' })) as Envelope<Dict>;
    const number = String(initial.data.display_number);

    const updated = (await adapter.updateVibe(number, {
      type: 'decision',
      title: 'Chose webhooks',
      content: 'Webhooks over polling.',
      metadata: { adr: 3 },
    })) as Envelope<Dict>;

    expect(updated.data).toMatchObject({
      display_number: number,
      type: 'decision',
      updated: true,
    });

    const detail = (await adapter.getVibe(number)) as Envelope<Dict>;
    expect(detail.data).toMatchObject({
      type: 'decision',
      title: 'Chose webhooks',
      content: 'Webhooks over polling.',
    });
    expect(detail.data.metadata).toEqual({ adr: 3 });

    await expectApiError(
      () => adapter.updateVibe(number, {}),
      'VALIDATION_ERROR',
    );
    await expectApiError(
      () => adapter.updateVibe(number, { type: 'bad' }),
      'VALIDATION_ERROR',
    );
  });

  it('requires an area context', async () => {
    await store.scaffoldArea({ name: 'Other App', slug: 'other-app' });
    await unpinDefaultArea();
    const noArea = new LocalAdapter({ workspacePath });

    await expectApiError(
      () => noArea.logVibe({ content: 'x', type: 'note' }),
      'AREA_CONTEXT_REQUIRED',
    );
  });
});
