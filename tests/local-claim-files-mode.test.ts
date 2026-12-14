/**
 * Files mode has ONE identity, so the team claim rules (TASK_NOT_OWNED, REASSIGN_CONFIRMATION_REQUIRED,
 * ambiguous person refs) never fire there. Pinned next to the Postgres tests
 * (tests/pg/pg-people-claims.test.ts) that prove the same operations refuse for a colleague.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createLocalWorkspace,
  destroyLocalWorkspace,
  type LocalWorkspace,
} from './contract/local-harness.js';

type Dict = Record<string, any>;

describe('files mode: nothing is ever "someone else’s"', () => {
  let ws: LocalWorkspace;
  beforeEach(async () => {
    ws = await createLocalWorkspace();
  });
  afterEach(async () => {
    await destroyLocalWorkspace(ws);
  });

  it('every guarded operation works on a task assigned to the user, with or without confirm', async () => {
    const created = (await ws.adapter.createTask({ title: 'Mine' })) as Dict;
    const TS = created.data.display_number as string;
    await ws.adapter.assignTask(TS, { user_id: 1 });
    await ws.adapter.assignTask(TS, { user_id: 1 }, { confirmReassign: true });
    await ws.adapter.assignItem('task', TS, { user_id: 1 }, { confirmReassign: true });
    await ws.adapter.editTaskContent(TS, { title: 'Still mine' } as never);
    await ws.adapter.createSubtasks(TS, [{ title: 'Piece' }]);
    await ws.adapter.startTask(TS);
    await ws.adapter.startTask(TS, { confirmReassign: true });
    await ws.adapter.updateTaskStatus(TS, 'in_review');
    const shown = (await ws.adapter.getTask(TS)) as Dict;
    expect(shown.data.task.title).toBe('Still mine');
    // no takeover note: the flag is a no-op without another holder
    expect(shown.data.logs.some((l: Dict) => l.metadata?.confirmed_reassign)).toBe(false);
  });

  it('auto-pick with nothing startable is the empty answer, never a 409', async () => {
    const answer = (await ws.adapter.startTask()) as Dict;
    expect(answer.data).toBeNull();
  });

  it('a bare 6-character code is not an entity reference (the Postgres store answers alike)', async () => {
    const created = (await ws.adapter.createTask({ title: 'Findable' })) as Dict;
    const number = created.data.display_number as string;
    expect(await ws.store.findEntity(number)).toBeDefined();
    expect(await ws.store.findEntity(number.slice(3))).toBeUndefined();
  });
});
