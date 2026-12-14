/**
 * Codex installs real skills, in the places Codex actually reads them.
 *
 * Codex CLI discovers skills exactly like Claude Code — `<name>/SKILL.md` with the same
 * frontmatter. An older CLI concatenated all six skill bodies into `~/.codex/AGENTS.md`
 * (always-on context); that inlined install is migrated in place.
 *
 * The install is driven by the agent table, not by the name "claude": every agent with a
 * `skillsDir` gets the skill files plus the thin hook, every agent without one keeps the
 * inlined fallback. Verified on codex-cli 0.154.0: Codex reads project skills from
 * `<repo>/.agents/skills`, user skills from `~/.codex/skills` — or ONLY from
 * `$CODEX_HOME/skills` (with `$CODEX_HOME/AGENTS.md`) when `CODEX_HOME` is set — and
 * discovers a project hook in `<repo>/.codex/hooks.json`. So Codex gets real skills at both
 * scopes, rooted at `CODEX_HOME` when it is set.
 *
 * Hermetic like tests/setup-agent-hook-entry.test.ts: every test works in its own tmpdirs
 * and passes `cwd` / `homeDir` (and, where it matters, `env`) explicitly; nothing reads or
 * writes the real `~/.codex`, `$CODEX_HOME` or `~/.claude`.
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
  MARKER_END,
  MARKER_START_PREFIX,
  SKILLS,
  THIN_HOOK_GENERIC,
  THIN_HOOK_SKILLS,
  buildGenericBlock,
  buildSkillFile,
  buildSkillsBlock,
  skillScopeCaveatProject,
} from '../src/agent-instructions.js';
import {
  EMIT_INSTRUCTIONS_COMMAND,
  detectInstall,
  detectProjectInstall,
  installAgentSkills,
  resolveHookSettingsPath,
  resolveInstallTarget,
} from '../src/commands/setup-agent.js';

let dir: string;
let home: string;
let logs: string[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-codex-skills-')));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-codex-skills-home-')));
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

/** Absolute path of one installed skill file. */
function skillFile(root: string, name: string): string {
  return join(root, name, 'SKILL.md');
}

/**
 * A line that only ever appears in an INLINED skill body — the longest line of the core
 * skill. Derived, not hard-coded, so a rewrite of the skill text cannot silently turn this
 * into an assertion about a string that does not exist.
 */
const BODY_LINE = SKILLS[0]!.body.split('\n').reduce((a, b) => (b.length > a.length ? b : a));

// ── The agent table: where an install lands ────────────────────────────────────

describe('resolveInstallTarget — the skills directory comes from the table, not from "claude"', () => {

  it('claude at user scope → ~/.claude/skills + ~/.claude/CLAUDE.md', () => {
    expect(resolveInstallTarget('claude', 'user', dir, home)).toEqual({
      scope: 'user',
      requestedScope: 'user',
      skillsDir: join(home, '.claude', 'skills'),
      configPath: join(home, '.claude', 'CLAUDE.md'),
    });
  });

  it('claude at project scope → ./.claude/skills + ./CLAUDE.md', () => {
    expect(resolveInstallTarget('claude', 'project', dir, home)).toEqual({
      scope: 'project',
      requestedScope: 'project',
      skillsDir: join(dir, '.claude', 'skills'),
      configPath: join(dir, 'CLAUDE.md'),
    });
  });

  it('codex at user scope → ~/.codex/skills + ~/.codex/AGENTS.md', () => {
    expect(resolveInstallTarget('codex', 'user', dir, home, {})).toEqual({
      scope: 'user',
      requestedScope: 'user',
      skillsDir: join(home, '.codex', 'skills'),
      configPath: join(home, '.codex', 'AGENTS.md'),
    });
  });

  it('codex at project scope → ./.agents/skills + ./AGENTS.md (its documented project dir)', () => {
    expect(resolveInstallTarget('codex', 'project', dir, home, {})).toEqual({
      scope: 'project',
      requestedScope: 'project',
      skillsDir: join(dir, '.agents', 'skills'),
      configPath: join(dir, 'AGENTS.md'),
    });
  });

  it('gemini at user scope → its config file, still no skills directory', () => {
    expect(resolveInstallTarget('gemini', 'user', dir, home)).toEqual({
      scope: 'user',
      requestedScope: 'user',
      skillsDir: null,
      configPath: join(home, '.gemini', 'GEMINI.md'),
    });
  });

  it('generic degrades the same way, into ./AGENTS.md', () => {
    expect(resolveInstallTarget('generic', 'user', dir, home)).toEqual({
      scope: 'project',
      requestedScope: 'user',
      skillsDir: null,
      configPath: join(dir, 'AGENTS.md'),
    });
  });
});

