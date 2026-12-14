/**
 * `src/cli-state.ts` — the machine-local `state.json` used by the update notice and the
 * hook/setup health checks.
 *
 * Hermetic: `os.homedir()` is mocked to a tmpdir (so the legacy `~/.orbitmap` fallback is a
 * tmpdir too) and `ORBITMAP_CONFIG_HOME` points at another tmpdir. The real home is never
 * read or written.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const { readState, patchState, STATE_FILENAME } = await import('../src/cli-state.js');

let home: string;
let configHome: string;
const savedEnv = {
  ORBITMAP_CONFIG_HOME: process.env['ORBITMAP_CONFIG_HOME'],
  XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
};

function statePath(): string {
  return join(configHome, STATE_FILENAME);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbitmap-state-home-'));
  configHome = mkdtempSync(join(tmpdir(), 'orbitmap-state-cfg-'));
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

describe('readState', () => {
  it('returns {} when the file is missing', () => {
    expect(readState()).toEqual({});
  });

  it('returns {} when the file is corrupt JSON', () => {
    writeFileSync(statePath(), '{ not json', 'utf-8');
    expect(readState()).toEqual({});
  });

  it('returns {} when the file holds a non-object', () => {
    writeFileSync(statePath(), '[1, 2]', 'utf-8');
    expect(readState()).toEqual({});
  });

  it('reads the stored state', () => {
    const state = { update_check: { checked_at: '2026-10-09T10:00:00Z', latest: '0.18.0' } };
    writeFileSync(statePath(), JSON.stringify(state), 'utf-8');
    expect(readState()).toEqual(state);
  });

  it('falls back to the legacy ~/.orbitmap/state.json when the XDG-relocated one is missing', () => {
    // An explicit ORBITMAP_CONFIG_HOME is exclusive; the migration fallback is for XDG.
    process.env['XDG_CONFIG_HOME'] = join(configHome, 'xdg');
    delete process.env['ORBITMAP_CONFIG_HOME'];
    mkdirSync(join(home, '.orbitmap'), { recursive: true });
    writeFileSync(
      join(home, '.orbitmap', STATE_FILENAME),
      JSON.stringify({ notified: { update: '2026-10-08' } }),
      'utf-8',
    );
    expect(readState()).toEqual({ notified: { update: '2026-10-08' } });
  });
});

describe('patchState', () => {
  it('creates the file (and its directory) when missing', async () => {
    rmSync(configHome, { recursive: true, force: true });
    const result = await patchState({ hook_heartbeat: { codex: '2026-10-09T10:00:00Z' } });
    expect(result).toEqual({ hook_heartbeat: { codex: '2026-10-09T10:00:00Z' } });
    expect(JSON.parse(readFileSync(statePath(), 'utf-8'))).toEqual(result);
  });

  it('merges nested objects one level deep instead of replacing them', async () => {
    await patchState({
      notified: { update: '2026-10-08' },
      hook_heartbeat: { claude: '2026-10-08T09:00:00Z' },
    });
    await patchState({
      notified: { 'setup:codex': '2026-10-09' },
      hook_heartbeat: { codex: '2026-10-09T09:00:00Z' },
    });
    expect(readState()).toEqual({
      notified: { update: '2026-10-08', 'setup:codex': '2026-10-09' },
      hook_heartbeat: { claude: '2026-10-08T09:00:00Z', codex: '2026-10-09T09:00:00Z' },
    });
  });

  it('overwrites a key inside a nested object and leaves other top-level keys alone', async () => {
    await patchState({
      update_check: { checked_at: '2026-10-08T00:00:00Z', latest: '0.17.0' },
      last_intent_update: { at: '2026-10-08T00:00:00Z', caller: 'claude' },
    });
    await patchState({ update_check: { checked_at: '2026-10-09T00:00:00Z', latest: '0.18.0' } });
    expect(readState()).toEqual({
      update_check: { checked_at: '2026-10-09T00:00:00Z', latest: '0.18.0' },
      last_intent_update: { at: '2026-10-08T00:00:00Z', caller: 'claude' },
    });
  });

  it('preserves keys this version does not know and replaces a corrupt file', async () => {
    writeFileSync(statePath(), JSON.stringify({ future_key: { a: 1 } }), 'utf-8');
    await patchState({ notified: { update: '2026-10-09' } });
    expect(JSON.parse(readFileSync(statePath(), 'utf-8'))).toEqual({
      future_key: { a: 1 },
      notified: { update: '2026-10-09' },
    });

    writeFileSync(statePath(), 'garbage', 'utf-8');
    await patchState({ notified: { update: '2026-10-10' } });
    expect(readState()).toEqual({ notified: { update: '2026-10-10' } });
  });

  it('writes to the relocated home and leaves no temp file behind', async () => {
    await patchState({ notified: { update: '2026-10-09' } });
    expect(existsSync(join(home, '.orbitmap', STATE_FILENAME))).toBe(false);
    expect(readdirSync(configHome)).toEqual([STATE_FILENAME]);
  });
});
