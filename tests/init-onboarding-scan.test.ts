/**
 * `orbitmap init` reports the onboarding scan verdict, so an empty folder gets the fallback
 * demo.
 *
 * `init` already walks the same directories `orbitmap scan` does to decide the workspace
 * layout, so once the area step is settled it computes the same verdict `buildScan` produces
 * (`nothing-to-read` / `scan-complete`) and reports ONLY that string to a new endpoint,
 * `POST /onboarding/scan` — never the scan's content, which stays on
 * the machine.
 *
 * What this file pins:
 *
 * - **Cloud only, one code path.** The call happens regardless of the verdict's value; the
 *   server decides what to do with it. Local mode never makes it.
 * - **`seeded: true` renders the summary line and learns the workspace.** A zero-area account
 *   has said nothing about its workspace until the demo's `area` row arrives — `init` records
 *   it exactly like the post-`createArea` refresh does, but without a second `GET /areas`
 *   round trip, since this response already carries the row.
 * - **No directory is ever mapped to the demo area** — the folder does not exist yet.
 * - **`seeded: false` is silent.**
 * - **A failed call is reported and does not fail `init`.**
 *
 * Hermetic like `tests/init-create-areas.test.ts`: `os.homedir()` is mocked into a tmpdir, the
 * OrbitMap home is redirected inside it, and `fetch` is a local fake server — no network, and
 * nothing is written outside the tmpdir.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { area, WORKSPACE, type MockArea } from './support/cloud-api-mock.js';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { initCommand, buildDemoSummary } = await import('../src/commands/init.js');
const { ORBITMAP_DIR } = await import('../src/paths.js');

const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_WORKSPACE_ID',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
] as const;

const API_KEY = 'orbitmap_onboarding_scan_test_key';

let root: string;
let home: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];

/** The directory `init` runs in — lives under the fake `$HOME`, like a real checkout does. */
function cwdDir(): string {
  return join(home, 'work');
}

