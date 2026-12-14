/**
 * Object references travel VERBATIM to the wire.
 *
 * The Agent API resolves object references in a request BODY itself: `POST /tasks`
 * and `PATCH /tasks/{id}/assign` validate only the shape of their reference fields and
 * resolve uuid / display number / bare code / slug server-side, answering a 404 that NAMES the object (INTENT_NOT_FOUND, ORBIT_NOT_FOUND,
 * ISSUE_NOT_FOUND, AGENT_NOT_FOUND) when the reference is unknown.
 *
 * The consumer's job is therefore to do NOTHING: no client-side uuid pre-validation, no
 * intentId()/orbitId()/issueId() resolver helpers. Duplicating the server's lookup would
 * cost a round trip and drift from it the moment the server learns a new reference form.
 * `taskId()` in `adapters/cloud.ts` stays the single exception, and only because the task
 * PATH parameters genuinely still need `/tasks/by-number/{n}` (see `id-resolve.ts`).
 *
 * So these tests assert byte-for-byte identity between the flag value and the JSON body
 * field — the property that both "stop validating client-side" and "never translate
 * client-side" reduce to, and the one that regresses silently if someone adds a helper.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { createCommand } from '../src/commands/create.js';
import { intentLinkCommand, intentUnlinkCommand } from '../src/commands/intent.js';
import { missionLinkCommand, missionUnlinkCommand } from '../src/commands/mission.js';
import { issueRegisterCommand } from '../src/commands/issues.js';
import { intentUpdateCommand } from '../src/commands/intent.js';
import { vibeDeleteCommand } from '../src/commands/vibes.js';
import { docMetaCommand } from '../src/commands/doc-meta.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';
const UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';

let fetchSpy: ReturnType<typeof vi.spyOn>;

/** The parsed JSON body of the n-th request, for asserting on what actually went out. */
function body(index = 0): Record<string, unknown> {
  const init = fetchSpy.mock.calls[index]?.[1] as { body?: string } | undefined;
  return JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
}

