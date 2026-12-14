/**
 * A tiny router-shaped `fetch` mock for the two endpoints `orbitmap init` talks to.
 *
 * `init` makes **two** calls — `GET /areas` (validation + discovery, because `/context`
 * fails outright when the key's agent spans several workspaces) and, best-effort,
 * `GET /context` for the agent's own identity. A `mockResolvedValue` with one `Response`
 * cannot serve both: a `Response` body can only be read once, so the second call would see a
 * consumed stream and the setup would silently fall back to its "unknown agent" path. Every
 * call therefore gets a freshly built response, routed by URL.
 *
 * Since API 10.22.0 it also serves `GET /me` (per key, so saved-key reuse can be
 * tested) and `POST /workspaces`, and — opt-in — `POST /areas` as a real create.
 *
 * Offline by construction, like the rest of the suite (CLAUDE.md "Testing").
 */

import { vi } from 'vitest';

export interface MockWorkspace {
  id: string;
  name: string;
  slug: string;
}

export interface MockArea {
  id: string;
  name: string;
  slug: string;
  git_url?: string | null;
  workspace?: MockWorkspace | null;
}

/** One workspace as `GET /me` lists it (API 10.22.0). */
export interface MockMeWorkspace extends MockWorkspace {
  area_count: number;
}

/** What `GET /me` answers for one key. */
export interface MockMe {
  agent: { id?: string; name: string; slug: string; access_mode: 'all' | 'selected' };
  can_create_workspaces: boolean;
  workspaces: MockMeWorkspace[];
}

/**
 * `GET /me` behaviour: a body, or a failure. `'not-found'` is a server older than 10.22.0
 * (404), `'network'` a request that never gets an answer (the fetch rejects), `'refused'` a dead
 * key (401).
 */
export type MockMeAnswer = MockMe | 'not-found' | 'network' | 'refused';

export interface MockCloudOptions {
  /** What `GET /areas` returns. */
  areas?: MockArea[];
  /** What `GET /context` reports as the agent; `null` makes that call fail. */
  agent?: { name: string; slug?: string } | null;
  /** Make `GET /areas` fail with this status (an invalid key, a dead API). */
  areasStatus?: number;
  /**
   * What `GET /me` answers. Omitted ⇒ 404, an older server without `/me`.
   */
  me?: MockMeAnswer;
  /** Per-key `GET /me` answers (by bearer token), checked before {@link me}. */
  meByKey?: Record<string, MockMeAnswer>;
  /**
   * Serve `POST /areas` as a create (the new area joins `GET /areas`, in the workspace the
   * body names) instead of answering it with the list. Off by default for the same reason.
   */
  createAreas?: boolean;
  /** Make `POST /workspaces` fail with this error body (status taken from it). */
  workspaceError?: { code: string; message: string; status: number };
}

/** The bearer token of one mocked request. */
function bearerOf(init?: RequestInit): string {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return (headers['Authorization'] ?? '').replace(/^Bearer\s+/, '');
}

/** The JSON body of one mocked request. */
export function bodyOf(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Install the mock and return the spy, so tests can assert on the requests made. */
export function mockCloudApi(options: MockCloudOptions = {}): ReturnType<typeof vi.spyOn> {
  // Not copied: with `createAreas` the caller's array grows, which is what a test inspects.
  const areas = options.areas ?? [];
  const agent = options.agent === undefined ? { name: 'Test Agent', slug: 'test-agent' } : options.agent;

  let created = 0;

  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (/\/me(\?|$)/.test(url)) {
      const answer = options.meByKey?.[bearerOf(init)] ?? options.me ?? 'not-found';
      if (answer === 'network') throw new TypeError('fetch failed');
      if (answer === 'refused') {
        return json({ error: { code: 'INVALID_API_KEY', message: 'Invalid key.', status: 401 } }, 401);
      }
      if (answer === 'not-found') {
        return json({ error: { code: 'NOT_FOUND', message: 'Not found.', status: 404 } }, 404);
      }
      return json({ data: { agent: { id: '019c9505-2222-7000-8000-000000000001', ...answer.agent }, can_create_workspaces: answer.can_create_workspaces, workspaces: answer.workspaces } });
    }

    if (method === 'POST' && /\/workspaces$/.test(url)) {
      if (options.workspaceError) {
        return json({ error: options.workspaceError }, options.workspaceError.status);
      }
      const body = bodyOf(init);
      created += 1;
      const name = String(body['name'] ?? '');
      return json(
        {
          data: {
            id: `019c9505-4444-7000-8000-${String(created).padStart(12, '0')}`,
            name,
            slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
          },
        },
        201,
      );
    }

    if (options.createAreas && method === 'POST' && /\/areas$/.test(url)) {
      const body = bodyOf(init);
      created += 1;
      const workspaceId = typeof body['workspace_id'] === 'string' ? body['workspace_id'] : undefined;
      const row: MockArea = {
        id: `019c9505-3333-7000-8000-${String(created).padStart(12, '0')}`,
        name: String(body['name'] ?? ''),
        slug: String(body['slug'] ?? body['name'] ?? ''),
        git_url: typeof body['git_url'] === 'string' ? body['git_url'] : null,
        workspace: workspaceId ? { id: workspaceId, name: workspaceId, slug: workspaceId } : WORKSPACE,
      };
      areas.push(row);
      return json({ data: row }, 201);
    }

    if (url.includes('/areas')) {
      if (options.areasStatus) {
        return json({ error: { code: 'UNAUTHENTICATED', message: 'Unauthenticated.' } }, options.areasStatus);
      }
      return json({ data: areas, meta: { count: areas.length } });
    }

    if (url.includes('/context')) {
      if (!agent) return json({ error: { code: 'AREA_CONTEXT_REQUIRED', message: 'Ambiguous.' } }, 422);
      return json({ data: { agent } });
    }

    return json({ data: null });
  }) as ReturnType<typeof vi.spyOn>;
}

/** The workspace every single-workspace fixture below belongs to. */
export const WORKSPACE: MockWorkspace = {
  id: '019c9505-0000-7000-8000-000000000001',
  name: 'Orbitmap',
  slug: 'orbitmap',
};

/** A second workspace, for the "which workspace?" question. */
export const OTHER_WORKSPACE: MockWorkspace = {
  id: '019c9505-0000-7000-8000-000000000002',
  name: 'Side Project',
  slug: 'side-project',
};

/** Build one area entry, defaulting to {@link WORKSPACE}. */
export function area(
  slug: string,
  overrides: Partial<MockArea> & { workspace?: MockWorkspace | null } = {},
): MockArea {
  return {
    id: overrides.id ?? `019c9505-1111-7000-8000-${slug.replace(/[^a-z0-9]/g, '').padEnd(12, '0').slice(0, 12)}`,
    name: overrides.name ?? slug,
    slug,
    git_url: overrides.git_url ?? null,
    workspace: overrides.workspace === undefined ? WORKSPACE : overrides.workspace,
  };
}
