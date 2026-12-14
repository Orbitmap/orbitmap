/**
 * `orbitmap scan` — the first-proposal read budget as one offline command.
 *
 * Everything here runs against fixture trees built in a temp directory: never the real home,
 * never this repository. The git cases create tiny real repositories (`git init` plus one
 * commit) because the four git reads have no file equivalent and are the one thing `scan`
 * spawns a process for; when `git` is not on PATH they are skipped with a reason rather than
 * failing, so the suite still runs in a git-less container.
 *
 * What is asserted, per the task's test list: the single-repo form, the umbrella form, the
 * no-git form, the thin-CLAUDE.md verdict, note scoring (hits × recency, including the
 * tracked-vs-untracked date case), the line caps, and the `--json` shape.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The real block `init` writes into CLAUDE.md, never a copy of it: the verdict must keep
// discounting OrbitMap's own installation however that text is edited.
import { buildSkillsBlock } from '../src/agent-instructions.js';

const {
  buildScan,
  renderScan,
  scanCommand,
  countNoteKeywords,
  isSubstantialDocument,
  recencyWeight,
  withoutOrbitMapBlock,
} = await import('../src/commands/scan.js');

/** Is `git` usable here? The git-dependent cases skip rather than fail when it is not. */
const GIT_AVAILABLE = ((): boolean => {
  try {
    return spawnSync('git', ['--version'], { encoding: 'utf-8' }).status === 0;
  } catch {
    return false;
  }
})();

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 8, 17, 12, 0, 0);

const temps: string[] = [];

/** A fresh fixture root under the OS temp directory (symlinks resolved, as `init-*` do). */
function makeTemp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-scan-')));
  temps.push(dir);
  return dir;
}

function write(file: string, content: string): string {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content, 'utf-8');
  return file;
}

/** Touch `file` so its mtime is `days` days before {@link NOW}. */
function ageFile(file: string, days: number): void {
  const seconds = (NOW - days * DAY_MS) / 1000;
  utimesSync(file, seconds, seconds);
}

/**
 * Run git in `cwd` with identity and config supplied inline — the fixture repositories must
 * not depend on (or be disturbed by) the machine's own git configuration.
 */
function runGit(cwd: string, args: string[], env: Record<string, string> = {}): void {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.email=scan@example.test',
      '-c',
      'user.name=Scan Fixture',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    { cwd, encoding: 'utf-8', env: { ...process.env, ...env } },
  );
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
}

/** `git init` plus one commit of everything present, optionally dated in the past. */
function initRepo(dir: string, message = 'initial commit', daysAgo?: number): void {
  runGit(dir, ['init', '-q']);
  runGit(dir, ['add', '-A']);
  const env =
    daysAgo === undefined
      ? {}
      : (() => {
          const stamp = new Date(NOW - daysAgo * DAY_MS).toISOString();
          return { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp };
        })();
  runGit(dir, ['commit', '-q', '-m', message], env);
}

/** Make `<root>/<child>` a repository with one commit dated `daysAgo`. */
function initRepoIn(root: string, child: string, daysAgo: number): void {
  const dir = join(root, child);
  mkdirSync(dir, { recursive: true });
  write(join(dir, 'file.txt'), child);
  initRepo(dir, `${child} initial`, daysAgo);
}

/** `count` keyword hits, padded with words the scorer must ignore. */
function noteWith(hits: number, extraLines = 0): string {
  const body = Array.from({ length: hits }, () => 'plan').join(' ');
  const filler = Array.from({ length: extraLines }, (_, index) => `alpha beta gamma ${index}`);
  return [`# Note`, body, ...filler].join('\n');
}

/** Enough real prose that {@link isSubstantialDocument} calls it a readable document. */
function substantialMarkdown(title: string): string {
  const lines = [`# ${title}`];
  for (let index = 0; index < 20; index += 1) {
    lines.push(`This project does something worth describing, sentence ${index}.`);
  }
  return lines.join('\n');
}

