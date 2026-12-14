/**
 * Light listings: a scan that skips the bodies of tasks keeps the commands cheap at
 * thousands of tasks. What must hold: the scan has the record's fields but no bodies, a record
 * read that way can never be written back (it would blank the description), and a listing page
 * still carries the full descriptions of its rows.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocalAdapter } from '../../src/adapters/local/adapter.js';
import type { PgStore } from '../../src/adapters/postgres/pg-store.js';
import { pgAvailable } from './support.js';
import { createTeamWorkspace, type TeamWorkspace } from './team-support.js';

describe.skipIf(!pgAvailable)('PgStore: light listings', () => {
  let ws: TeamWorkspace;
  let who: { adapter: LocalAdapter; store: PgStore };
  const numbers: string[] = [];

  beforeAll(async () => {
    ws = await createTeamWorkspace(['Anna']);
    await ws.adapter(0).adapter.createArea({ name: 'Web' });
    who = ws.adapter(0);
    await who.store.open();
    for (let i = 0; i < 3; i++) {
      const created = (await who.adapter.createTask({
        title: `Light task ${i}`,
        description: `Body of task ${i}`,
        agent_instructions: `Instructions ${i}`,
      })) as any;
      numbers.push(created.data.display_number);
    }
  });
  afterAll(async () => {
    await ws?.drop();
  });

  it('a light scan has the fields but not the bodies; the full read still has them', async () => {
    const [light, full] = await who.store.transaction('read', async () => [
      await who.store.listEntities('task', { area: 'web', light: true }),
      await who.store.listEntities('task', { area: 'web' }),
    ]);
    expect(light).toHaveLength(3);
    for (const file of light) {
      expect(file.frontmatter.title).toMatch(/^Light task/);
      expect(file.frontmatter.status).toBeTruthy();
      expect(file.content.description).toBeNull();
      expect(file.frontmatter.agent_instructions ?? null).toBeNull();
    }
    expect(full.map((file) => file.content.description).sort()).toEqual(['Body of task 0', 'Body of task 1', 'Body of task 2']);
  });

  it('writing a light record back is refused, and nothing is blanked', async () => {
    await expect(
      who.store.transaction('write', async () => {
        const [file] = await who.store.listEntities('task', { area: 'web', light: true });
        file!.frontmatter.priority = 'high';
        await who.store.writeEntity(file!);
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining('light listing') });
    const kept = (await who.adapter.getTask(numbers[0]!)) as any;
    expect(kept.data.task.description).toBe('Body of task 0');
    expect(kept.data.task.priority).not.toBe('high');
  });

  it('`numbers` narrows a listing to those tasks', async () => {
    const some = await who.store.transaction('read', () =>
      who.store.listEntities('task', { numbers: [numbers[2]!, numbers[0]!] }),
    );
    expect(some.map((file) => file.frontmatter.task_number).sort()).toEqual([numbers[0], numbers[2]].sort());
  });

  it('a listing page carries the description of every row of the page (and the next page its own)', async () => {
    const first = (await who.adapter.getTasks({ status: 'all', limit: 2 })) as any;
    expect(first.data).toHaveLength(2);
    for (const row of first.data) expect(row.description).toMatch(/^Body of task \d$/);
    const second = (await who.adapter.getTasks({ status: 'all', limit: 2, cursor: first.meta.next_cursor })) as any;
    expect(second.data).toHaveLength(1);
    expect(second.data[0].description).toMatch(/^Body of task \d$/);
  });

  it('auto-pick writes the picked task with its body intact', async () => {
    const started = (await who.adapter.startTask()) as any;
    expect(started.data.task.status).toBe('in_progress');
    const shown = (await who.adapter.getTask(started.data.task.display_number)) as any;
    expect(shown.data.task.description).toMatch(/^Body of task \d$/);
    expect(shown.data.task.agent_instructions).toMatch(/^Instructions \d$/);
  });
});
