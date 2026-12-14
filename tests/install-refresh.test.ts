/**
 * `orbitmap context` refreshes OrbitMap-written skill installs whose marker is older than
 * the running CLI.
 *
 * Hermetic: a tmpdir per role (cwd, home, OrbitMap config home); `homeDir` and `env` are
 * passed explicitly and `ORBITMAP_CONFIG_HOME` points the lock at the sandbox, so nothing
 * reads or writes the developer's real home.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CLI_VERSION,
  MARKER_END,
  MARKER_START_PREFIX,
  SKILLS,
  buildSkillFile,
  buildSkillsBlock,
} from '../src/agent-instructions.js';
import { writeEmitInstructionsHook } from '../src/commands/setup-agent.js';
import { REFRESH_LOCK_FILENAME, refreshStaleInstalls } from '../src/install-refresh.js';

/** Older than any CLI this suite will ever run against. */
const OLD = '0.16.0';
const NOTICE_PREFIX = `[orbitmap] Updated the OrbitMap skills to v${CLI_VERSION}`;

const BEFORE = '# My own notes\n\nkeep this exactly.\n\n';
const AFTER = '\n\n## More of my notes\n- trailing\n';

function block(version: string | null, body = 'stale body'): string {
  const start = version === null ? `${MARKER_START_PREFIX} -->` : `${MARKER_START_PREFIX} v${version} -->`;
  return `${start}\n${body}\n${MARKER_END}`;
}

let cwd: string;
let home: string;
let configHome: string;
let lines: string[];
let savedConfigHome: string | undefined;

const run = (extra: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) =>
  refreshStaleInstalls({
    cwd: extra.cwd ?? cwd,
    homeDir: home,
    env: extra.env ?? {},
    log: (line) => lines.push(line),
  });

function write(file: string, content: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

const read = (file: string): string => readFileSync(file, 'utf-8');

/** A stale install: a config file wrapped around a block, plus an outdated skill file. */
function seedInstall(skillsDir: string, configPath: string, marker: string | null): void {
  write(configPath, BEFORE + block(marker) + AFTER);
  for (const skill of SKILLS) write(join(skillsDir, skill.name, 'SKILL.md'), 'outdated skill text\n');
}

function expectSkillsCurrent(skillsDir: string): void {
  for (const skill of SKILLS) {
    expect(read(join(skillsDir, skill.name, 'SKILL.md'))).toBe(buildSkillFile(skill));
  }
}

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-refresh-cwd-')));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-refresh-home-')));
  configHome = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-refresh-cfg-')));
  lines = [];
  savedConfigHome = process.env['ORBITMAP_CONFIG_HOME'];
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;
});

afterEach(() => {
  if (savedConfigHome === undefined) delete process.env['ORBITMAP_CONFIG_HOME'];
  else process.env['ORBITMAP_CONFIG_HOME'] = savedConfigHome;
  for (const d of [cwd, home, configHome]) rmSync(d, { recursive: true, force: true });
});

