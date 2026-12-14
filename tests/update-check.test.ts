/**
 * `src/update-check.ts` — the once-a-day "newer CLI" notice.
 *
 * Hermetic: `os.homedir()` is mocked to a tmpdir and `ORBITMAP_CONFIG_HOME` points at
 * another, so `state.json` lives in a throwaway directory. The registry is a stubbed
 * `getJson` passed in through the deps, and the real transport is exercised only against a
 * loopback server — nothing here can reach the network. The exit handler is captured
 * through `onExit` and run by hand.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const {
  startUpdateCheck,
  printUpdateNotice,
  fetchLatestVersion,
  getJson,
  localDay,
  isPrerelease,
  REGISTRY_TIMEOUT_MS,
} = await import('../src/update-check.js');
const { patchState, readState, STATE_FILENAME } = await import('../src/cli-state.js');

import type { InstallKind } from '../src/version.js';
import type { StartUpdateCheckDeps } from '../src/update-check.js';

const CURRENT = '0.17.0';
const NOW = new Date(2026, 9, 9, 10, 0, 0); // 2026-10-09 10:00 local
const HOUR = 60 * 60 * 1000;

let home: string;
let configHome: string;
const savedEnv = {
  ORBITMAP_CONFIG_HOME: process.env['ORBITMAP_CONFIG_HOME'],
  XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbitmap-upd-home-'));
  configHome = mkdtempSync(join(tmpdir(), 'orbitmap-upd-cfg-'));
  fakeHomedir.dir = home;
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;
  delete process.env['XDG_CONFIG_HOME'];
});

afterEach(() => {
  fakeHomedir.dir = '';
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(configHome, { recursive: true, force: true });
});

/** A stubbed `getJson` answering like the registry's `/orbitmap/latest`. */
function registry(version: string): ReturnType<typeof vi.fn> {
  return vi.fn(async () => ({ name: 'orbitmap', version }));
}

/** A stubbed `getJson` that fails the way an unreachable registry does. */
function offline(): ReturnType<typeof vi.fn> {
  return vi.fn(async () => {
    throw new Error('connect ECONNREFUSED');
  });
}

interface Harness {
  fetch: ReturnType<typeof vi.fn>;
  lines: string[];
  exitHandlers: Array<() => void>;
  deps: StartUpdateCheckDeps;
  /** Run the captured exit handlers, as `process.on('exit')` would. */
  exit: () => void;
}

function harness(
  fetchImpl: ReturnType<typeof vi.fn>,
  options: { kind?: InstallKind; env?: NodeJS.ProcessEnv; now?: Date } = {},
): Harness {
  const lines: string[] = [];
  const exitHandlers: Array<() => void> = [];
  const deps: StartUpdateCheckDeps = {
    // An explicit environment: no VITEST, no CI, nothing from the developer's shell.
    env: options.env ?? {},
    now: () => options.now ?? NOW,
    getJson: fetchImpl as unknown as (url: string, timeoutMs: number) => Promise<unknown>,
    installKind: () => options.kind ?? 'global',
    currentVersion: CURRENT,
    writeStderr: (line) => lines.push(line),
    onExit: (handler) => exitHandlers.push(handler),
  };
  return {
    fetch: fetchImpl,
    lines,
    exitHandlers,
    deps,
    exit: () => {
      for (const handler of exitHandlers) handler();
    },
  };
}

const NOTICE_GLOBAL =
  '[orbitmap] A newer CLI is available: 0.18.0 (you run 0.17.0). Update: npm i -g orbitmap@latest';

