/**
 * `.gitignore` handling (ADR 0002 §5).
 *
 * The point of the ADR here is a *scoped* ignore: `<project>/.orbitmap/config.json` is
 * committable, so a blanket `.orbitmap/` entry would silently swallow the
 * very file the change exists to create. Two behaviours follow — write only the machine-local
 * paths, and detect a pre-existing blanket entry so `init` can say something instead of
 * leaving the config untracked.
 *
 * Everything here is filesystem-only (`cwd` is passed explicitly); no config, credentials or
 * network.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureGitignore, gitignoreShadowsProjectConfig } from '../src/doc-cache.js';

const SCOPED_ENTRIES = ['.orbitmap/docs/', '.orbitmap/link.json'];

let root: string;
let originalCwd: string;
let logs: string[];

function gitignore(): string {
  return join(root, '.gitignore');
}

function writeGitignore(contents: string): void {
  writeFileSync(gitignore(), contents, 'utf-8');
}

function readGitignore(): string {
  return readFileSync(gitignore(), 'utf-8');
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-ignore-')));
  originalCwd = process.cwd();
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

describe('ensureGitignore', () => {
  it('writes the scoped entries and never a blanket .orbitmap/', () => {
    expect(ensureGitignore(undefined, root)).toEqual(SCOPED_ENTRIES);

    const lines = readGitignore().split('\n').filter(Boolean);
    expect(lines).toEqual(SCOPED_ENTRIES);
    expect(lines).not.toContain('.orbitmap/');
    expect(lines).not.toContain('.orbitmap');
    // …and therefore the project's own config file is not shadowed.
    expect(gitignoreShadowsProjectConfig(root)).toBe(false);
  });

  it('is idempotent: a re-run writes nothing and reports nothing', () => {
    ensureGitignore(undefined, root);
    const before = readGitignore();

    expect(ensureGitignore(undefined, root)).toEqual([]);
    expect(readGitignore()).toBe(before);
  });

  it('appends only the entries that are actually missing', () => {
    writeGitignore('node_modules/\n.orbitmap/docs/\n');

    expect(ensureGitignore(undefined, root)).toEqual(['.orbitmap/link.json']);
    expect(readGitignore()).toBe('node_modules/\n.orbitmap/docs/\n.orbitmap/link.json\n');
  });

  it('adds the missing newline before appending to a file that lacks one', () => {
    writeGitignore('node_modules/');
    ensureGitignore(['.mcp.json'], root);
    expect(readGitignore()).toBe('node_modules/\n.mcp.json\n');
  });

  it('recognises an existing entry regardless of surrounding whitespace', () => {
    writeGitignore('  .orbitmap/docs/  \n\t.orbitmap/link.json\n');
    expect(ensureGitignore(undefined, root)).toEqual([]);
  });

  it('handles CRLF files without duplicating entries', () => {
    writeGitignore('node_modules/\r\n.orbitmap/docs/\r\n');
    expect(ensureGitignore(undefined, root)).toEqual(['.orbitmap/link.json']);
  });

  it('accepts an explicit entry list (this is how a local workspace ignores its lock file)', () => {
    expect(ensureGitignore(['/.lock'], root)).toEqual(['/.lock']);
    expect(readGitignore()).toBe('/.lock\n');
    expect(ensureGitignore(['/.lock'], root)).toEqual([]);
  });

  it('writes into the cwd it is given, not the process cwd', () => {
    const other = join(root, 'other');
    mkdirSync(other, { recursive: true });

    ensureGitignore(undefined, other);

    expect(existsSync(join(other, '.gitignore'))).toBe(true);
    expect(existsSync(gitignore())).toBe(false);
  });
});

describe('gitignoreShadowsProjectConfig', () => {
  it('is false when there is no .gitignore at all', () => {
    expect(gitignoreShadowsProjectConfig(root)).toBe(false);
  });

  it('is false for the scoped entries and unrelated patterns', () => {
    writeGitignore('node_modules/\n.orbitmap/docs/\n.orbitmap/link.json\n.orbitmapx/\n');
    expect(gitignoreShadowsProjectConfig(root)).toBe(false);
  });

  it.each([
    '.orbitmap',
    '.orbitmap/',
    '.orbitmap/*',
    '.orbitmap/**',
    '/.orbitmap',
    '/.orbitmap/',
    '/.orbitmap/*',
    '**/.orbitmap/',
    '**/.orbitmap/**',
  ])('detects the blanket form %j', (pattern) => {
    writeGitignore(`node_modules/\n${pattern}\n`);
    expect(gitignoreShadowsProjectConfig(root)).toBe(true);
  });

  it('strips trailing whitespace and comments before matching', () => {
    writeGitignore('.orbitmap/   \n');
    expect(gitignoreShadowsProjectConfig(root)).toBe(true);

    writeGitignore('.orbitmap/ # the doc cache\n');
    expect(gitignoreShadowsProjectConfig(root)).toBe(true);
  });

  it('is false when the user already negated the config file', () => {
    writeGitignore('.orbitmap/\n!.orbitmap/config.json\n');
    expect(gitignoreShadowsProjectConfig(root)).toBe(false);

    writeGitignore('/.orbitmap/\n!/.orbitmap/config.json\n');
    expect(gitignoreShadowsProjectConfig(root)).toBe(false);
  });

  it('does not treat a comment mentioning the directory as a rule', () => {
    writeGitignore('# .orbitmap/ used to be ignored here\n.orbitmap/docs/\n');
    expect(gitignoreShadowsProjectConfig(root)).toBe(false);
  });
});
