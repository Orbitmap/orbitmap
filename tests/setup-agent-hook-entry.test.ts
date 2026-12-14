/**
 * setup-agent installs the relay hook entry.
 *
 * `setup-agent` writes BOTH halves of the Instructions channel: the standing line in
 * the CLAUDE.md/AGENTS.md instructions block, and the PostToolUse hook entry that relays
 * the block via `orbitmap emit-instructions`. JSON cannot carry the ORBITMAP_START
 * marker convention, so our entry's identity is its command string — never array
 * position. The writer is a read-modify-write in the spirit of `writeBlock`: idempotent,
 * appends beside a user's own hooks, preserves every unknown key verbatim, and the
 * uninstall path strips only what we created.
 *
 * Hermetic like tests/hook-version.test.ts: every test works in its own tmpdirs and
 * passes `cwd` / `homeDir` explicitly; nothing reads or writes the real home directory.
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

import {
  THIN_HOOK_SKILLS,
  THIN_HOOK_GENERIC,
} from '../src/agent-instructions.js';
import type { AgentPresence } from '../src/agent-presence.js';
import {
  CODEX_HOOK_FOLLOW_UP,
  EMIT_INSTRUCTIONS_COMMAND,
  detectProjectInstall,
  installAgentSkills,
  removeEmitInstructionsHook,
  removeProjectInstall,
  writeEmitInstructionsHook,
} from '../src/commands/setup-agent.js';

const OFF = { terminal: false, desktop: false, marker: false };
/** Codex on this machine (CLI on PATH) — the hook step is printed. */
const CODEX_PRESENT: AgentPresence = { claude: { ...OFF }, codex: { ...OFF, terminal: true }, cursor: { ...OFF } };
/** Neither agent — a Codex hook is written but nothing is said about it. */
const CODEX_ABSENT: AgentPresence = { claude: { ...OFF, terminal: true }, codex: { ...OFF }, cursor: { ...OFF } };

const CHANNEL_LINE =
  'OrbitMap tool responses may carry an Instructions section — act on it before continuing.';

let dir: string;
let home: string;
let logs: string[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-hook-entry-')));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-hook-entry-home-')));
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function output(): string {
  return logs.join('\n');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

/** Every hook entry of ours found anywhere under hooks.PostToolUse. */
function ourEntries(settings: Record<string, unknown>): Array<Record<string, unknown>> {
  const hooks = settings.hooks as { PostToolUse?: Array<Record<string, unknown>> } | undefined;
  const found: Array<Record<string, unknown>> = [];
  for (const group of hooks?.PostToolUse ?? []) {
    for (const entry of (group.hooks as Array<Record<string, unknown>> | undefined) ?? []) {
      if (entry.command === EMIT_INSTRUCTIONS_COMMAND) found.push(entry);
    }
  }
  return found;
}

// ── The standing line (the block half of the channel) ──────────────────────────

describe('the Instructions-channel line', () => {
  it('is present verbatim in both always-on blocks', () => {
    expect(THIN_HOOK_SKILLS).toContain(CHANNEL_LINE);
    expect(THIN_HOOK_GENERIC).toContain(CHANNEL_LINE);
  });
});

// ── The writer (settings.json half of the channel) ─────────────────────────────

describe('writeEmitInstructionsHook', () => {
  it('creates settings.json when missing, with exactly our entry', () => {
    const settings = join(dir, '.claude', 'settings.json');

    expect(writeEmitInstructionsHook(settings)).toBe('created');

    const parsed = readJson(settings);
    const entries = ourEntries(parsed);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      type: 'command',
      if: 'Bash(orbitmap intent update *)',
      command: 'orbitmap emit-instructions',
    });
    const groups = (parsed.hooks as { PostToolUse: Array<Record<string, unknown>> }).PostToolUse;
    expect(groups).toHaveLength(1);
    expect(groups[0]!.matcher).toBe('Bash');
  });

  it('is idempotent — the second run leaves the file byte-identical', () => {
    const settings = join(dir, '.claude', 'settings.json');
    writeEmitInstructionsHook(settings);
    const first = readFileSync(settings, 'utf-8');

    expect(writeEmitInstructionsHook(settings)).toBe('unchanged');
    expect(readFileSync(settings, 'utf-8')).toBe(first);
  });

  it("appends beside a user's existing PostToolUse hooks and preserves unknown keys", () => {
    const settings = join(dir, 'settings.json');
    const before = {
      theme: 'dark',
      permissions: { allow: ['Bash(ls *)'] },
      hooks: {
        PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'my-lint' }] }],
        PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-audit' }] }],
      },
    };
    writeFileSync(settings, JSON.stringify(before, null, 2), 'utf-8');

    expect(writeEmitInstructionsHook(settings)).toBe('updated');

    const parsed = readJson(settings);
    expect(parsed.theme).toBe('dark');
    expect(parsed.permissions).toEqual({ allow: ['Bash(ls *)'] });
    const hooks = parsed.hooks as Record<string, Array<Record<string, unknown>>>;
    expect(hooks.PreToolUse).toEqual(before.hooks.PreToolUse);
    // The user's group is untouched; ours is appended after it.
    expect(hooks.PostToolUse![0]).toEqual(before.hooks.PostToolUse[0]);
    expect(hooks.PostToolUse).toHaveLength(2);
    expect(ourEntries(parsed)).toHaveLength(1);
  });

  it('upgrades a stale entry of ours in place instead of duplicating it', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify({
        hooks: {
          PostToolUse: [
            // An older install: same command (our identity), different filter.
            { matcher: 'Bash', hooks: [{ type: 'command', command: EMIT_INSTRUCTIONS_COMMAND }] },
          ],
        },
      }),
      'utf-8',
    );

    expect(writeEmitInstructionsHook(settings)).toBe('updated');

    const entries = ourEntries(readJson(settings));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.if).toBe('Bash(orbitmap intent update *)');
  });

  it('never rewrites a file it cannot parse', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{ not json', 'utf-8');

    expect(writeEmitInstructionsHook(settings)).toBe('skipped');
    expect(readFileSync(settings, 'utf-8')).toBe('{ not json');
  });
});

