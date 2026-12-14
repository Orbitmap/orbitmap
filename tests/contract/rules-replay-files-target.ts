/**
 * The files replay target: a fresh scaffolded files workspace (`local-harness.ts`) seen only
 * through the storage-neutral surface the replay driver uses.
 */
import { filesIdentity } from '../../src/adapters/local/identity.js';
import { createLocalWorkspace, destroyLocalWorkspace } from './local-harness.js';
import type { ReplayTarget } from './rules-replay-store.js';

export const filesTarget: ReplayTarget = {
  name: 'files',
  async open() {
    const identity = filesIdentity();
    const ws = await createLocalWorkspace({ identity });
    return {
      adapter: ws.adapter,
      store: ws.store,
      // The very object the adapter runs with: one source of truth for the actor.
      identity,
      close: () => destroyLocalWorkspace(ws),
    };
  },
};
