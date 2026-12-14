/**
 * `detectUnmatchedDirectories` — the inverse of `detectAreaDirectories`: which candidate
 * directories found no area, rather than which areas found no directory.
 * `createMissingAreas` needs this list to create one area per directory nobody
 * claimed, sending `readGitRemoteUrl(dir)` as `git_url`.
 *
 * Kept in its own file rather than extending the `describe('area-directories', …)` block in
 * `tests/init-workspace.test.ts`: that file wires up the full `initCommand` mock harness
 * (cloud API mocks, a faked `$HOME`, scripted stdin) that this pure, offline filesystem
 * function needs none of.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { area } from './support/cloud-api-mock.js';
import { detectUnmatchedDirectories, isGitCheckout, listCandidateDirectories } from '../src/area-directories.js';

let root: string;

/** Create `<root>/<name>`, optionally as a git checkout with an `origin` remote. */
function makeDir(name: string, gitUrl?: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  if (gitUrl) {
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(
      join(dir, '.git', 'config'),
      `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${gitUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
      'utf-8',
    );
  }
  return dir;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-area-dirs-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('detectUnmatchedDirectories', () => {
  it('returns nothing when every candidate directory matched an area', () => {
    makeDir('orbitmap-cli');
    makeDir('web', 'git@github.com:acme/web.git');

    const unmatched = detectUnmatchedDirectories(root, [
      area('orbitmap-cli'),
      area('web', { git_url: 'https://github.com/acme/web' }),
    ]);

    expect(unmatched).toEqual([]);
  });

  it('returns every candidate directory when no area matched any of them', () => {
    makeDir('mystery-one');
    makeDir('mystery-two');

    const unmatched = detectUnmatchedDirectories(root, [area('somewhere-else')]);

    expect(unmatched.map((u) => u.name).sort()).toEqual(['mystery-one', 'mystery-two']);
    for (const u of unmatched) {
      expect(u.dir).toBe(join(root, u.name));
    }
  });

  it('returns exactly the one directory left over from a partial match', () => {
    makeDir('orbitmap-cli');
    makeDir('frontend', 'git@github.com:acme/web.git');
    makeDir('mystery');

    const unmatched = detectUnmatchedDirectories(root, [
      area('orbitmap-cli'),
      area('web', { git_url: 'https://github.com/acme/web' }),
    ]);

    expect(unmatched).toHaveLength(1);
    expect(unmatched[0]).toEqual({ dir: join(root, 'mystery'), name: 'mystery' });
  });

  it('never offers a directory already claimed by one area to another, or reports it unmatched', () => {
    makeDir('shared');

    // Both areas would match 'shared' by name; the first consumes it, the second area is
    // simply unmatched (an *area*-side concern, not what this export reports), and the
    // directory itself must not come back as an unmatched *directory*.
    const unmatched = detectUnmatchedDirectories(root, [area('shared'), area('shared-2')]);

    expect(unmatched).toEqual([]);
  });

  it('never reports a directory the SKIP_DIRS list already filtered out', () => {
    makeDir('app');
    makeDir('node_modules');
    makeDir('dist');

    // Sanity-check the premise against the real candidate list before asserting on it.
    expect(listCandidateDirectories(root).map((d) => d.split(/[\\/]/).pop())).toEqual(['app']);

    const unmatched = detectUnmatchedDirectories(root, [area('something-else')]);

    expect(unmatched.map((u) => u.name)).toEqual(['app']);
  });
});

describe('isGitCheckout', () => {
  it('counts a repository and a worktree pointer, not a plain folder or an empty .git directory', () => {
    const repo = makeDir('repo', 'git@github.com:acme/web.git');
    const worktree = makeDir('worktree');
    writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    const masked = makeDir('masked');
    mkdirSync(join(masked, '.git'));
    expect([repo, worktree, makeDir('plain'), masked].map(isGitCheckout)).toEqual([true, true, false, false]);
  });
});