// ── Codex, user scope: the skills are actually installed ───────────────────────

describe('Codex user-scope install writes the skill files', () => {
  it('installs every skill from SKILLS into ~/.codex/skills, with its reference files', async () => {
    await installAgentSkills(dir, 'codex', 'user', { homeDir: home });

    const skillsDir = join(home, '.codex', 'skills');
    expect(SKILLS.length).toBe(6);
    for (const skill of SKILLS) {
      expect(existsSync(skillFile(skillsDir, skill.name)), `missing ${skill.name}/SKILL.md`).toBe(
        true,
      );
    }
    expect(
      existsSync(join(skillsDir, 'orbitmap-execute', 'references', 'worker-contract.md')),
    ).toBe(true);
  });

  it('each SKILL.md is the real skill, byte-for-byte — not a stub or a pointer', async () => {
    await installAgentSkills(dir, 'codex', 'user', { homeDir: home });

    const skillsDir = join(home, '.codex', 'skills');
    for (const skill of SKILLS) {
      expect(readFileSync(skillFile(skillsDir, skill.name), 'utf-8')).toBe(buildSkillFile(skill));
    }
  });

  it('writes nothing into the project directory', async () => {
    await installAgentSkills(dir, 'codex', 'user', { homeDir: home });

    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(dir, 'skills'))).toBe(false);
    expect(existsSync(join(dir, '.codex'))).toBe(false);
  });
});

// ── Codex, user scope: AGENTS.md is the thin hook, not the dump ────────────────

describe('~/.codex/AGENTS.md carries the thin skills hook', () => {
  it('holds the skills hook between the markers and no inlined body', async () => {
    await installAgentSkills(dir, 'codex', 'user', { homeDir: home });

    const content = readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf-8');
    expect(content).toContain(buildSkillsBlock('user'));
    expect(content).toContain(THIN_HOOK_SKILLS);
    expect(content).not.toContain(THIN_HOOK_GENERIC);
    expect(content).not.toContain(BODY_LINE);
    expect(content).not.toContain('## Command reference');

    const start = content.indexOf(MARKER_START_PREFIX);
    const end = content.indexOf(MARKER_END);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(content.slice(start, end)).toContain(THIN_HOOK_SKILLS);
  });
});

// ── Migration: an existing inlined install is replaced in place ────────────────

describe('migrating an existing inlined Codex install', () => {
  const TOP = '# My own AGENTS.md\n\nAlways run `make check` before finishing.';
  const BOTTOM = '## House rules\n\nNo force-pushes to main. Ever.';

  function seedInlinedInstall(): string {
    const parent = join(home, '.codex');
    const file = join(parent, 'AGENTS.md');
    mkdirSync(parent, { recursive: true });
    writeFileSync(file, `${TOP}\n\n${buildGenericBlock()}\n\n${BOTTOM}\n`, 'utf-8');
    return file;
  }

  it('replaces the inlined bodies with the thin hook and keeps the user text verbatim', async () => {
    const file = seedInlinedInstall();
    const before = readFileSync(file, 'utf-8');
    expect(before).toContain(BODY_LINE); // precondition: the dump really is there

    await installAgentSkills(dir, 'codex', 'user', { homeDir: home });

    const after = readFileSync(file, 'utf-8');
    expect(after).toContain(buildSkillsBlock('user'));
    expect(after).not.toContain(BODY_LINE);
    expect(after).not.toContain(THIN_HOOK_GENERIC);
    expect(after).toContain(TOP);
    expect(after).toContain(BOTTOM);
    expect(after.indexOf(TOP)).toBeLessThan(after.indexOf(MARKER_START_PREFIX));
    expect(after.indexOf(BOTTOM)).toBeGreaterThan(after.indexOf(MARKER_END));
  });
});

// ── Codex, project scope: real skills in .agents/skills, hook in .codex/ ───────