afterEach(() => {
  vi.restoreAllMocks();
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('scan — helpers', () => {
  it('counts planning keywords at a word boundary, suffixes included', () => {
    expect(countNoteKeywords('plan')).toBe(1);
    // Suffixed forms count; a word that merely contains one does not.
    expect(countNoteKeywords('plans planning tasks releases')).toBe(4);
    expect(countNoteKeywords('explanation debugging')).toBe(0);
    expect(countNoteKeywords('PLAN Todo RoadMap')).toBe(3);
  });

  it('weights recency in three bands', () => {
    expect(recencyWeight(NOW - 5 * DAY_MS, NOW)).toBe(1);
    expect(recencyWeight(NOW - 60 * DAY_MS, NOW)).toBe(0.5);
    expect(recencyWeight(NOW - 400 * DAY_MS, NOW)).toBe(0.25);
  });

  it('calls a build-commands section thin and real prose substantial', () => {
    expect(isSubstantialDocument('# Build\n\n```\nnpm install\n```\n')).toBe(false);
    // Long enough, but nothing except headings and fenced code.
    const fenced = ['# A', ...Array.from({ length: 20 }, (_, i) => `## H${i}`)].join('\n');
    expect(isSubstantialDocument(fenced)).toBe(false);
    expect(isSubstantialDocument(substantialMarkdown('Thing'))).toBe(true);
  });

  it('discounts OrbitMap’s own block when judging a document', () => {
    const block = buildSkillsBlock('user');
    // Left in, it reads as a documented project — which is the trap: `init` wrote it.
    expect(isSubstantialDocument(block)).toBe(true);
    expect(isSubstantialDocument(withoutOrbitMapBlock(block))).toBe(false);
    // A block cut in half by the CLAUDE.md line cap still goes, markers or not.
    expect(withoutOrbitMapBlock(block.split('\n').slice(0, 6).join('\n')).trim()).toBe('');
    // Only the block: the project's own prose survives.
    expect(withoutOrbitMapBlock(`${substantialMarkdown('Widget')}\n${block}\n`)).toContain(
      'sentence 19',
    );
    expect(
      isSubstantialDocument(withoutOrbitMapBlock(`${substantialMarkdown('Widget')}\n${block}\n`)),
    ).toBe(true);
  });
});

describe('scan — single repository', () => {
  it.skipIf(!GIT_AVAILABLE)(
    'reads CLAUDE.md, README, git state, the stack and the notes',
    () => {
      const root = makeTemp();
      write(join(root, 'CLAUDE.md'), substantialMarkdown('Widget CLI'));
      write(join(root, 'README.md'), substantialMarkdown('Widget'));
      write(
        join(root, 'package.json'),
        JSON.stringify({ name: 'widget', dependencies: { commander: '^12' }, devDependencies: { vitest: '^2' } }),
      );
      write(join(root, 'docs', 'plan.md'), noteWith(12));
      initRepo(root);
      write(join(root, 'scratch.txt'), 'uncommitted');

      const result = buildScan(root, NOW);

      expect(result.umbrella).toBe(false);
      expect(result.children).toEqual([]);
      expect(result.claude_md.map((doc) => doc.path)).toEqual(['CLAUDE.md']);
      expect(result.readme?.path).toBe('README.md');
      expect(result.git).toHaveLength(1);
      expect(result.git[0]?.path).toBe('.');
      expect(result.git[0]?.status).toContain('scratch.txt');
      expect(result.git[0]?.log).toContain('initial commit');
      expect(result.git[0]?.branches).toContain('main');
      expect(result.git[0]?.stashes).toBe('');
      expect(result.stack).toEqual([
        { path: 'package.json', name: 'widget', dependencies: ['commander', 'vitest'] },
      ]);
      expect(result.notes.map((note) => note.path)).toEqual(['docs/plan.md']);
      expect(result.verdict).toBe('scan-complete');

      const text = renderScan(result);
      expect(text).toContain('===== CLAUDE.md =====');
      expect(text).toContain('===== README =====');
      expect(text).toContain('===== Git =====');
      expect(text).toContain('===== Stack =====');
      expect(text).toContain('===== Notes =====');
      expect(text.trimEnd().endsWith('Scan complete.')).toBe(true);
    },
    30_000,
  );

  it('reads the git remote from .git/config without spawning git', () => {
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), substantialMarkdown('Remote'));
    write(
      join(root, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:Orbitmap/widget.git\n',
    );

    const result = buildScan(root, NOW);

    expect(result.git).toHaveLength(1);
    expect(result.git[0]?.remote).toBe('git@github.com:Orbitmap/widget.git');
    expect(renderScan(result)).toContain('origin: git@github.com:Orbitmap/widget.git');
  });

  it('walks CLAUDE.md up to the workspace root and no further', () => {
    const outside = makeTemp();
    // Deliberately above the workspace root: it must never appear in the chain.
    write(join(outside, 'CLAUDE.md'), substantialMarkdown('Outside'));

    const workspace = join(outside, 'workspace');
    write(join(workspace, '.orbitmap', 'config.json'), JSON.stringify({ workspace: 'orbitmap' }));
    write(join(workspace, 'CLAUDE.md'), substantialMarkdown('Workspace'));

    const repo = join(workspace, 'widget');
    write(join(repo, 'CLAUDE.md'), substantialMarkdown('Widget'));

    const result = buildScan(repo, NOW);

    expect(result.claude_md.map((doc) => doc.path)).toEqual(['CLAUDE.md', '../CLAUDE.md']);
    expect(result.claude_md.map((doc) => doc.content).join('\n')).not.toContain('# Outside');
  });

  it('never reads from a .claude directory', () => {
    const root = makeTemp();
    const hidden = join(root, '.claude');
    write(join(hidden, 'CLAUDE.md'), substantialMarkdown('Agent memory'));

    const result = buildScan(hidden, NOW);

    expect(result.claude_md).toEqual([]);
    expect(renderScan(result)).not.toContain('Agent memory');
  });
});

describe('scan — umbrella checkout', () => {
  it.skipIf(!GIT_AVAILABLE)(
    'reads each child repository’s CLAUDE.md and git block',
    () => {
      const root = makeTemp();
      write(join(root, 'CLAUDE.md'), substantialMarkdown('Umbrella'));
      for (const child of ['app', 'cli', 'web']) {
        const dir = join(root, child);
        write(join(dir, 'CLAUDE.md'), substantialMarkdown(`Child ${child}`));
        initRepo(dir, `${child} initial`);
      }
      // Not a checkout, so not a child repository — and never scanned anyway.
      mkdirSync(join(root, 'node_modules'), { recursive: true });

      const result = buildScan(root, NOW);

      expect(result.umbrella).toBe(true);
      // Children are ordered newest commit first; the three commits above can land in
      // different seconds under load, so compare the sets, not the order.
      expect([...result.children].sort()).toEqual(['app', 'cli', 'web']);
      expect(result.claude_md[0]?.path).toBe('CLAUDE.md');
      expect(result.claude_md.map((doc) => doc.path).slice(1).sort()).toEqual([
        'app/CLAUDE.md',
        'cli/CLAUDE.md',
        'web/CLAUDE.md',
      ]);
      expect(result.git.map((block) => block.path)).toEqual(result.children);
      expect(result.git.find((block) => block.path === 'cli')?.log).toContain('cli initial');
      expect(result.verdict).toBe('scan-complete');
    },
    60_000,
  );

  it.skipIf(!GIT_AVAILABLE)(
    'lists children and git blocks by path whatever their commit times',
    () => {
      const root = makeTemp();
      // Recency order (web, cli, app) is the reverse of path order; it must not leak into the output.
      initRepoIn(root, 'app', 3);
      initRepoIn(root, 'cli', 2);
      initRepoIn(root, 'web', 1);

      const result = buildScan(root, NOW);

      expect(result.children).toEqual(['app', 'cli', 'web']);
      expect(result.git.map((block) => block.path)).toEqual(['app', 'cli', 'web']);
    },
    60_000,
  );

  it.skipIf(!GIT_AVAILABLE)(
    'keeps the most recently committed children when over the cap, still listed by path',
    () => {
      const root = makeTemp();
      // 'a' is the stalest and is the one dropped; the kept five come back sorted.
      for (const [child, daysAgo] of [
        ['a', 60],
        ['b', 5],
        ['c', 4],
        ['d', 3],
        ['e', 2],
        ['f', 1],
      ] as const) {
        initRepoIn(root, child, daysAgo);
      }

      const result = buildScan(root, NOW);

      expect(result.children).toEqual(['b', 'c', 'd', 'e', 'f']);
      expect(result.git.map((block) => block.path)).toEqual(['b', 'c', 'd', 'e', 'f']);
    },
    60_000,
  );

  it.skipIf(!GIT_AVAILABLE)(
    'stops at five child repositories',
    () => {
      const root = makeTemp();
      for (const child of ['a', 'b', 'c', 'd', 'e', 'f']) {
        const dir = join(root, child);
        mkdirSync(dir, { recursive: true });
        runGit(dir, ['init', '-q']);
      }

      const result = buildScan(root, NOW);

      expect(result.children).toEqual(['a', 'b', 'c', 'd', 'e']);
      expect(result.git).toHaveLength(5);
    },
    60_000,
  );
});

describe('scan — verdict', () => {
  it('says there is nothing to read in an empty directory', () => {
    const result = buildScan(makeTemp(), NOW);

    expect(result.verdict).toBe('nothing-to-read');
    expect(result.verdict_line).toBe('Nothing to read here.');
    expect(renderScan(result)).toContain('Nothing to read here.');
    expect(renderScan(result)).toContain('No notes matched.');
  });

  it('says there is nothing to read when CLAUDE.md is only build commands', () => {
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), '# Commands\n\n```bash\nnpm install\nnpm test\n```\n');

    const result = buildScan(root, NOW);

    expect(result.verdict).toBe('nothing-to-read');
  });

  it('completes when there is no git but a real CLAUDE.md', () => {
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), substantialMarkdown('No VCS here'));

    const result = buildScan(root, NOW);

    expect(result.git).toEqual([]);
    expect(result.verdict).toBe('scan-complete');
    expect(renderScan(result)).toContain('No git repository here.');
  });

  // ── Substance, not presence ──────────────────────────────────────────────────
  // A `.git` directory is not a signal in itself: if it were, a folder someone had only run
  // `git init` in would come back `scan-complete`, the server would never seed the fallback
  // demo, and the account would finish onboarding with zero missions and zero intents.

  it('says there is nothing to read when a repository has no commits', () => {
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), '# Commands\n\n```bash\nnpm test\n```\n');
    // `.git` without a HEAD: every git read fails, exactly as it does before the first commit.
    write(join(root, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');

    const result = buildScan(root, NOW);

    expect(result.git).toHaveLength(1);
    expect(result.verdict).toBe('nothing-to-read');
  });

  it.skipIf(!GIT_AVAILABLE)(
    'says there is nothing to read in a folder that has only had `git init` run in it',
    () => {
      // The case verbatim: `npx orbitmap init` in a freshly initialised repository
      // with no commits, no README and no package manifest.
      const root = makeTemp();
      runGit(root, ['init', '-q']);

      const result = buildScan(root, NOW);

      expect(result.git).toHaveLength(1);
      expect(result.git[0]?.log).toBeNull();
      expect(result.verdict).toBe('nothing-to-read');
      expect(result.verdict_line).toBe('Nothing to read here.');
    },
    30_000,
  );

  it.skipIf(!GIT_AVAILABLE)(
    'completes on a repository with commits and no documents',
    () => {
      // The guard: this is the "ask the agent what to build" path,
      // and history alone must keep it — no CLAUDE.md, no README, no manifest.
      const root = makeTemp();
      write(join(root, 'src', 'index.js'), 'export const widget = 1;\n');
      initRepo(root, 'initial commit');

      const result = buildScan(root, NOW);

      expect(result.claude_md).toEqual([]);
      expect(result.readme).toBeNull();
      expect(result.stack).toEqual([]);
      expect(result.git[0]?.log).toContain('initial commit');
      expect(result.verdict).toBe('scan-complete');
    },
    30_000,
  );

  it('completes on a package manifest alone, with no commits and no documents', () => {
    const root = makeTemp();
    write(join(root, 'package.json'), JSON.stringify({ name: 'widget', dependencies: {} }));
    write(join(root, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');

    const result = buildScan(root, NOW);

    expect(result.stack.map((entry) => entry.path)).toEqual(['package.json']);
    expect(result.verdict).toBe('scan-complete');
  });

  it('says there is nothing to read in a folder holding only what `init` itself wrote', () => {
    // `init` writes this block into CLAUDE.md — sixteen non-blank lines of prose that say
    // nothing about the project. The CLI must not read its own installation as documentation.
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), `${buildSkillsBlock('user')}\n`);

    const result = buildScan(root, NOW);

    expect(result.claude_md.map((doc) => doc.path)).toEqual(['CLAUDE.md']);
    expect(result.verdict).toBe('nothing-to-read');
  });

  it('still reads a project’s own CLAUDE.md when the OrbitMap block sits beside it', () => {
    const root = makeTemp();
    write(
      join(root, 'CLAUDE.md'),
      `${substantialMarkdown('Widget CLI')}\n\n${buildSkillsBlock('user')}\n`,
    );

    expect(buildScan(root, NOW).verdict).toBe('scan-complete');
  });
});