// ── Removal ─────────────────────────────────────────────────────────────────────

describe('removeEmitInstructionsHook', () => {
  it("removes only our entry — a user's own hooks and unknown keys survive verbatim", () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify({
        theme: 'dark',
        hooks: {
          PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-audit' }] }],
        },
      }),
      'utf-8',
    );
    writeEmitInstructionsHook(settings);

    expect(removeEmitInstructionsHook(settings)).toBe(true);

    const parsed = readJson(settings);
    expect(parsed.theme).toBe('dark');
    expect(ourEntries(parsed)).toHaveLength(0);
    const hooks = parsed.hooks as Record<string, Array<Record<string, unknown>>>;
    expect(hooks.PostToolUse).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-audit' }] },
    ]);
  });

  it('deletes the file only when our entry was its entire content', () => {
    const settings = join(dir, '.claude', 'settings.json');
    writeEmitInstructionsHook(settings); // file now holds nothing but our entry

    expect(removeEmitInstructionsHook(settings)).toBe(true);
    expect(existsSync(settings)).toBe(false);
  });

  it('leaves a file without our entry alone', () => {
    const settings = join(dir, 'settings.json');
    const content = JSON.stringify({ theme: 'dark' }) + '\n';
    writeFileSync(settings, content, 'utf-8');

    expect(removeEmitInstructionsHook(settings)).toBe(false);
    expect(readFileSync(settings, 'utf-8')).toBe(content);
  });
});

// ── Through the installer (both halves land, per scope) ────────────────────────

describe('installAgentSkills writes both halves', () => {
  it('a project-scope Claude install writes <cwd>/.claude/settings.json', async () => {
    await installAgentSkills(dir, 'claude', 'project', { homeDir: home });

    expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf-8')).toContain(CHANNEL_LINE);
    const parsed = readJson(join(dir, '.claude', 'settings.json'));
    expect(ourEntries(parsed)).toHaveLength(1);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
  });

  it('warns — and installs nothing — when settings.json is not valid JSON', async () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), '{ broken', 'utf-8');

    await installAgentSkills(dir, 'claude', 'project', { homeDir: home });

    expect(readFileSync(join(dir, '.claude', 'settings.json'), 'utf-8')).toBe('{ broken');
    expect(output()).toContain('NOT installed');
  });
});

// ── Codex ───────────────────────────────────────────────────────────────────────