describe('refreshStaleInstalls — stale installs', () => {
  it('rewrites user and project Claude installs, announces once, leaves the rest of the file alone', () => {
    seedInstall(join(home, '.claude', 'skills'), join(home, '.claude', 'CLAUDE.md'), OLD);
    seedInstall(join(cwd, '.claude', 'skills'), join(cwd, 'CLAUDE.md'), OLD);
    // The user already has our hook (old shape, no `if`): it must converge on the current entry.
    write(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'x',
        hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'orbitmap emit-instructions' }] }] },
      }),
    );

    run();

    expectSkillsCurrent(join(home, '.claude', 'skills'));
    expectSkillsCurrent(join(cwd, '.claude', 'skills'));
    expect(read(join(home, '.claude', 'CLAUDE.md'))).toBe(BEFORE + buildSkillsBlock('user', 'claude') + AFTER);
    expect(read(join(cwd, 'CLAUDE.md'))).toBe(BEFORE + buildSkillsBlock('project', 'claude') + AFTER);

    // User hook is current now (a second write is a no-op), user keys survive.
    expect(writeEmitInstructionsHook(join(home, '.claude', 'settings.json'))).toBe('unchanged');
    expect(JSON.parse(read(join(home, '.claude', 'settings.json'))).model).toBe('x');
    // No hook entry at project scope before → none created.
    expect(existsSync(join(cwd, '.claude', 'settings.json'))).toBe(false);

    expect(lines).toEqual([`${NOTICE_PREFIX} (were v${OLD}): ~/.claude, ./.claude`]);
  });

  it('refreshes Codex installs (user via CODEX_HOME, project in .agents) and says "unversioned" for legacy blocks', () => {
    const codexHome = join(home, 'custom-codex');
    seedInstall(join(codexHome, 'skills'), join(codexHome, 'AGENTS.md'), null);
    seedInstall(join(cwd, '.agents', 'skills'), join(cwd, 'AGENTS.md'), OLD);

    run({ env: { CODEX_HOME: codexHome } });

    expectSkillsCurrent(join(codexHome, 'skills'));
    expectSkillsCurrent(join(cwd, '.agents', 'skills'));
    expect(read(join(codexHome, 'AGENTS.md'))).toBe(BEFORE + buildSkillsBlock('user', 'codex') + AFTER);
    expect(read(join(cwd, 'AGENTS.md'))).toBe(BEFORE + buildSkillsBlock('project', 'codex') + AFTER);
    expect(existsSync(join(codexHome, 'hooks.json'))).toBe(false);
    expect(existsSync(join(cwd, '.codex', 'hooks.json'))).toBe(false);

    expect(lines).toEqual([`${NOTICE_PREFIX} (were unversioned): ~/custom-codex, ./.agents`]);
  });

  it('reports the lowest installed version as "were"', () => {
    seedInstall(join(home, '.claude', 'skills'), join(home, '.claude', 'CLAUDE.md'), '0.9.0');
    seedInstall(join(cwd, '.claude', 'skills'), join(cwd, 'CLAUDE.md'), '0.10.0');
    run();
    expect(lines).toEqual([`${NOTICE_PREFIX} (were v0.9.0): ~/.claude, ./.claude`]);
  });

  it('a second run is silent and changes nothing', () => {
    seedInstall(join(home, '.claude', 'skills'), join(home, '.claude', 'CLAUDE.md'), OLD);
    run();
    const after = read(join(home, '.claude', 'CLAUDE.md'));
    lines = [];

    run();

    expect(lines).toEqual([]);
    expect(read(join(home, '.claude', 'CLAUDE.md'))).toBe(after);
  });

  it('writes nothing to stdout', () => {
    seedInstall(join(home, '.claude', 'skills'), join(home, '.claude', 'CLAUDE.md'), OLD);
    const chunks: string[] = [];
    const original = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      run();
    } finally {
      process.stdout.write = original;
    }
    expect(chunks).toEqual([]);
  });

  it('releases the lock when done', () => {
    seedInstall(join(home, '.claude', 'skills'), join(home, '.claude', 'CLAUDE.md'), OLD);
    run();
    expect(existsSync(join(configHome, REFRESH_LOCK_FILENAME))).toBe(false);
  });
});

describe('refreshStaleInstalls — what it leaves alone', () => {
  it('a newer or equal marker is untouched', () => {
    const configPath = join(home, '.claude', 'CLAUDE.md');
    seedInstall(join(home, '.claude', 'skills'), configPath, '999.0.0');
    seedInstall(join(cwd, '.claude', 'skills'), join(cwd, 'CLAUDE.md'), CLI_VERSION);
    const userBefore = read(configPath);
    const projectBefore = read(join(cwd, 'CLAUDE.md'));

    run();

    expect(read(configPath)).toBe(userBefore);
    expect(read(join(cwd, 'CLAUDE.md'))).toBe(projectBefore);
    expect(read(join(home, '.claude', 'skills', SKILLS[0]!.name, 'SKILL.md'))).toBe('outdated skill text\n');
    expect(lines).toEqual([]);
  });

  it('no OrbitMap block -> nothing is written, nothing is created', () => {
    write(join(cwd, 'CLAUDE.md'), '# Just my instructions\n');
    write(join(home, '.codex', 'AGENTS.md'), '# Not ours either\n');

    run();

    expect(read(join(cwd, 'CLAUDE.md'))).toBe('# Just my instructions\n');
    expect(read(join(home, '.codex', 'AGENTS.md'))).toBe('# Not ours either\n');
    expect(existsSync(join(cwd, '.claude'))).toBe(false);
    expect(existsSync(join(home, '.codex', 'skills'))).toBe(false);
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(lines).toEqual([]);
    expect(existsSync(join(configHome, REFRESH_LOCK_FILENAME))).toBe(false);
  });

  it('a START marker without its END is not an install it can rewrite', () => {
    const file = join(cwd, 'CLAUDE.md');
    write(file, `${MARKER_START_PREFIX} v${OLD} -->\nhalf a block\n`);
    run();
    expect(read(file)).toBe(`${MARKER_START_PREFIX} v${OLD} -->\nhalf a block\n`);
    expect(lines).toEqual([]);
  });

  it('no hook entry -> the hook file is not created', () => {
    seedInstall(join(home, '.claude', 'skills'), join(home, '.claude', 'CLAUDE.md'), OLD);
    // A settings.json with other hooks but not ours must survive byte for byte.
    const settings = JSON.stringify({ hooks: { PostToolUse: [] }, theme: 'dark' }, null, 2);
    write(join(cwd, '.claude', 'settings.json'), settings);
    seedInstall(join(cwd, '.claude', 'skills'), join(cwd, 'CLAUDE.md'), OLD);

    run();

    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
    expect(read(join(cwd, '.claude', 'settings.json'))).toBe(settings);
  });

  it('other agents (a stale GEMINI.md) are outside the refresh', () => {
    write(join(cwd, 'GEMINI.md'), block(OLD));
    run();
    expect(read(join(cwd, 'GEMINI.md'))).toBe(block(OLD));
    expect(lines).toEqual([]);
  });
});