describe('scan — note scoring', () => {
  it.skipIf(!GIT_AVAILABLE)(
    'ranks by hits × recency, dating tracked files by their last commit',
    () => {
      const root = makeTemp();

      // Committed 400 days ago, but checked out just now: the mtime says "fresh", the commit
      // says "old". The commit date is the one that must win, or a fresh clone would rate
      // every file in the repository as current.
      const tracked = write(join(root, 'tracked-old.md'), noteWith(20));
      initRepo(root, 'old note', 400);
      ageFile(tracked, 0);

      const fresh = write(join(root, 'fresh.md'), noteWith(10));
      ageFile(fresh, 3);

      const mid = write(join(root, 'docs', 'mid.md'), noteWith(8));
      ageFile(mid, 60);

      const low = write(join(root, 'low.md'), noteWith(1));
      ageFile(low, 1);

      const result = buildScan(root, NOW);

      expect(result.notes.map((note) => [note.path, note.score])).toEqual([
        ['fresh.md', 10],
        ['tracked-old.md', 5],
        ['docs/mid.md', 4],
      ]);
      expect(result.notes[1]?.weight).toBe(0.25);
      expect(result.notes.map((note) => note.path)).not.toContain('low.md');
      expect(renderScan(result)).toContain('score 10 = 10 hits × 1');
    },
    30_000,
  );

  it('skips CHANGELOG, LICENSE, files over 2000 lines and what it already printed', () => {
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), substantialMarkdown('Widget'));
    write(join(root, 'README.md'), noteWith(50));
    write(join(root, 'CHANGELOG.md'), noteWith(60));
    write(join(root, 'LICENSE.md'), noteWith(60));
    const huge = write(join(root, 'huge.md'), noteWith(40, 2100));
    ageFile(huge, 1);
    const keeper = write(join(root, 'docs', 'roadmap.md'), noteWith(5));
    ageFile(keeper, 1);

    const result = buildScan(root, NOW);

    expect(result.notes.map((note) => note.path)).toEqual(['docs/roadmap.md']);
  });

  it('prints nothing matched when no markdown carries planning vocabulary', () => {
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), substantialMarkdown('Widget'));
    write(join(root, 'notes.md'), 'alpha beta gamma\n');

    const result = buildScan(root, NOW);

    expect(result.notes).toEqual([]);
    expect(renderScan(result)).toContain('No notes matched.');
  });

  it('reads only the root and one level into docs/', () => {
    const root = makeTemp();
    const deep = write(join(root, 'docs', 'adr', 'deep.md'), noteWith(30));
    ageFile(deep, 1);
    const shallow = write(join(root, 'docs', 'shallow.md'), noteWith(3));
    ageFile(shallow, 1);

    const result = buildScan(root, NOW);

    expect(result.notes.map((note) => note.path)).toEqual(['docs/shallow.md']);
  });
});