function output(): string {
  return logs.join('\n');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

function configOf(dir: string): Record<string, unknown> {
  return readJson(join(dir, ORBITMAP_DIR, 'config.json'));
}

function hasConfig(dir: string): boolean {
  return existsSync(join(dir, ORBITMAP_DIR, 'config.json'));
}

/** Turn `dir` into a git checkout (no remote needed for these scenarios). */
function makeGitCheckout(dir: string): void {
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(
    join(dir, '.git', 'config'),
    '[core]\n\trepositoryformatversion = 0\n',
    'utf-8',
  );
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The demo's rows, exactly as `POST /onboarding/scan` returns them on `seeded: true`. */
function demoSeededBody(overrides: Partial<{ areaOverrides: Partial<MockArea> }> = {}) {
  return {
    data: {
      seeded: true,
      area: area('doctor-booking-demo', {
        name: 'doctor-booking-demo',
        workspace: WORKSPACE,
        ...(overrides.areaOverrides ?? {}),
      }),
      mission: { id: 'm-1', number: 'MS-demo01', name: 'Doctor booking demo' },
      intents: [
        { id: 'i-1', number: 'IN-demo01', name: 'See doctors and their free slots' },
        { id: 'i-2', number: 'IN-demo02', name: 'Book a slot' },
        { id: 'i-3', number: 'IN-demo03', name: 'Cancel a booking' },
      ],
      documents: [
        { id: 'd-1', slug: 'architecture-and-constraints' },
        { id: 'd-2', slug: 'domain-and-api' },
      ],
    },
  };
}

interface FakeServer {
  areas: MockArea[];
  /** Every `POST /onboarding/scan` body, in order. */
  scanCalls: Array<{ verdict?: string; workspace_id?: string }>;
  calls: string[];
}

interface ServerOptions {
  areas?: MockArea[];
  /** What `POST /onboarding/scan` answers — a fixed body, or a 500/other failure. */
  onboardingResponse?: unknown;
  onboardingStatus?: number;
}

function mockServer(options: ServerOptions = {}): FakeServer {
  const state: FakeServer = {
    areas: [...(options.areas ?? [])],
    scanCalls: [],
    calls: [],
  };

  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      state.calls.push(`${method} ${url}`);

      if (url.includes('/context')) {
        return json({ data: { agent: { name: 'Test Agent', slug: 'test-agent' } } });
      }

      if (method === 'POST' && url.includes('/onboarding/scan')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          verdict?: string;
          workspace_id?: string;
        };
        state.scanCalls.push(body);
        if (options.onboardingStatus) {
          return json(
            { error: { code: 'SERVER_ERROR', message: 'Something went wrong.' } },
            options.onboardingStatus,
          );
        }
        return json(options.onboardingResponse ?? { data: { seeded: false } });
      }

      if (url.includes('/areas')) {
        return json({ data: state.areas, meta: { count: state.areas.length } });
      }

      return json({ data: null });
    },
  );

  return state;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-onboarding-scan-')));
  home = join(root, 'home');
  mkdirSync(cwdDir(), { recursive: true });
  fakeHomedir.dir = home;

  originalCwd = process.cwd();
  process.chdir(cwdDir());

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env['ORBITMAP_CONFIG_HOME'] = join(home, ORBITMAP_DIR);

  logs = [];
  for (const channel of ['log', 'error', 'warn'] as const) {
    vi.spyOn(console, channel).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fakeHomedir.dir = '';
  rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

describe('init cloud — an empty non-repo folder (the onboarding case)', () => {
  it('sends nothing-to-read, prints the demo line and records the workspace from the area row', async () => {
    // cwdDir() has no .git, no README, no CLAUDE.md — buildScan sees nothing to read.
    const server = mockServer({ areas: [], onboardingResponse: demoSeededBody() });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(server.scanCalls).toEqual([{ verdict: 'nothing-to-read' }]);

    expect(output()).toContain(
      [
        'Demo ready: a playground to show how building with OrbitMap works.',
        '  We created a mission with 3 intents and 2 documents in area "doctor-booking-demo".',
        '  Your agent will build a tiny doctor-booking app on Node alone.',
      ].join('\n'),
    );
    expect(output()).not.toContain('Demo prepared');

    // The demo's area row is the only place a zero-area account has said anything about its
    // workspace — no separate GET /areas re-read needed to learn it.
    expect(configOf(cwdDir())).toMatchObject({ mode: 'cloud', workspace: WORKSPACE.slug });

    // No directory was mapped to the demo area: it does not exist on disk yet.
    expect(configOf(cwdDir())['areas']).toBeUndefined();
    expect(hasConfig(join(cwdDir(), 'doctor-booking-demo'))).toBe(false);

    // No "sees no areas yet" dead end once the workspace is known.
    expect(output()).not.toContain('sees no areas yet');
  });

  it('sends nothing-to-read from a folder that has only had `git init` run in it', async () => {
    // The checkout exists, nothing else does: reporting scan-complete here would leave the
    // server unseeded and the account with zero missions.
    makeGitCheckout(cwdDir());
    const server = mockServer({ areas: [], onboardingResponse: demoSeededBody() });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(server.scanCalls).toEqual([{ verdict: 'nothing-to-read' }]);
    expect(output()).toContain('Demo ready: a playground to show how building with OrbitMap works.');
  });

  it('sends workspace_id when the workspace is already known', async () => {
    // An existing area already names the workspace before the scan is ever reported.
    const server = mockServer({
      areas: [area('other-app')],
      onboardingResponse: { data: { seeded: false } },
    });

    await initCommand({ key: API_KEY, skills: false });

    expect(server.scanCalls).toEqual([
      { verdict: 'nothing-to-read', workspace_id: WORKSPACE.id },
    ]);
  });

  it('prints nothing extra when the server answers seeded: false', async () => {
    // The workspace was already seeded once before (the seeder's own guard refused).
    const server = mockServer({ areas: [], onboardingResponse: { data: { seeded: false } } });

    await initCommand({ key: API_KEY, skills: false });

    expect(server.scanCalls).toEqual([{ verdict: 'nothing-to-read' }]);
    expect(output()).not.toContain('Demo ready');
    // No demo and nothing to create from: the folder ends the run with no area, which a
    // scripted run reports as a failure — the scan itself added nothing to it.
    expect(output()).toContain('No area was created for');
    expect(process.exitCode).toBe(1);
  });

  it('does not fail init when the call is rejected', async () => {
    const server = mockServer({ areas: [], onboardingStatus: 500 });

    await initCommand({ key: API_KEY, skills: false });

    expect(server.scanCalls).toEqual([{ verdict: 'nothing-to-read' }]);
    expect(output()).not.toContain('Demo ready');
    expect(output()).toContain('Note: could not report the onboarding scan');
    // The rejected scan is only a note. The exit code is the no-area outcome's:
    // this empty non-repo folder gets no area either way — and the run still got as far as
    // writing the connection.
    expect(output()).toContain('No area was created for');
    expect(output()).toContain('Configuration saved to');
    expect(process.exitCode).toBe(1);
  });
});

describe('init cloud — a real repository', () => {
  it('sends scan-complete and prints nothing extra', async () => {
    makeGitCheckout(cwdDir());
    // A checkout on its own is no signal: `git init` and nothing else
    // is the onboarding case, not a project. What makes this one real is the manifest.
    writeFileSync(
      join(cwdDir(), 'package.json'),
      JSON.stringify({ name: 'work', dependencies: { commander: '^12' } }),
      'utf-8',
    );
    // An existing area already matches this directory, so nothing is created and the run
    // stays focused on the scan call.
    const server = mockServer({
      areas: [area('work')],
      onboardingResponse: { data: { seeded: false } },
    });

    await initCommand({ key: API_KEY, skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(server.scanCalls).toEqual([{ verdict: 'scan-complete', workspace_id: WORKSPACE.id }]);
    expect(output()).not.toContain('Demo ready');
  });
});

describe('init local — never reports a scan verdict', () => {
  it('makes no call to the onboarding endpoint', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');

    await initCommand({ local: true, workspace: join(root, 'ws'), skills: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    expect(readJson(join(cwdDir(), ORBITMAP_DIR, 'config.json'))).toMatchObject({
      mode: 'local',
    });
  });
});

describe('buildDemoSummary', () => {
  it('pluralises missions and drops no part when every count is present', () => {
    expect(
      buildDemoSummary({ areaSlug: 'doctor-booking-demo', missionCount: 2, intentCount: 3, documentCount: 2 }),
    ).toBe(
      [
        'Demo ready: a playground to show how building with OrbitMap works.',
        '  We created 2 missions with 3 intents and 2 documents in area "doctor-booking-demo".',
        '  Your agent will build a tiny doctor-booking app on Node alone.',
      ].join('\n'),
    );
  });

  it('drops the documents part for 0 documents', () => {
    expect(
      buildDemoSummary({ areaSlug: 'doctor-booking-demo', missionCount: 1, intentCount: 3, documentCount: 0 }),
    ).toBe(
      [
        'Demo ready: a playground to show how building with OrbitMap works.',
        '  We created a mission with 3 intents in area "doctor-booking-demo".',
        '  Your agent will build a tiny doctor-booking app on Node alone.',
      ].join('\n'),
    );
  });

  it('uses the singular for one intent and one document', () => {
    expect(
      buildDemoSummary({ areaSlug: 'doctor-booking-demo', missionCount: 1, intentCount: 1, documentCount: 1 }),
    ).toContain('  We created a mission with 1 intent and 1 document in area "doctor-booking-demo".');
  });

  it('claims the doctor-booking app only for the doctor-booking demo area', () => {
    const other = buildDemoSummary({ areaSlug: 'other-demo', missionCount: 1, intentCount: 3, documentCount: 2 });
    expect(other).toContain('in area "other-demo".');
    expect(other).not.toContain('doctor-booking app');
  });
});