describe('refreshStaleInstalls — lock', () => {
  it('a fresh lock held by another process -> skip entirely', () => {
    const configPath = join(home, '.claude', 'CLAUDE.md');
    seedInstall(join(home, '.claude', 'skills'), configPath, OLD);
    const before = read(configPath);
    writeFileSync(join(configHome, REFRESH_LOCK_FILENAME), '');

    run();

    expect(read(configPath)).toBe(before);
    expect(lines).toEqual([]);
    expect(existsSync(join(configHome, REFRESH_LOCK_FILENAME))).toBe(true); // not ours to remove
  });

  it('a lock older than 30s is a leftover: the refresh proceeds and removes it', () => {
    seedInstall(join(home, '.claude', 'skills'), join(home, '.claude', 'CLAUDE.md'), OLD);
    const lock = join(configHome, REFRESH_LOCK_FILENAME);
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);

    run();

    expect(lines).toHaveLength(1);
    expect(read(join(home, '.claude', 'CLAUDE.md'))).toBe(BEFORE + buildSkillsBlock('user', 'claude') + AFTER);
    expect(existsSync(lock)).toBe(false);
  });

  it('creates the OrbitMap home when it does not exist yet', () => {
    const fresh = join(configHome, 'nested', 'orbitmap');
    process.env['ORBITMAP_CONFIG_HOME'] = fresh;
    seedInstall(join(home, '.claude', 'skills'), join(home, '.claude', 'CLAUDE.md'), OLD);
    run();
    expect(lines).toHaveLength(1);
    expect(existsSync(join(fresh, REFRESH_LOCK_FILENAME))).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe('refreshStaleInstalls — failure', () => {
  it('an unwritable skills dir -> the locked failure line, no throw, other installs still refreshed', () => {
    const userConfig = join(home, '.claude', 'CLAUDE.md');
    seedInstall(join(home, '.claude', 'skills'), userConfig, OLD);
    // A regular file where the skills directory must go makes mkdir fail on any platform/user.
    rmSync(join(home, '.claude', 'skills'), { recursive: true, force: true });
    writeFileSync(join(home, '.claude', 'skills'), 'not a directory');
    const userBefore = read(userConfig);
    seedInstall(join(cwd, '.claude', 'skills'), join(cwd, 'CLAUDE.md'), OLD);

    let result: ReturnType<typeof run> | undefined;
    expect(() => {
      result = run();
    }).not.toThrow();

    expect(result?.failed).toEqual(['~/.claude']);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^\[orbitmap\] Could not refresh the OrbitMap skills in ~\/\.claude: .+\. Run `orbitmap setup-agent`\.$/,
    );
    expect(lines[1]).toBe(`${NOTICE_PREFIX} (were v${OLD}): ./.claude`);
    expect(read(userConfig)).toBe(userBefore); // block untouched when the skills could not be written
    expect(read(join(cwd, 'CLAUDE.md'))).toBe(BEFORE + buildSkillsBlock('project', 'claude') + AFTER);
  });
});

describe('refreshStaleInstalls — project scope overlapping user scope (cwd = $HOME)', () => {
  it('refreshes the shared skills dir and hook file once, and names each directory once', () => {
    // cwd === home: the project skills dir (~/.claude/skills) is the user one, and the
    // project Codex hook file (~/.codex/hooks.json) is the user one.
    seedInstall(join(home, '.claude', 'skills'), join(home, '.claude', 'CLAUDE.md'), OLD);
    write(join(home, 'CLAUDE.md'), BEFORE + block(OLD) + AFTER);
    seedInstall(join(home, '.codex', 'skills'), join(home, '.codex', 'AGENTS.md'), OLD);
    write(
      join(home, '.codex', 'hooks.json'),
      JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'orbitmap emit-instructions' }] }] } }),
    );

    const result = run({ cwd: home });

    expectSkillsCurrent(join(home, '.claude', 'skills'));
    expect(read(join(home, '.claude', 'CLAUDE.md'))).toBe(BEFORE + buildSkillsBlock('user', 'claude') + AFTER);
    expect(read(join(home, 'CLAUDE.md'))).toBe(BEFORE + buildSkillsBlock('project', 'claude') + AFTER);
    expect(writeEmitInstructionsHook(join(home, '.codex', 'hooks.json'))).toBe('unchanged');

    expect(result.failed).toEqual([]);
    expect(lines).toEqual([`${NOTICE_PREFIX} (were v${OLD}): ~/.claude, ~/.codex`]);
  });
});
