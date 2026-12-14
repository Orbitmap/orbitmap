/**
 * `init` (through `setup-agent`) allowlists `orbitmap` Bash calls for Claude
 * Code, and `uninstall` removes exactly that entry.
 *
 * With `orbitmap scan` and `orbitmap context` as the only commands the first minute
 * needs, allowlisting `Bash(orbitmap *)` in the project's `.claude/settings.json` makes
 * the proposal cost zero permission prompts. Claude Code's `permissions.allow` is read
 * per-project only — there is no user-level equivalent the way there is for skills or the
 * PostToolUse relay hook (see tests/setup-agent-hook-entry.test.ts) — so this entry
 * always lands in the PROJECT file, independently of the `--scope` the rest of an install
 * used.
 *
 * The writer/remover pair mirrors `writeEmitInstructionsHook` / `removeEmitInstructionsHook`
 * in spirit (idempotent, read-modify-write, every unrelated key preserved verbatim) with
 * one deliberate difference: `removeOrbitmapAllowlistEntry` never deletes the file, even
 * when nothing is left in it — see the doc comment on that function for why.
 *
 * Hermetic like tests/setup-agent-hook-entry.test.ts: every test works in its own tmpdir
 * and passes `cwd` explicitly; nothing reads or writes the real home directory.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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

import {
  CLAUDE_ALLOWLIST_ENTRY,
  installAgentSkills,
  removeOrbitmapAllowlistEntry,
  writeOrbitmapAllowlistEntry,
} from '../src/commands/setup-agent.js';
import { uninstallCommand } from '../src/commands/uninstall.js';

let dir: string;
let home: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-allowlist-')));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-allowlist-home-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

describe('CLAUDE_ALLOWLIST_ENTRY', () => {
  it('is the documented Bash permission syntax, with the space', () => {
    expect(CLAUDE_ALLOWLIST_ENTRY).toBe('Bash(orbitmap *)');
  });
});

// ── The writer ───────────────────────────────────────────────────────────────────

describe('writeOrbitmapAllowlistEntry', () => {
  it('creates settings.json when the file is absent, with exactly our entry', () => {
    const settings = join(dir, '.claude', 'settings.json');

    expect(writeOrbitmapAllowlistEntry(settings)).toBe('created');

    expect(readJson(settings)).toEqual({ permissions: { allow: [CLAUDE_ALLOWLIST_ENTRY] } });
  });

  it('is idempotent — a second run reports unchanged and leaves the file byte-identical (add)', () => {
    const settings = join(dir, '.claude', 'settings.json');
    writeOrbitmapAllowlistEntry(settings);
    const first = readFileSync(settings, 'utf-8');

    expect(writeOrbitmapAllowlistEntry(settings)).toBe('unchanged');
    expect(readFileSync(settings, 'utf-8')).toBe(first);
  });

  it("appends to a user-authored permissions.allow list and keeps every other entry, in order", () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify(
        { theme: 'dark', permissions: { allow: ['Bash(ls *)', 'Bash(git status)'] } },
        null,
        2,
      ),
      'utf-8',
    );

    expect(writeOrbitmapAllowlistEntry(settings)).toBe('updated');

    const parsed = readJson(settings);
    expect(parsed.theme).toBe('dark');
    expect((parsed.permissions as { allow: string[] }).allow).toEqual([
      'Bash(ls *)',
      'Bash(git status)',
      CLAUDE_ALLOWLIST_ENTRY,
    ]);
  });

  it('creates permissions.allow in a file with unrelated content, preserving every key', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, JSON.stringify({ theme: 'dark', outputStyle: 'verbose' }), 'utf-8');

    expect(writeOrbitmapAllowlistEntry(settings)).toBe('updated');

    expect(readJson(settings)).toEqual({
      theme: 'dark',
      outputStyle: 'verbose',
      permissions: { allow: [CLAUDE_ALLOWLIST_ENTRY] },
    });
  });

  it('never rewrites a file it cannot parse', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{ not json', 'utf-8');

    expect(writeOrbitmapAllowlistEntry(settings)).toBe('skipped');
    expect(readFileSync(settings, 'utf-8')).toBe('{ not json');
  });

  it('skips rather than clobbers when permissions.allow is present but not an array', () => {
    const settings = join(dir, 'settings.json');
    const content = JSON.stringify({ permissions: { allow: 'everything' } });
    writeFileSync(settings, content, 'utf-8');

    expect(writeOrbitmapAllowlistEntry(settings)).toBe('skipped');
    expect(readFileSync(settings, 'utf-8')).toBe(content);
  });
});

// ── The remover ──────────────────────────────────────────────────────────────────

describe('removeOrbitmapAllowlistEntry', () => {
  it('removes our entry and drops the now-empty permissions.allow, without deleting the file', () => {
    const settings = join(dir, '.claude', 'settings.json');
    writeOrbitmapAllowlistEntry(settings); // file now holds nothing but our entry

    expect(removeOrbitmapAllowlistEntry(settings)).toBe(true);

    expect(existsSync(settings)).toBe(true);
    expect(readJson(settings)).toEqual({});
  });

  it("removes only our entry — a user's own allow entries and unrelated keys survive", () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify({
        theme: 'dark',
        permissions: { allow: ['Bash(ls *)', CLAUDE_ALLOWLIST_ENTRY, 'Bash(git status)'] },
      }),
      'utf-8',
    );

    expect(removeOrbitmapAllowlistEntry(settings)).toBe(true);

    expect(readJson(settings)).toEqual({
      theme: 'dark',
      permissions: { allow: ['Bash(ls *)', 'Bash(git status)'] },
    });
  });

  it('leaves a file without our entry alone', () => {
    const settings = join(dir, 'settings.json');
    const content = JSON.stringify({ theme: 'dark' }) + '\n';
    writeFileSync(settings, content, 'utf-8');

    expect(removeOrbitmapAllowlistEntry(settings)).toBe(false);
    expect(readFileSync(settings, 'utf-8')).toBe(content);
  });

  it('is a no-op when the file is absent', () => {
    const settings = join(dir, '.claude', 'settings.json');

    expect(removeOrbitmapAllowlistEntry(settings)).toBe(false);
    expect(existsSync(settings)).toBe(false);
  });

  it('never rewrites a file it cannot parse', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{ not json', 'utf-8');

    expect(removeOrbitmapAllowlistEntry(settings)).toBe(false);
    expect(readFileSync(settings, 'utf-8')).toBe('{ not json');
  });
});

// ── Through the installer — always the project file, whatever the scope ─────────

describe('installAgentSkills writes the allowlist entry', () => {
  it('at project scope: the same settings.json as the relay hook', async () => {
    await installAgentSkills(dir, 'claude', 'project', { homeDir: home });

    const parsed = readJson(join(dir, '.claude', 'settings.json'));
    expect((parsed.permissions as { allow: string[] }).allow).toEqual([CLAUDE_ALLOWLIST_ENTRY]);
  });

  it('is not written for a non-Claude agent', async () => {
    await installAgentSkills(dir, 'gemini', 'user', { homeDir: home });

    expect(existsSync(join(dir, '.claude'))).toBe(false);
  });
});

// ── Through uninstall ────────────────────────────────────────────────────────────

describe('uninstall removes the allowlist entry', () => {

  it('removes a project-only entry left by a user-scope install, across --project too', async () => {
    await installAgentSkills(dir, 'claude', 'user', { homeDir: home });
    const settings = join(dir, '.claude', 'settings.json');
    expect(existsSync(settings)).toBe(true);

    await uninstallCommand({ project: true, yes: true, cwd: dir, homeDir: home });

    expect(readJson(settings)).toEqual({});
    // The user-scope half (home) is untouched by a --project uninstall.
    expect(existsSync(join(home, '.claude', 'CLAUDE.md'))).toBe(true);
  });

  it('is invisible to detection — and untouched — when the file carries no entry of ours', async () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), '{"theme":"dark"}', 'utf-8');

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(readJson(join(dir, '.claude', 'settings.json'))).toEqual({ theme: 'dark' });
  });
});