describe('Codex install', () => {
  it('user scope writes ~/.codex/hooks.json and, with Codex present, prints the one manual step', async () => {
    await installAgentSkills(dir, 'codex', 'user', { homeDir: home, presence: CODEX_PRESENT });

    expect(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf-8')).toContain(CHANNEL_LINE);
    const parsed = readJson(join(home, '.codex', 'hooks.json'));
    expect(ourEntries(parsed)).toHaveLength(1);

    // Never reported as live: trusting the hook is the user's to do. Hooks are on by default
    // since codex-cli 0.154.0, so the old `[features] hooks = true` step is gone.
    const text = output();
    expect(text).toContain(
      'Codex: approve the OrbitMap hook once — run /hooks inside Codex and trust `orbitmap emit-instructions`.',
    );
    expect(text.split(CODEX_HOOK_FOLLOW_UP)).toHaveLength(2);
    expect(text).not.toContain('hooks = true');
    expect(text).not.toContain('NOT active yet');
  });

  it('with Codex absent from the machine, the hook is written but the step is not printed', async () => {
    await installAgentSkills(dir, 'codex', 'user', { homeDir: home, presence: CODEX_ABSENT });

    expect(ourEntries(readJson(join(home, '.codex', 'hooks.json')))).toHaveLength(1);
    expect(output()).not.toContain(CODEX_HOOK_FOLLOW_UP);
    expect(output()).not.toContain('run /hooks');
  });

  it('without injected presence, detection is sandboxed to the explicit homeDir/env', async () => {
    // No PATH in the sandbox env and an empty fake home: only a Codex marker under that home
    // can make Codex "present" (the darwin /Applications probe is the one real-machine read).
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'auth.json'), '{}', 'utf-8');

    await installAgentSkills(dir, 'codex', 'user', { homeDir: home });

    expect(output()).toContain(CODEX_HOOK_FOLLOW_UP);
  });

  it('a non-JSON hooks.json says so and never claims the step is the only one left', async () => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'hooks.json'), '{ broken', 'utf-8');

    await installAgentSkills(dir, 'codex', 'user', { homeDir: home, presence: CODEX_PRESENT });

    expect(output()).toContain('NOT installed');
    expect(output()).not.toContain(CODEX_HOOK_FOLLOW_UP);
  });

  // codex-cli 0.154.0 discovers `<repo>/.codex/hooks.json` with source
  // `project`, so a project-scope install now writes its hook there.
  it('project scope writes ./.codex/hooks.json and nothing under the home directory', async () => {
    await installAgentSkills(dir, 'codex', 'project', { homeDir: home, presence: CODEX_PRESENT });

    const parsed = readJson(join(dir, '.codex', 'hooks.json'));
    expect(ourEntries(parsed)).toHaveLength(1);
    expect(existsSync(join(dir, 'hooks.json'))).toBe(false);
    expect(existsSync(join(home, '.codex'))).toBe(false);
    expect(output()).not.toContain('was NOT installed');
    expect(output()).toContain(CODEX_HOOK_FOLLOW_UP);
  });
});

// ── Stale project-install cleanup ───────────────────────────────────────────────

describe('detectProjectInstall / removeProjectInstall and the hook entry', () => {
  it('a project install is detected via its settings.json and the hook fully removed', async () => {
    await installAgentSkills(dir, 'claude', 'project', { homeDir: home });

    const stale = detectProjectInstall(dir, 'claude');
    expect(stale).not.toBeNull();
    expect(stale!.settingsPath).toBe(join(dir, '.claude', 'settings.json'));

    const removed = removeProjectInstall(stale!);
    expect(removed).toContain(join(dir, '.claude', 'settings.json'));
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
    // The Bash allowlist entry is NOT part of this stale-install cleanup: it
    // is not stale, it is the permanent per-project entry Claude Code needs regardless of
    // `--scope`, so settings.json survives holding just that — only the hook goes.
    const settings = readJson(join(dir, '.claude', 'settings.json'));
    expect(settings.hooks).toBeUndefined();
    expect(settings.permissions).toEqual({ allow: ['Bash(orbitmap *)'] });
  });

  it('a settings.json without our entry is invisible to detection', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), '{"theme":"dark"}', 'utf-8');

    expect(detectProjectInstall(dir, 'claude')).toBeNull();
  });
});