describe('scan — line caps', () => {
  it('caps CLAUDE.md at 400 lines, README at 200 and a note at 150', () => {
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), Array.from({ length: 500 }, (_, i) => `claude ${i}`).join('\n'));
    write(join(root, 'README.md'), Array.from({ length: 300 }, (_, i) => `readme ${i}`).join('\n'));
    const note = write(join(root, 'docs', 'plan.md'), noteWith(5, 300));
    ageFile(note, 1);

    const result = buildScan(root, NOW);

    expect(result.claude_md[0]).toMatchObject({ lines: 500, truncated: true });
    expect(result.claude_md[0]?.content.split('\n')).toHaveLength(400);
    expect(result.readme).toMatchObject({ lines: 300, truncated: true });
    expect(result.readme?.content.split('\n')).toHaveLength(200);
    expect(result.notes[0]).toMatchObject({ lines: 302, truncated: true });
    expect(result.notes[0]?.content.split('\n')).toHaveLength(150);
    expect(renderScan(result)).toContain('first 400 of 500 lines');
  });
});

describe('scan — stack', () => {
  it('reads name and dependency keys from every manifest present', () => {
    const root = makeTemp();
    write(
      join(root, 'package.json'),
      JSON.stringify({ name: 'widget', version: '1.0.0', dependencies: { commander: '^12' } }),
    );
    write(
      join(root, 'composer.json'),
      JSON.stringify({ name: 'acme/widget', require: { php: '^8.3', 'laravel/framework': '^12' } }),
    );
    write(
      join(root, 'pyproject.toml'),
      [
        '[project]',
        'name = "widget-mcp"',
        'dependencies = [',
        '  "mcp[cli]>=1.2",',
        '  "httpx>=0.27",',
        ']',
        '',
        '[project.optional-dependencies]',
        'dev = ["pytest>=8", "pytest-asyncio"]',
      ].join('\n'),
    );

    const result = buildScan(root, NOW);

    expect(result.stack).toEqual([
      { path: 'package.json', name: 'widget', dependencies: ['commander'] },
      { path: 'composer.json', name: 'acme/widget', dependencies: ['php', 'laravel/framework'] },
      {
        path: 'pyproject.toml',
        name: 'widget-mcp',
        dependencies: ['mcp', 'httpx', 'pytest', 'pytest-asyncio'],
      },
    ]);
  });
});

