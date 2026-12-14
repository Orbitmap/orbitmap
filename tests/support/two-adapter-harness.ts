/**
 * Shared harness for command tests that prove one command in BOTH adapters:
 *
 * - **cloud** — the REAL `createAdapter()` builds a `CloudAdapter` from env credentials over
 *   a mocked `fetch` that answers with a golden envelope, so assertions are on the wire: the
 *   method, the route and the JSON body the command actually sent.
 * - **local** — the same command functions against a throwaway `LocalAdapter` workspace, with
 *   `fetch` stubbed to throw so a mis-resolved adapter can never reach the network.
 *
 * Call {@link useTwoAdapterHarness} once at the top level of a test file; it registers the
 * hooks that isolate `~/.orbitmap`, set the cloud env and capture stdout/stderr.
 */
import { afterAll, afterEach, beforeEach, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyLocalEnv,
  clearLocalEnv,
  createLocalWorkspace,
  destroyLocalWorkspace,
  type LocalWorkspace,
} from '../contract/local-harness.js';
import { loadGolden } from '../contract/fixtures.js';

export const API_URL = 'https://test.orbitmap.ai/api/agent';

export interface Sent {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

export interface TwoAdapterHarness {
  /** Lines the command printed on stdout / stderr in the current test. */
  readonly out: string[];
  readonly err: string[];
  /** The local workspace of the current test (after {@link startLocal}). */
  readonly workspace: LocalWorkspace;
  /** The current `fetch` spy (cloud or local). */
  readonly fetchSpy: ReturnType<typeof vi.spyOn>;
  /** Answer every request with one golden envelope, and record what went out. */
  respondWith(golden: string): void;
  /** The request made at `index`, base URL stripped. */
  sent(index?: number): Sent;
  requestCount(): number;
  /** The command printed something and never routed to the error path. */
  assertClean(): void;
  /** The command refused: nothing on the wire, exit 1, and the reason on stderr. */
  assertRefused(fragment: string): void;
  /** The `--json` envelope the command printed on stdout. */
  printedEnvelope<T = Record<string, unknown>>(): T;
  /** Hooks for a local describe: `beforeEach(h.startLocal)`, `afterEach(h.stopLocal)`. */
  startLocal(): Promise<void>;
  stopLocal(): Promise<void>;
}

/** The `data` member of an adapter envelope. */
export function data<T = Record<string, unknown>>(envelope: unknown): T {
  return (envelope as { data: T }).data;
}

export function useTwoAdapterHarness(): TwoAdapterHarness {
  let out: string[] = [];
  let err: string[] = [];
  let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;
  let workspace: LocalWorkspace | undefined;

  const configHome = mkdtempSync(join(tmpdir(), 'orbitmap-two-adapter-home-'));
  const savedConfigHome = process.env.ORBITMAP_CONFIG_HOME;
  const savedXdg = process.env.XDG_CONFIG_HOME;

  afterAll(() => {
    if (savedConfigHome === undefined) delete process.env.ORBITMAP_CONFIG_HOME;
    else process.env.ORBITMAP_CONFIG_HOME = savedConfigHome;
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    rmSync(configHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    process.env.ORBITMAP_CONFIG_HOME = configHome;
    delete process.env.XDG_CONFIG_HOME;
    process.env.ORBITMAP_API_KEY = 'test-key';
    process.env.ORBITMAP_API_URL = API_URL;
    process.env.ORBITMAP_AREA = 'test-area';
    clearLocalEnv();
    out = [];
    err = [];
    fetchSpy = undefined;
    vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearLocalEnv();
    process.exitCode = undefined;
  });

  const harness: TwoAdapterHarness = {
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    get workspace() {
      if (!workspace) throw new Error('startLocal() was not called');
      return workspace;
    },
    get fetchSpy() {
      if (!fetchSpy) throw new Error('no fetch spy installed');
      return fetchSpy;
    },
    respondWith(golden) {
      fetchSpy = vi.spyOn(globalThis, 'fetch');
      fetchSpy.mockImplementation((async () =>
        new Response(JSON.stringify(loadGolden(golden)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as never);
    },
    sent(index = 0) {
      const call = harness.fetchSpy.mock.calls[index];
      const init = call?.[1] as { method?: string; body?: string } | undefined;
      return {
        method: init?.method ?? 'GET',
        path: String(call?.[0]).replace(API_URL, ''),
        body: JSON.parse(init?.body ?? '{}') as Record<string, unknown>,
      };
    },
    requestCount() {
      return fetchSpy?.mock.calls.length ?? 0;
    },
    assertClean() {
      expect(err.filter((line) => !line.startsWith('[orbitmap] ')), err.join(' | ')).toEqual([]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(out.length).toBeGreaterThan(0);
    },
    assertRefused(fragment) {
      expect(harness.requestCount(), 'a refusal must not reach the network').toBe(0);
      expect(process.exitCode).toBe(1);
      expect(err.join('\n')).toContain(fragment);
    },
    printedEnvelope<T>() {
      return JSON.parse(out.join('\n')) as T;
    },
    async startLocal() {
      workspace = await createLocalWorkspace();
      applyLocalEnv(workspace);
      fetchSpy = vi.spyOn(globalThis, 'fetch');
      fetchSpy.mockImplementation((() => {
        throw new Error('network access attempted while running in local mode');
      }) as never);
    },
    async stopLocal() {
      if (workspace) await destroyLocalWorkspace(workspace);
      workspace = undefined;
    },
  };

  return harness;
}
