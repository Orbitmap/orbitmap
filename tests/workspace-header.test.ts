/**
 * `X-Orbitmap-Workspace` on the cloud adapter.
 *
 * The point of the change: a workspace is what a `.orbitmap/config.json` identifies, an area
 * follows from the working directory — so a workspace-level command (intent, mission, idea,
 * docs) run outside every area directory must still reach the API with a context. The server
 * resolves the workspace from the header first, from the area second, so the two headers are
 * independent and an area-only client keeps behaving exactly as it did.
 *
 * Network-free: `fetch` is spied on and the config module is mocked, so nothing here reads
 * `~/.orbitmap` or the ambient project config.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/config.js', () => ({
  loadConfig: vi.fn().mockResolvedValue({}),
  resolveAuth: vi.fn().mockResolvedValue({
    apiKey: 'test-key',
    apiUrl: 'https://test.orbitmap.ai/api/agent',
  }),
  DEFAULT_API_HOST: 'https://app.orbitmap.ai',
  DEFAULT_API_URL: 'https://app.orbitmap.ai/api/agent',
}));

import { CloudAdapter, createClient } from '../src/adapters/cloud.js';
import { OrbitMapAPIError } from '../src/errors.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';

let fetchSpy: ReturnType<typeof vi.spyOn>;

function ok(body: unknown = { data: [] }): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function apiError(code: string, status: number, message: string, details?: unknown): Response {
  return new Response(JSON.stringify({ error: { code, message, status, details } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Headers of the n-th (default: first) `fetch` call. */
function sentHeaders(call = 0): Record<string, string> {
  return (fetchSpy.mock.calls[call]![1] as RequestInit).headers as Record<string, string>;
}

beforeEach(() => {
  // A fresh `Response` per call: a body can only be read once, and some cases make several
  // requests through the same spy.
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
});

afterEach(() => {
  // Only the `fetch` spy — `vi.restoreAllMocks()` would also strip the resolved values off
  // the mocked config module, which is created once at import time.
  fetchSpy.mockRestore();
  delete process.env['ORBITMAP_WORKSPACE_ID'];
  delete process.env['ORBITMAP_AREA'];
});