describe('scan — command surface', () => {
  it('--json emits the digest as a structured object', async () => {
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), substantialMarkdown('Widget'));
    write(join(root, 'README.md'), substantialMarkdown('Widget readme'));
    // just written: the command weighs a note's age against the real clock, not the fixed NOW
    write(join(root, 'docs', 'plan.md'), noteWith(9));

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await scanCommand({ json: true, cwd: root });

    expect(log).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(log.mock.calls[0]?.[0] as string) as Record<string, unknown>;

    expect(Object.keys(payload).sort()).toEqual([
      'children',
      'claude_md',
      'git',
      'notes',
      'readme',
      'root',
      'stack',
      'umbrella',
      'verdict',
      'verdict_line',
    ]);
    expect(payload['root']).toBe(root);
    expect(payload['verdict']).toBe('scan-complete');
    expect(payload['claude_md']).toEqual([
      expect.objectContaining({ path: 'CLAUDE.md', truncated: false }),
    ]);
    expect(payload['notes']).toEqual([
      expect.objectContaining({ path: 'docs/plan.md', hits: 9, weight: 1, score: 9 }),
    ]);
  });

  it('prints the human digest without --json', async () => {
    const root = makeTemp();
    write(join(root, 'CLAUDE.md'), substantialMarkdown('Widget'));

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await scanCommand({ json: false, cwd: root });

    const text = log.mock.calls[0]?.[0] as string;
    expect(text).toContain(`SCAN ${root}`);
    expect(text).toContain('===== CLAUDE.md =====');
    expect(text.trimEnd().endsWith('Scan complete.')).toBe(true);
  });
});
