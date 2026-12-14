/**
 * `create` reports the links the SERVER made, not the ones we asked for (contract 10.16.0).
 *
 * This is the same principle `source_issue_linked` already established, extended to the
 * three links a task can acquire without the caller naming any of them: an intent lends its
 * orbit, a parent task lends its intent, mission and orbit. Printing only what the flags
 * said would claim links that may not exist and hide the ones that do.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { createCommand } from '../src/commands/create.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';
const UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';

let fetchSpy: ReturnType<typeof vi.spyOn>;

/** Everything printed to stdout, joined — the command builds one multi-line message. */
function printed(): string {
  return vi
    .mocked(console.log)
    .mock.calls.map((c) => String(c[0]))
    .join('\n');
}

function respondWith(linked: unknown): void {
  fetchSpy.mockImplementation((async () =>
    new Response(
      JSON.stringify({
        data: {
          task_id: UUID,
          area_id: 'area-1',
          title: 'New task',
          status: 'backlog',
          priority: 'medium',
          task_number: 'fff777',
          display_number: 'TS-fff777',
          agent_id: null,
          created: true,
          linked,
          source_issue_linked: false,
          source_issue_number: null,
        },
      }),
      { status: 201, headers: { 'content-type': 'application/json' } },
    )) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});

  fetchSpy = vi.spyOn(globalThis, 'fetch');
  respondWith({ intent: null, mission: null, orbit: null });

  vi.mocked(createAdapter).mockImplementation(
    async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('create reports what the server linked', () => {
  it('names a requested intent without labelling it inherited', () => {
    respondWith({
      intent: { id: UUID, number: 'IN-aaa222', name: 'Trustworthy answers', source: 'requested' },
      mission: null,
      orbit: null,
    });

    return createCommand('New task', { json: false, intent: 'IN-aaa222' }).then(() => {
      const out = printed();
      expect(out).toContain('Under intent IN-aaa222 Trustworthy answers');
      expect(out).not.toContain('inherited');
    });
  });

  it('says where an inherited orbit came from', async () => {
    respondWith({
      intent: { id: UUID, number: 'IN-aaa222', name: 'Trustworthy answers', source: 'requested' },
      mission: null,
      orbit: { id: UUID, slug: 'platform-health', name: 'Platform health', source: 'inherited_from_intent' },
    });

    await createCommand('New task', { json: false, intent: 'IN-aaa222' });

    // The caller never typed an orbit. Without this line the attachment is invisible
    // until something downstream disagrees about which orbit the work belongs to.
    expect(printed()).toContain('Under orbit platform-health Platform health — inherited from intent');
  });

  it('reports all three when a parent lends them', async () => {
    respondWith({
      intent: { id: UUID, number: 'IN-aaa222', name: 'Trustworthy answers', source: 'inherited_from_parent' },
      mission: { id: UUID, number: 'MS-ccc444', name: 'Go public', source: 'inherited_from_parent' },
      orbit: { id: UUID, slug: 'platform-health', name: 'Platform health', source: 'inherited_from_parent' },
    });

    await createCommand('New task', { json: false, partOf: 'TS-abc123' });

    const out = printed();
    expect(out).toContain('Under intent IN-aaa222 Trustworthy answers — inherited from parent');
    expect(out).toContain('Under mission MS-ccc444 Go public — inherited from parent');
    expect(out).toContain('Under orbit platform-health Platform health — inherited from parent');
  });

  it('says nothing about links when there are none', async () => {
    await createCommand('New task', { json: false });

    expect(printed()).not.toContain('Under ');
  });

  it('survives a server that does not send the block at all', async () => {
    // An older provider, or local mode. The command must not print "Under undefined".
    respondWith(undefined);

    await createCommand('New task', { json: false });

    expect(process.exitCode).toBeUndefined();
    expect(printed()).not.toContain('Under ');
  });
});