describe('CloudAdapter context headers', () => {
  it('sends X-Orbitmap-Workspace when a workspace resolved', async () => {
    await new CloudAdapter('key', undefined, API_URL, 'orbitmap').listIntents();

    const headers = sentHeaders();
    expect(headers['X-Orbitmap-Workspace']).toBe('orbitmap');
    expect(headers['X-Orbitmap-Area']).toBeUndefined();
  });

  it('sends both headers when both resolved', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL, 'orbitmap').getTasks();

    const headers = sentHeaders();
    expect(headers['X-Orbitmap-Workspace']).toBe('orbitmap');
    expect(headers['X-Orbitmap-Area']).toBe('orbitmap-cli');
  });

  it('an area-only client is unchanged — no workspace header appears', async () => {
    await new CloudAdapter('key', 'orbitmap-cli', API_URL).getTasks();

    const headers = sentHeaders();
    expect(headers['X-Orbitmap-Area']).toBe('orbitmap-cli');
    expect(headers).not.toHaveProperty('X-Orbitmap-Workspace');
  });

  it('sends neither header when neither resolved (the server auto-detects)', async () => {
    await new CloudAdapter('key', undefined, API_URL).getTasks();

    const headers = sentHeaders();
    expect(headers).not.toHaveProperty('X-Orbitmap-Workspace');
    expect(headers).not.toHaveProperty('X-Orbitmap-Area');
  });

  it('a workspace UUID travels in the header exactly as given', async () => {
    const uuid = '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    await new CloudAdapter('key', undefined, API_URL, uuid).listMissions();

    expect(sentHeaders()['X-Orbitmap-Workspace']).toBe(uuid);
  });

  it('workspace-level commands carry the workspace header with no area at all', async () => {
    const client = new CloudAdapter('key', undefined, API_URL, 'orbitmap');

    await client.listIntents();
    await client.listMissions();
    await client.listIdeas();
    await client.getDocuments();

    expect(fetchSpy.mock.calls).toHaveLength(4);
    for (let call = 0; call < 4; call += 1) {
      expect(sentHeaders(call)['X-Orbitmap-Workspace']).toBe('orbitmap');
      expect(sentHeaders(call)).not.toHaveProperty('X-Orbitmap-Area');
    }
    expect(fetchSpy.mock.calls.map(([url]) => new URL(url as string).pathname)).toEqual([
      '/api/agent/intents',
      '/api/agent/missions',
      '/api/agent/ideas',
      '/api/agent/documents',
    ]);
  });

  it('exposes the workspace it sends without making a request', async () => {
    expect(new CloudAdapter('key', undefined, API_URL, 'orbitmap').getWorkspaceId()).toBe(
      'orbitmap',
    );
    expect(new CloudAdapter('key', 'orbitmap-cli', API_URL).getWorkspaceId()).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('CloudAdapter surfaces the workspace-context errors', () => {
  it('WORKSPACE_CONTEXT_REQUIRED keeps its code and gains an actionable hint', async () => {
    fetchSpy.mockResolvedValue(
      apiError('WORKSPACE_CONTEXT_REQUIRED', 400, 'Workspace context is required.'),
    );

    const error = (await new CloudAdapter('key', undefined, API_URL)
      .listIntents()
      .catch((e: unknown) => e)) as OrbitMapAPIError;

    expect(error).toBeInstanceOf(OrbitMapAPIError);
    expect(error.code).toBe('WORKSPACE_CONTEXT_REQUIRED');
    expect(error.status).toBe(400);
    expect(error.message).toContain('Workspace context is required.');
    expect(error.message).toContain('--workspace-id');
    expect(error.message).toContain('ORBITMAP_WORKSPACE_ID');
  });

  // The 422 is gone from the API since 9.0.0 (the workspace ceiling answers 403
  // ACCESS_DENIED first), so the CLI does not augment it. What has to hold is that an
  // unrecognised code reaches the caller exactly as the server wrote it.
  it('AREA_WORKSPACE_MISMATCH is not augmented — it passes straight through', async () => {
    fetchSpy.mockResolvedValue(
      apiError('AREA_WORKSPACE_MISMATCH', 422, 'Area belongs to a different workspace.'),
    );

    const error = (await new CloudAdapter('key', 'orbitmap-cli', API_URL, 'other-ws')
      .getTasks()
      .catch((e: unknown) => e)) as OrbitMapAPIError;

    expect(error.code).toBe('AREA_WORKSPACE_MISMATCH');
    expect(error.status).toBe(422);
    expect(error.message).toBe('Area belongs to a different workspace.');
    expect(error.details).toBeUndefined();
  });

  it('WORKSPACE_NOT_FOUND passes through untouched, like every other API error', async () => {
    fetchSpy.mockResolvedValue(apiError('WORKSPACE_NOT_FOUND', 404, 'No such workspace.'));

    const error = (await new CloudAdapter('key', undefined, API_URL, 'nope')
      .listMissions()
      .catch((e: unknown) => e)) as OrbitMapAPIError;

    expect(error.code).toBe('WORKSPACE_NOT_FOUND');
    expect(error.status).toBe(404);
    expect(error.message).toBe('No such workspace.');
    expect(error.details).toBeUndefined();
  });
});

describe('createClient resolves the workspace identity', () => {
  // The ladder walks up from the working directory: a checkout may sit inside a real workspace.
  const originalCwd = process.cwd();
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbitmap-no-workspace-'));
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses the workspace the caller already resolved', async () => {
    const client = await createClient(undefined, { workspace: 'orbitmap', config: {} });
    expect(client.getWorkspaceId()).toBe('orbitmap');
  });

  it('falls back to the workspace ladder (ORBITMAP_WORKSPACE_ID)', async () => {
    process.env['ORBITMAP_WORKSPACE_ID'] = 'from-env';

    const client = await createClient(undefined, { config: {} });
    expect(client.getWorkspaceId()).toBe('from-env');
  });

  it('leaves the workspace undefined when nothing names one', async () => {
    const client = await createClient(undefined, { config: {} });
    expect(client.getWorkspaceId()).toBeUndefined();
  });
});