describe('startUpdateCheck — the 24h cache', () => {
  it('a fresh cache is used as-is: no fetch, and the cached version drives the notice', async () => {
    await patchState({
      update_check: { checked_at: new Date(NOW.getTime() - 2 * HOUR).toISOString(), latest: '0.18.0' },
    });
    const h = harness(registry('9.9.9'));

    await startUpdateCheck(h.deps);
    h.exit();

    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.lines).toEqual([NOTICE_GLOBAL]);
  });

  it('a stale cache triggers exactly one registry fetch and is rewritten with the answer', async () => {
    await patchState({
      update_check: { checked_at: new Date(NOW.getTime() - 25 * HOUR).toISOString(), latest: '0.17.0' },
    });
    const h = harness(registry('0.18.0'));

    await startUpdateCheck(h.deps);

    expect(h.fetch).toHaveBeenCalledTimes(1);
    const [url, timeoutMs] = h.fetch.mock.calls[0] as [string, number];
    expect(url).toBe('https://registry.npmjs.org/orbitmap/latest');
    expect(timeoutMs).toBe(REGISTRY_TIMEOUT_MS);
    expect(readState().update_check).toEqual({ checked_at: NOW.toISOString(), latest: '0.18.0' });

    h.exit();
    expect(h.lines).toEqual([NOTICE_GLOBAL]);
  });

  it('no cache at all also fetches once', async () => {
    const h = harness(registry('0.18.0'));
    await startUpdateCheck(h.deps);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(readState().update_check?.latest).toBe('0.18.0');
  });

  it('ORBITMAP_REGISTRY_URL replaces the registry base (test-only override)', async () => {
    const h = harness(registry('0.18.0'), { env: { ORBITMAP_REGISTRY_URL: 'http://127.0.0.1:4873/' } });
    await startUpdateCheck(h.deps);
    expect(h.fetch.mock.calls[0]?.[0]).toBe('http://127.0.0.1:4873/orbitmap/latest');
  });
});

describe('startUpdateCheck — failures are silent', () => {
  it('offline: no line, no exception, and checked_at is NOT written (next command retries)', async () => {
    const h = harness(offline());

    await expect(startUpdateCheck(h.deps)).resolves.toBeUndefined();
    h.exit();

    expect(h.lines).toEqual([]);
    expect(readState().update_check).toBeUndefined();
    expect(existsSync(join(configHome, STATE_FILENAME))).toBe(false);
  });

  it('offline with a stale cache keeps the old checked_at', async () => {
    const old = new Date(NOW.getTime() - 30 * HOUR).toISOString();
    await patchState({ update_check: { checked_at: old, latest: '0.17.0' } });
    const h = harness(offline());

    await startUpdateCheck(h.deps);

    expect(readState().update_check?.checked_at).toBe(old);
  });

  it('a body without a usable version is treated as "no information"', async () => {
    expect(await fetchLatestVersion({}, async () => ({ version: 'latest!' }))).toBeUndefined();
    expect(await fetchLatestVersion({}, async () => ['0.18.0'])).toBeUndefined();
    expect(await fetchLatestVersion({}, async () => null)).toBeUndefined();
    expect(await fetchLatestVersion({}, async () => ({ version: ' 0.18.0 ' }))).toBe('0.18.0');
  });
});

describe('startUpdateCheck — when it does not run at all', () => {
  it('CI=1: no fetch, no exit handler', async () => {
    const h = harness(registry('0.18.0'), { env: { CI: '1' } });
    await startUpdateCheck(h.deps);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.exitHandlers).toHaveLength(0);
  });

  it('ORBITMAP_NO_UPDATE_NOTIFIER=1: no fetch, no exit handler', async () => {
    const h = harness(registry('0.18.0'), { env: { ORBITMAP_NO_UPDATE_NOTIFIER: '1' } });
    await startUpdateCheck(h.deps);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.exitHandlers).toHaveLength(0);
  });

  it('inside vitest without ORBITMAP_REGISTRY_URL: never reaches the real registry', async () => {
    const h = harness(registry('0.18.0'), { env: { VITEST: 'true' } });
    await startUpdateCheck(h.deps);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('dev install: no fetch and never a notice', async () => {
    await patchState({
      update_check: { checked_at: new Date(NOW.getTime() - HOUR).toISOString(), latest: '0.18.0' },
    });
    const h = harness(registry('0.18.0'), { kind: 'dev' });

    await startUpdateCheck(h.deps);
    h.exit();

    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
    expect(printUpdateNotice('0.18.0', { ...h.deps })).toBe(false);
  });
});

