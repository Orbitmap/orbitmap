/**
 * Instructions-block version stamp.
 * (Despite this file's name, the versioned marker belongs to the CLAUDE.md/AGENTS.md
 * instructions BLOCK — "hook" elsewhere means the Claude Code / Codex hook mechanism,
 * covered in tests/setup-agent-hook-entry.test.ts.)
 *
 * The installed instruction block carries the CLI version in its START marker and the
 * in-place rewrite upgrades pre-versioning (unversioned) blocks by matching on the
 * marker PREFIX. There is no drift warning: `orbitmap context` refreshes stale installs
 * instead (tests/install-refresh.test.ts).
 *
 * Hermetic: every test works in its own tmpdir and passes `cwd` / `homeDir` explicitly;
 * nothing reads or writes the developer's real home directory.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CLI_VERSION,
  MARKER_START,
  MARKER_START_PREFIX,
  MARKER_END,
  parseInstalledMarkerVersion,
} from '../src/agent-instructions.js';
import { installAgentSkills } from '../src/commands/setup-agent.js';

const LEGACY_MARKER_START = '<!-- ORBITMAP_START -->';

/** A pre-versioning installed block, exactly as the old CLI wrote it. */
function legacyBlock(body = 'old stale block text'): string {
  return `${LEGACY_MARKER_START}\n${body}\n${MARKER_END}`;
}

/** A block whose START marker carries an explicit version stamp. */
function versionedBlock(version: string, body = 'some block text'): string {
  return `${MARKER_START_PREFIX} v${version} -->\n${body}\n${MARKER_END}`;
}

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-hook-version-')));
  // The installer narrates to stdout; keep the test output clean.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

// ── The versioned marker itself ────────────────────────────────────────────────

describe('versioned START marker', () => {
  it('MARKER_START carries the package.json version; MARKER_END carries none', () => {
    const pkg = createRequire(import.meta.url)('../package.json') as { version: string };
    expect(CLI_VERSION).toBe(pkg.version);
    expect(MARKER_START).toBe(`<!-- ORBITMAP_START v${pkg.version} -->`);
    expect(MARKER_END).toBe('<!-- ORBITMAP_END -->');
  });

  it('parseInstalledMarkerVersion distinguishes versioned, unversioned and missing', () => {
    expect(parseInstalledMarkerVersion(versionedBlock('0.4.2'))).toBe('0.4.2');
    expect(parseInstalledMarkerVersion(legacyBlock())).toBeNull();
    expect(parseInstalledMarkerVersion('# nothing of ours here')).toBeUndefined();
  });
});

// ── Legacy and older-version upgrade ───────────────────────────────────────────

describe('install upgrades the marker in place', () => {
  it('prefix matching replaces an unversioned legacy block in place', async () => {
    writeFileSync(
      join(dir, 'CLAUDE.md'),
      `# My own notes\n\n${legacyBlock('old stale block text')}\n\n## More of my notes\n`,
      'utf-8',
    );

    await installAgentSkills(dir, 'claude', 'project');

    const content = readFileSync(join(dir, 'CLAUDE.md'), 'utf-8');
    expect(content).toContain(MARKER_START); // upgraded to the versioned marker
    expect(content).not.toContain(LEGACY_MARKER_START + '\n'); // old marker line is gone
    expect(content).not.toContain('old stale block text'); // old body replaced
    expect(content.split(MARKER_START_PREFIX)).toHaveLength(2); // exactly one block
    expect(content).toContain('# My own notes'); // text outside markers survives
    expect(content).toContain('## More of my notes');
  });

  it('replaces an already-versioned older block in place too', async () => {
    writeFileSync(join(dir, 'CLAUDE.md'), `${versionedBlock('0.0.1', 'ancient text')}\n`, 'utf-8');

    await installAgentSkills(dir, 'claude', 'project');

    const content = readFileSync(join(dir, 'CLAUDE.md'), 'utf-8');
    expect(content).toContain(MARKER_START);
    expect(content).not.toContain('v0.0.1');
    expect(content).not.toContain('ancient text');
    expect(content.split(MARKER_START_PREFIX)).toHaveLength(2);
  });
});