function paths(): string[] {
  return fetchSpy.mock.calls.map((call) => String(call[0]).replace(API_URL, ''));
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});

  fetchSpy = vi.spyOn(globalThis, 'fetch');
  fetchSpy.mockImplementation((async () =>
    new Response(
      JSON.stringify({
        data: {
          id: UUID,
          task_id: UUID,
          area_id: 'area-1',
          title: 'New task',
          status: 'todo',
          priority: 'medium',
          task_number: 'fff777',
          display_number: 'TS-fff777',
          agent_id: null,
          created: true,
          source_issue_linked: false,
          source_issue_number: null,
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as never);

  vi.mocked(createAdapter).mockImplementation(
    async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('create forwards every object reference unmodified', () => {
  // Each row is one flag, the body field it fills, and the reference forms the server
  // resolves for it. The bare code is included on purpose: it is what `isObjectNumber()`
  // matches, so a client-side resolver would rewrite it and fail here.
  const CASES: Array<[string, string, string[]]> = [
    ['intent', 'intent_id', [UUID, 'IN-aaa222', 'aaa222']],
    ['mission', 'mission_id', [UUID, 'MS-ccc444', 'ccc444']],
    ['orbit', 'orbit_id', [UUID, 'platform-health', 'aaa222']],
    ['fromIssue', 'source_issue_id', [UUID, 'IS-bbb333', 'bbb333']],
    ['agentId', 'agent_id', [UUID, 'alan-1', 'aaa222']],
  ];

  it.each(CASES)('--%s → %s', async (flag, field, refs) => {
    for (const ref of refs) {
      vi.clearAllMocks();
      await createCommand('New task', { json: true, [flag]: ref });

      expect(process.exitCode, `--${flag} ${ref}`).toBeUndefined();
      // One request: resolving anything client-side would show up as a second.
      expect(paths(), `--${flag} ${ref}`).toEqual(['/tasks']);
      expect(body()[field], `--${flag} ${ref}`).toBe(ref);
    }
  });

  it('sends all four references together, each untouched', async () => {
    await createCommand('New task', {
      json: true,
      intent: 'IN-aaa222',
      orbit: 'platform-health',
      fromIssue: 'IS-bbb333',
      agentId: 'alan-1',
    });

    expect(paths()).toEqual(['/tasks']);
    expect(body()).toMatchObject({
      intent_id: 'IN-aaa222',
      orbit_id: 'platform-health',
      source_issue_id: 'IS-bbb333',
      agent_id: 'alan-1',
    });
  });

  it('leaves the reference fields out entirely when the flags are absent', async () => {
    await createCommand('New task', { json: true });

    const sent = body();
    for (const field of ['intent_id', 'mission_id', 'orbit_id', 'source_issue_id', 'agent_id']) {
      // Absent, not `null`: an explicit `orbit_id: null` SUPPRESSES the intent→task orbit
      // copy server-side (`! $request->has('orbit_id')`), so sending one would silently
      // change what `create --intent IN-x` produces.
      expect(sent, field).not.toHaveProperty(field);
    }
  });
});

describe('create rejects --intent with --mission before any request', () => {
  // Mirrors the server rule: intent_id and mission_id are mutually
  // exclusive on POST /tasks (a task under an intent reaches the mission through the
  // intent). The CLI answers the same VALIDATION_ERROR/422 envelope client-side, and
  // the write-target prompt must not fire either — the call dies before any I/O.

  it('sends nothing and exits non-zero in --json mode, with the server error envelope', async () => {
    await createCommand('New task', {
      json: true,
      intent: 'IN-aaa222',
      mission: 'MS-ccc444',
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    const err = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
    const parsed = JSON.parse(err) as { error: { code: string; status: number; message: string } };
    expect(parsed.error.code).toBe('VALIDATION_ERROR');
    expect(parsed.error.status).toBe(422);
    expect(parsed.error.message).toContain('mutually exclusive');
  });

  it('sends nothing and prints the friendly message in text mode', async () => {
    await createCommand('New task', {
      json: false,
      intent: 'IN-aaa222',
      mission: 'MS-ccc444',
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    const err = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('--intent and --mission are mutually exclusive');
  });
});

describe('create reports the issue link from the server answer, not from the flag', () => {
  /** Re-point the fetch mock at a create response with the given link fields. */
  function respondWith(extra: Record<string, unknown>): void {
    fetchSpy.mockImplementation((async () =>
      new Response(
        JSON.stringify({
          data: {
            task_id: UUID,
            area_id: 'area-1',
            title: 'New task',
            status: 'todo',
            priority: 'medium',
            task_number: 'fff777',
            display_number: 'TS-fff777',
            agent_id: null,
            created: true,
            ...extra,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as never);
  }

  function printed(): string {
    const log = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join('\n');
    const err = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
    return `${log}\n${err}`;
  }

  it('announces the link with the issue number the server reports', async () => {
    respondWith({ source_issue_linked: true, source_issue_number: 'IS-bbb333' });
    await createCommand('New task', { json: false, yes: true, fromIssue: 'bbb333' });

    expect(printed()).toContain('Linked to issue IS-bbb333 (now investigating)');
  });

  it('claims no link when the server says it did not link, and shows its warning', async () => {
    // A task created with `--from-issue` naming an issue in another area still succeeds
    // (201) with `source_issue_linked: false`. Inferring the link from the flag alone
    // would print a link that does not exist.
    respondWith({
      source_issue_linked: false,
      source_issue_warning: "Issue 'IS-bbb333' not found in area.",
    });
    await createCommand('New task', { json: false, yes: true, fromIssue: 'IS-bbb333' });

    const out = printed();
    expect(out).not.toContain('Linked to issue');
    expect(out).toContain("Warning: Issue 'IS-bbb333' not found in area.");
  });
});

/**
 * `intent link/unlink` and `mission link/unlink` — `item_id` is an entity reference the
 * server resolves itself, and `issue register` takes `related_task_id`/`intent_id` the same
 * way.
 * The CLI's `--id`/`--related-task`/`--intent` values therefore travel verbatim, in
 * exactly one request — a client-side resolver would fail these.
 */
describe('intent and mission link/unlink forward --id unmodified', () => {
  /** uuid, display number and bare code — the three forms the server resolves. */
  const REFS = [UUID, 'TS-abc123', 'abc123'];

  function requestMethod(index = 0): string | undefined {
    const init = fetchSpy.mock.calls[index]?.[1] as { method?: string } | undefined;
    return init?.method;
  }

  it.each(REFS)('intent link sends item_id %s verbatim', async (ref) => {
    await intentLinkCommand('IN-aaa222', { json: true, type: 'task', id: ref });

    expect(process.exitCode).toBeUndefined();
    expect(paths()).toEqual(['/intents/IN-aaa222/items']);
    expect(requestMethod()).toBe('POST');
    expect(body()).toMatchObject({ item_type: 'task', item_id: ref });
  });

  it.each(REFS)('intent unlink sends item_id %s verbatim', async (ref) => {
    await intentUnlinkCommand('IN-aaa222', { json: true, type: 'issue', id: ref });

    expect(process.exitCode).toBeUndefined();
    expect(paths()).toEqual(['/intents/IN-aaa222/items']);
    expect(requestMethod()).toBe('DELETE');
    expect(body()).toMatchObject({ item_type: 'issue', item_id: ref });
  });

  it.each(REFS)('mission link sends item_id %s verbatim', async (ref) => {
    await missionLinkCommand('MS-mnop12', { json: true, type: 'task', id: ref });

    expect(process.exitCode).toBeUndefined();
    expect(paths()).toEqual(['/missions/MS-mnop12/items']);
    expect(requestMethod()).toBe('POST');
    expect(body()).toMatchObject({ item_type: 'task', item_id: ref });
  });

  it.each(REFS)('mission unlink sends item_id %s verbatim', async (ref) => {
    await missionUnlinkCommand('MS-mnop12', { json: true, type: 'intent', id: ref });

    expect(process.exitCode).toBeUndefined();
    expect(paths()).toEqual(['/missions/MS-mnop12/items']);
    expect(requestMethod()).toBe('DELETE');
    expect(body()).toMatchObject({ item_type: 'intent', item_id: ref });
  });
});

describe('issue register forwards its object references unmodified', () => {
  const CASES: Array<[string, string, string[]]> = [
    ['relatedTask', 'related_task_id', [UUID, 'TS-abc123', 'abc123']],
    ['intent', 'intent_id', [UUID, 'IN-aaa222', 'aaa222']],
  ];

  it.each(CASES)('--%s → %s', async (flag, field, refs) => {
    for (const ref of refs) {
      vi.clearAllMocks();
      await issueRegisterCommand({
        json: true,
        title: 'Broken login',
        description: 'The button 404s.',
        [flag]: ref,
      });

      expect(process.exitCode, `--${flag} ${ref}`).toBeUndefined();
      expect(paths(), `--${flag} ${ref}`).toEqual(['/issues']);
      expect(body()[field], `--${flag} ${ref}`).toBe(ref);
    }
  });

  it('leaves both reference fields out entirely when the flags are absent', async () => {
    await issueRegisterCommand({
      json: true,
      title: 'Broken login',
      description: 'The button 404s.',
    });

    const sent = body();
    expect(sent).not.toHaveProperty('related_task_id');
    expect(sent).not.toHaveProperty('intent_id');
  });
});

/**
 * The field-edit commands carry a reference in the PATH, and none of them may translate it.
 *
 * `vibe delete` and `doc-meta` address an object the server resolves — uuid, display
 * number, bare code, or (for a document) a slug (`idea update` is pinned with the other
 * idea routes in `tests/contract/routes.test.ts`) — and `intent update` adds
 * `--roadmap-priority`, a closed vocabulary whose VALUE must reach the body exactly as the
 * user typed it: the two-word lanes ("parking lot") are the ones a well-meaning normaliser
 * would slugify, and the server would then reject a lane it does ship.
 */
describe('the field-edit commands pass their reference through untouched', () => {
  const VIBE_REFS = [UUID, 'VB-aaa222', 'aaa222'];
  /** A document is addressed by uuid OR slug, and a slug is not a display number. */
  const DOC_REFS = [UUID, 'orbitmap-cli-user-guide'];

  it.each(VIBE_REFS)('vibe delete → DELETE /vibes/%s', async (ref) => {
    await vibeDeleteCommand(ref, { json: true });

    expect(process.exitCode, ref).toBeUndefined();
    expect(paths()).toEqual([`/vibes/${ref}`]);
  });

  it.each(DOC_REFS)('doc-meta → PATCH /documents/%s/metadata', async (ref) => {
    await docMetaCommand(ref, { json: true, type: 'guide' });

    expect(process.exitCode, ref).toBeUndefined();
    expect(paths()).toEqual([`/documents/${ref}/metadata`]);
    expect(body()).toEqual({ type: 'guide' });
  });

  it('intent update sends the two-word "parking lot" lane verbatim', async () => {
    await intentUpdateCommand('IN-aaa222', { json: true, roadmapPriority: 'parking lot' });

    expect(process.exitCode).toBeUndefined();
    expect(paths()).toEqual(['/intents/IN-aaa222']);
    expect(body()['roadmap_priority']).toBe('parking lot');
  });
});