describe('the exit notice', () => {
  it('prints once per calendar day, then again the next day', async () => {
    const first = harness(registry('0.18.0'));
    await startUpdateCheck(first.deps);
    first.exit();
    expect(first.lines).toEqual([NOTICE_GLOBAL]);
    expect(readState().notified?.['update']).toBe(localDay(NOW));

    // Same day, cache now fresh: silent.
    const second = harness(registry('0.18.0'), { now: new Date(NOW.getTime() + 3 * HOUR) });
    await startUpdateCheck(second.deps);
    second.exit();
    expect(second.fetch).not.toHaveBeenCalled();
    expect(second.lines).toEqual([]);

    // Next calendar day: prints again.
    const nextDay = new Date(2026, 9, 10, 9, 0, 0);
    const third = harness(registry('0.18.0'), { now: nextDay });
    await startUpdateCheck(third.deps);
    third.exit();
    expect(third.lines).toEqual([NOTICE_GLOBAL]);
    expect(readState().notified?.['update']).toBe('2026-10-10');
  });

  it('keeps other notified keys when it records the day', async () => {
    await patchState({ notified: { 'setup:codex': '2026-10-01' } });
    const h = harness(registry('0.18.0'));
    await startUpdateCheck(h.deps);
    h.exit();
    expect(readState().notified).toEqual({ 'setup:codex': '2026-10-01', update: localDay(NOW) });
  });

  it('a prerelease latest is ignored', async () => {
    const h = harness(registry('0.18.0-rc.1'));
    await startUpdateCheck(h.deps);
    h.exit();
    expect(h.lines).toEqual([]);
    expect(isPrerelease('0.18.0-rc.1')).toBe(true);
    expect(isPrerelease('0.18.0+build.1')).toBe(false);
  });

  it('no line when this CLI is current or ahead', async () => {
    for (const latest of ['0.17.0', '0.16.4']) {
      const h = harness(registry(latest));
      await startUpdateCheck(h.deps);
      h.exit();
      expect(h.lines).toEqual([]);
    }
  });

  it('npx: the update command is the bare `npx orbitmap@latest`', async () => {
    const h = harness(registry('0.18.0'), { kind: 'npx' });
    await startUpdateCheck(h.deps);
    h.exit();
    expect(h.lines).toEqual([
      '[orbitmap] A newer CLI is available: 0.18.0 (you run 0.17.0). Update: npx orbitmap@latest',
    ]);
  });

  it('local install: npm i orbitmap@latest', async () => {
    const h = harness(registry('0.18.0'), { kind: 'local' });
    await startUpdateCheck(h.deps);
    h.exit();
    expect(h.lines).toEqual([
      '[orbitmap] A newer CLI is available: 0.18.0 (you run 0.17.0). Update: npm i orbitmap@latest',
    ]);
  });

  it('nothing fetched and nothing cached: no line', () => {
    expect(printUpdateNotice(undefined, { currentVersion: CURRENT, installKind: () => 'global' })).toBe(false);
  });

  it('the state file is valid JSON after the synchronous exit write', async () => {
    const h = harness(registry('0.18.0'));
    await startUpdateCheck(h.deps);
    h.exit();
    const raw = JSON.parse(readFileSync(join(configHome, STATE_FILENAME), 'utf-8')) as Record<string, unknown>;
    expect(raw).toMatchObject({ update_check: { latest: '0.18.0' }, notified: { update: localDay(NOW) } });
  });
});

describe('getJson — the real transport, against a loopback server only', () => {
  let server: Server | undefined;
  const sockets = new Set<import('node:net').Socket>();

  async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
    server = createServer(handler);
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it('parses a 200 JSON body and sends Accept: application/json', async () => {
    let accept: string | undefined;
    const base = await serve((req, res) => {
      accept = req.headers['accept'];
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: 'orbitmap', version: '0.18.0' }));
    });
    expect(await fetchLatestVersion({ ORBITMAP_REGISTRY_URL: base })).toBe('0.18.0');
    expect(accept).toBe('application/json');
  });

  it('rejects a non-2xx answer and a non-JSON body', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/missing') {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      res.end('<html>');
    });
    await expect(getJson(`${base}/missing`, 1000)).rejects.toThrow('HTTP 404');
    await expect(getJson(`${base}/html`, 1000)).rejects.toThrow();
  });

  it('gives up at the timeout and destroys the request (a hung registry does not hold the process)', async () => {
    let closed = false;
    const base = await serve((req) => {
      // Never answer; record when the client tears the connection down.
      req.socket.on('close', () => {
        closed = true;
      });
    });
    const started = Date.now();
    await expect(getJson(`${base}/orbitmap/latest`, 150)).rejects.toThrow('timeout');
    expect(Date.now() - started).toBeLessThan(1000);
    await vi.waitFor(() => expect(closed).toBe(true));
  });
});
