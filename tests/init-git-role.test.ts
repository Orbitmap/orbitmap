/**
 * `pickDefaultRole` (`src/commands/init.ts`) — the `.git`-presence rungs.
 *
 * `pickDefaultRole` decides whether an un-asked `init` treats the current directory as one
 * area's own checkout or as a parent holding several. Area matches alone end in a coin flip on
 * how many areas the workspace has: a directory that is not itself a repository but holds
 * several that are (the umbrella-checkout shape) would land on whichever side of that coin
 * flip the area count happened to be on.
 *
 * Two `.git` rungs sit directly above that fallback, in this order:
 *   1. `cwd` itself is a git checkout (`.git` present, directory or worktree/submodule file
 *      form) → `area`.
 *   2. `cwd` is not a checkout, but two or more of its immediate candidate children are →
 *      `parent`.
 *
 * Every rung above those two — an explicit `--area`, an inherited workspace root, a real area
 * match here or in a child — still has to win, so each higher rung is tested against a `cwd`
 * that would otherwise trip the new git signal the other way.
 *
 * No network, no `os.homedir()` mocking: `pickDefaultRole` only reads a tmpdir it is handed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { pickDefaultRole } = await import('../src/commands/init.js');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbitmap-init-git-role-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** `<root>/<name>`, created as a plain directory. */
function dir(name: string): string {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  return d;
}

/** Turn `d` into a git checkout using the ordinary `.git`-directory form. */
function markAsGitDir(d: string): void {
  mkdirSync(join(d, '.git'), { recursive: true });
  writeFileSync(join(d, '.git', 'HEAD'), 'ref: refs/heads/main\n');
}

/** Turn `d` into a git checkout using the worktree/submodule `.git`-as-a-file form. */
function markAsGitFile(d: string): void {
  writeFileSync(join(d, '.git'), 'gitdir: ../.git/worktrees/example\n', 'utf-8');
}

const AREAS_ONE = [{ id: '1', name: 'Solo', slug: 'solo' }];
const AREAS_TWO = [
  { id: '1', name: 'Solo', slug: 'solo' },
  { id: '2', name: 'Other', slug: 'other' },
];

describe('pickDefaultRole — git-presence rungs', () => {
  it('a git checkout in cwd defaults to area, even with several areas on the workspace', () => {
    markAsGitDir(root);

    const role = pickDefaultRole({
      areas: AREAS_TWO,
      options: {},
      hasInheritedRoot: false,
      matchedHere: false,
      matchedChildren: 0,
      cwd: root,
    });

    expect(role).toBe('area');
  });

  it('the worktree/submodule .git-as-a-file form counts as a checkout too', () => {
    markAsGitFile(root);

    const role = pickDefaultRole({
      areas: AREAS_TWO,
      options: {},
      hasInheritedRoot: false,
      matchedHere: false,
      matchedChildren: 0,
      cwd: root,
    });

    expect(role).toBe('area');
  });

  it('a non-repository directory holding two repositories defaults to parent', () => {
    markAsGitDir(dir('one'));
    markAsGitDir(dir('two'));

    const role = pickDefaultRole({
      // areas.length === 1 would fall back to 'area' on its own — proves the new rung, not
      // the pre-existing fallback, produced the result.
      areas: AREAS_ONE,
      options: {},
      hasInheritedRoot: false,
      matchedHere: false,
      matchedChildren: 0,
      cwd: root,
    });

    expect(role).toBe('parent');
  });

  it('only one git checkout among the children is not enough to lean parent', () => {
    markAsGitDir(dir('one'));
    dir('two'); // not a checkout

    const role = pickDefaultRole({
      areas: AREAS_ONE,
      options: {},
      hasInheritedRoot: false,
      matchedHere: false,
      matchedChildren: 0,
      cwd: root,
    });

    // Falls through to the untouched areas.length === 1 fallback.
    expect(role).toBe('area');
  });

  it('no git signal anywhere still falls back to the areas-count coin flip', () => {
    dir('one');
    dir('two');

    expect(
      pickDefaultRole({
        areas: AREAS_ONE,
        options: {},
        hasInheritedRoot: false,
        matchedHere: false,
        matchedChildren: 0,
        cwd: root,
      }),
    ).toBe('area');

    expect(
      pickDefaultRole({
        areas: AREAS_TWO,
        options: {},
        hasInheritedRoot: false,
        matchedHere: false,
        matchedChildren: 0,
        cwd: root,
      }),
    ).toBe('parent');
  });

  it('an explicit --area still wins over a two-repository umbrella', () => {
    markAsGitDir(dir('one'));
    markAsGitDir(dir('two'));

    const role = pickDefaultRole({
      areas: AREAS_TWO,
      options: { area: 'solo' },
      hasInheritedRoot: false,
      matchedHere: false,
      matchedChildren: 0,
      cwd: root,
    });

    expect(role).toBe('area');
  });

  it('an inherited workspace root still wins over a two-repository umbrella', () => {
    markAsGitDir(dir('one'));
    markAsGitDir(dir('two'));

    const role = pickDefaultRole({
      areas: AREAS_TWO,
      options: {},
      hasInheritedRoot: true,
      matchedHere: false,
      matchedChildren: 0,
      cwd: root,
    });

    expect(role).toBe('area');
  });

  it('a real area match here still wins over a two-repository umbrella', () => {
    markAsGitDir(dir('one'));
    markAsGitDir(dir('two'));

    const role = pickDefaultRole({
      areas: AREAS_TWO,
      options: {},
      hasInheritedRoot: false,
      matchedHere: true,
      matchedChildren: 0,
      cwd: root,
    });

    expect(role).toBe('area');
  });

  it('matched child areas still win over cwd itself being a git checkout', () => {
    markAsGitDir(root);

    const role = pickDefaultRole({
      areas: AREAS_TWO,
      options: {},
      hasInheritedRoot: false,
      matchedHere: false,
      matchedChildren: 1,
      cwd: root,
    });

    expect(role).toBe('parent');
  });
});