describe('Codex project-scope install', () => {
  it('installs every skill under ./.agents/skills, byte-for-byte, with reference files', async () => {
    await installAgentSkills(dir, 'codex', 'project', { homeDir: home });

    const skillsDir = join(dir, '.agents', 'skills');
    expect(SKILLS.length).toBe(6);
    for (const skill of SKILLS) {
      expect(readFileSync(skillFile(skillsDir, skill.name), 'utf-8')).toBe(buildSkillFile(skill));
    }
    expect(
      existsSync(join(skillsDir, 'orbitmap-execute', 'references', 'worker-contract.md')),
    ).toBe(true);
  });

  it('writes the thin block into ./AGENTS.md, no inlined skill bodies, with the Codex caveat', async () => {
    await installAgentSkills(dir, 'codex', 'project', { homeDir: home });

    const content = readFileSync(join(dir, 'AGENTS.md'), 'utf-8');
    expect(content).toContain(buildSkillsBlock('project', 'codex'));
    expect(content).toContain(skillScopeCaveatProject('codex'));
    expect(content).toContain('.agents/skills/');
    expect(content).not.toContain('.claude/skills/');
    expect(content).not.toContain(THIN_HOOK_GENERIC);
    expect(content).not.toContain(BODY_LINE);
  });

  it('writes the relay hook into ./.codex/hooks.json', async () => {
    await installAgentSkills(dir, 'codex', 'project', { homeDir: home });

    const hooks = JSON.parse(readFileSync(join(dir, '.codex', 'hooks.json'), 'utf-8')) as {
      hooks: { PostToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    const commands = hooks.hooks.PostToolUse.flatMap((group) => group.hooks.map((h) => h.command));
    expect(commands).toEqual([EMIT_INSTRUCTIONS_COMMAND]);
  });

  it('writes nothing into the home directory, and never a .codex/skills', async () => {
    await installAgentSkills(dir, 'codex', 'project', { homeDir: home });

    expect(existsSync(join(home, '.codex'))).toBe(false);
    expect(existsSync(join(dir, '.codex', 'skills'))).toBe(false);
    expect(existsSync(join(dir, 'skills'))).toBe(false);
  });
});

// ── Codex, user scope: CODEX_HOME relocates the whole user root ────────────────

describe('CODEX_HOME', () => {
  let codexHome: string;

  beforeEach(() => {
    codexHome = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-codex-skills-codexhome-')));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(codexHome, { recursive: true, force: true });
  });

  it('set → the user root is CODEX_HOME (skills, AGENTS.md)', () => {
    expect(resolveInstallTarget('codex', 'user', dir, home, { CODEX_HOME: codexHome })).toEqual({
      scope: 'user',
      requestedScope: 'user',
      skillsDir: join(codexHome, 'skills'),
      configPath: join(codexHome, 'AGENTS.md'),
    });
  });

  it('empty string → ignored, ~/.codex', () => {
    expect(resolveInstallTarget('codex', 'user', dir, home, { CODEX_HOME: '' }).configPath).toBe(
      join(home, '.codex', 'AGENTS.md'),
    );
  });

  it('unset → ~/.codex', () => {
    expect(resolveInstallTarget('codex', 'user', dir, home, {}).skillsDir).toBe(
      join(home, '.codex', 'skills'),
    );
  });

  it('relative → ignored, ~/.codex (never resolved against the current directory)', () => {
    const target = resolveInstallTarget('codex', 'user', dir, home, { CODEX_HOME: 'my-codex' });
    expect(target.skillsDir).toBe(join(home, '.codex', 'skills'));
    expect(target.configPath).toBe(join(home, '.codex', 'AGENTS.md'));
  });

  it('does not move the project-scope install', () => {
    expect(
      resolveInstallTarget('codex', 'project', dir, home, { CODEX_HOME: codexHome }).skillsDir,
    ).toBe(join(dir, '.agents', 'skills'));
  });

  it('does not affect Claude at either scope', () => {
    const env = { CODEX_HOME: codexHome, CLAUDE_HOME: codexHome };
    expect(resolveInstallTarget('claude', 'user', dir, home, env).skillsDir).toBe(
      join(home, '.claude', 'skills'),
    );
    expect(resolveInstallTarget('claude', 'project', dir, home, env).skillsDir).toBe(
      join(dir, '.claude', 'skills'),
    );
  });

  it('the hook follows the root: CODEX_HOME/hooks.json at user scope', () => {
    const target = resolveInstallTarget('codex', 'user', dir, home, { CODEX_HOME: codexHome });
    expect(resolveHookSettingsPath('codex', target)).toBe(join(codexHome, 'hooks.json'));
  });

  it('installs skills, AGENTS.md and hooks.json under CODEX_HOME and nothing under ~/.codex', async () => {
    await installAgentSkills(dir, 'codex', 'user', {
      homeDir: home,
      env: { CODEX_HOME: codexHome },
    });

    for (const skill of SKILLS) {
      expect(readFileSync(skillFile(join(codexHome, 'skills'), skill.name), 'utf-8')).toBe(
        buildSkillFile(skill),
      );
    }
    expect(readFileSync(join(codexHome, 'AGENTS.md'), 'utf-8')).toContain(buildSkillsBlock('user'));
    expect(readFileSync(join(codexHome, 'hooks.json'), 'utf-8')).toContain(EMIT_INSTRUCTIONS_COMMAND);
    expect(existsSync(join(home, '.codex'))).toBe(false);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
  });

  it('detectInstall finds the CODEX_HOME install with the same env', async () => {
    const env = { CODEX_HOME: codexHome };
    await installAgentSkills(dir, 'codex', 'user', { homeDir: home, env });

    const found = detectInstall(dir, 'codex', 'user', home, env);
    expect(found?.configPath).toBe(join(codexHome, 'AGENTS.md'));
    expect(found?.settingsPath).toBe(join(codexHome, 'hooks.json'));
    expect(found?.skillDirs).toHaveLength(SKILLS.length);
    expect(detectInstall(dir, 'codex', 'user', home, {})).toBeNull();
  });

  it('an explicit homeDir ignores a CODEX_HOME exported by the process environment', async () => {
    vi.stubEnv('CODEX_HOME', codexHome);

    await installAgentSkills(dir, 'codex', 'user', { homeDir: home });

    expect(existsSync(join(home, '.codex', 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(codexHome, 'AGENTS.md'))).toBe(false);
  });
});

// ── The inlined fallback still holds for agents with no skills directory ───────

describe('agents without a skills directory keep the inlined block', () => {
  it('gemini at user scope gets the full block in ~/.gemini/GEMINI.md', async () => {
    await installAgentSkills(dir, 'gemini', 'user', { homeDir: home });

    const content = readFileSync(join(home, '.gemini', 'GEMINI.md'), 'utf-8');
    expect(content).toContain(THIN_HOOK_GENERIC);
    expect(content).toContain(BODY_LINE);
    expect(content).not.toContain(THIN_HOOK_SKILLS);
    expect(existsSync(join(home, '.gemini', 'skills'))).toBe(false);
    expect(existsSync(join(dir, '.gemini'))).toBe(false);
  });

  it('generic at project scope gets the full block in ./AGENTS.md', async () => {
    await installAgentSkills(dir, 'generic', 'project', { homeDir: home });

    const content = readFileSync(join(dir, 'AGENTS.md'), 'utf-8');
    expect(content).toContain(THIN_HOOK_GENERIC);
    expect(content).toContain(BODY_LINE);
    expect(existsSync(join(dir, 'skills'))).toBe(false);
    expect(existsSync(join(dir, '.claude'))).toBe(false);
  });

});

// ── Claude is untouched by the generalisation ──────────────────────────────────

describe('Claude installs exactly as before', () => {
  it('user scope: six skills + references under ~/.claude, thin block in CLAUDE.md', async () => {
    await installAgentSkills(dir, 'claude', 'user', { homeDir: home });

    const skillsDir = join(home, '.claude', 'skills');
    for (const skill of SKILLS) {
      expect(readFileSync(skillFile(skillsDir, skill.name), 'utf-8')).toBe(buildSkillFile(skill));
    }
    expect(
      existsSync(join(skillsDir, 'orbitmap-execute', 'references', 'worker-contract.md')),
    ).toBe(true);

    const content = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(content).toContain(buildSkillsBlock('user'));
    expect(content).not.toContain(BODY_LINE);
    expect(content).not.toContain(skillScopeCaveatProject('claude'));
  });

  it('project scope: the same files in the project, block carrying the scope caveat', async () => {
    await installAgentSkills(dir, 'claude', 'project', { homeDir: home });

    const skillsDir = join(dir, '.claude', 'skills');
    for (const skill of SKILLS) {
      expect(readFileSync(skillFile(skillsDir, skill.name), 'utf-8')).toBe(buildSkillFile(skill));
    }
    expect(
      existsSync(join(skillsDir, 'orbitmap-execute', 'references', 'worker-contract.md')),
    ).toBe(true);

    const content = readFileSync(join(dir, 'CLAUDE.md'), 'utf-8');
    expect(content).toContain(buildSkillsBlock('project'));
    expect(content).toContain(buildSkillsBlock('project', 'claude'));
    expect(content).toContain(skillScopeCaveatProject('claude'));
    expect(content).not.toContain('.agents/skills/');
    expect(content).not.toContain(BODY_LINE);
    expect(existsSync(join(home, '.claude'))).toBe(false);
  });
});

// ── Stale-install detection finds a Codex project install ─────────────────────

describe('detectProjectInstall for codex', () => {
  it('ignores a user-scope install — nothing of it lives in the project', async () => {
    await installAgentSkills(dir, 'codex', 'user', { homeDir: home });

    expect(detectProjectInstall(dir, 'codex', home)).toBeNull();
  });

  it('ignores an AGENTS.md that is not ours', () => {
    writeFileSync(join(dir, 'AGENTS.md'), '# Someone else’s instructions\n', 'utf-8');

    expect(detectProjectInstall(dir, 'codex', home)).toBeNull();
  });
});
