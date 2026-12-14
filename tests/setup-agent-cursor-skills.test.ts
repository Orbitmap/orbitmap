/**
 * Cursor installs OrbitMap as skills.
 *
 * Cursor (2.4+) loads `<name>/SKILL.md` skills from `.cursor/skills/` and
 * `~/.cursor/skills/` — the latter is the only personal folder it syncs to Cloud Agents.
 * `setup-agent --agent cursor` writes the six skills plus a thin always-on rule
 * (`orbitmap.mdc`, `alwaysApply: true`), removes the inlined block an older CLI wrote into
 * `.cursorrules`, and the `context` refresh keeps the install current.
 *
 * Hermetic: every test works in its own tmpdirs and passes `cwd` / `homeDir` explicitly.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CLI_VERSION,
  CURSOR_RULE_FRONTMATTER,
  MARKER_START,
  MARKER_START_PREFIX,
  SKILLS,
  THIN_HOOK_SKILLS,
  buildGenericBlock,
  buildSkillFile,
} from '../src/agent-instructions.js';
import {
  CURSOR_CLOUD_SYNC_NOTE,
  detectInstall,
  installAgentSkills,
  removeInstall,
} from '../src/commands/setup-agent.js';
import { refreshStaleInstalls } from '../src/install-refresh.js';

let dir: string;
let home: string;
let configHome: string;
let logs: string[];
let savedConfigHome: string | undefined;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-cursor-skills-')));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-cursor-skills-home-')));
  configHome = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-cursor-skills-cfg-')));
  savedConfigHome = process.env['ORBITMAP_CONFIG_HOME'];
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedConfigHome === undefined) delete process.env['ORBITMAP_CONFIG_HOME'];
  else process.env['ORBITMAP_CONFIG_HOME'] = savedConfigHome;
  for (const d of [dir, home, configHome]) rmSync(d, { recursive: true, force: true });
});

const output = (): string => logs.join('\n');
const read = (file: string): string => readFileSync(file, 'utf-8');

function expectSkillsCurrent(skillsDir: string): void {
  for (const skill of SKILLS) {
    expect(read(join(skillsDir, skill.name, 'SKILL.md'))).toBe(buildSkillFile(skill));
  }
}

describe('setup-agent --agent cursor', () => {
  it('user scope: six skills in ~/.cursor/skills, an always-apply rule, the Cloud sync note, nothing in the project', async () => {
    await installAgentSkills(dir, 'cursor', 'user', { homeDir: home });

    expectSkillsCurrent(join(home, '.cursor', 'skills'));
    const rule = read(join(home, '.cursor', 'rules', 'orbitmap.mdc'));
    expect(rule.startsWith(CURSOR_RULE_FRONTMATTER + MARKER_START)).toBe(true);
    expect(rule).toContain(THIN_HOOK_SKILLS);
    expect(existsSync(join(dir, '.cursor'))).toBe(false);
    expect(existsSync(join(dir, '.cursorrules'))).toBe(false);
    expect(existsSync(join(home, '.cursor', 'hooks.json'))).toBe(false);
    expect(output()).toContain(CURSOR_CLOUD_SYNC_NOTE);
  });

  it('project scope: committable .cursor/skills + .cursor/rules/orbitmap.mdc naming Cursor’s own folders', async () => {
    await installAgentSkills(dir, 'cursor', 'project', { homeDir: home });

    expectSkillsCurrent(join(dir, '.cursor', 'skills'));
    const rule = read(join(dir, '.cursor', 'rules', 'orbitmap.mdc'));
    expect(rule.startsWith(CURSOR_RULE_FRONTMATTER)).toBe(true);
    expect(rule).toContain('`.cursor/skills/`');
    expect(rule).toContain('`orbitmap setup-agent --agent cursor --scope user`');
    expect(existsSync(join(dir, '.agents'))).toBe(false);
    expect(existsSync(join(home, '.cursor'))).toBe(false);
    expect(output()).not.toContain(CURSOR_CLOUD_SYNC_NOTE);
  });

  it('removes the block an older CLI inlined into .cursorrules and keeps the user’s own rules', async () => {
    writeFileSync(join(dir, '.cursorrules'), `# my rules\n\n${buildGenericBlock()}\n`, 'utf-8');

    await installAgentSkills(dir, 'cursor', 'project', { homeDir: home });

    expect(read(join(dir, '.cursorrules'))).toBe('# my rules\n');
    expect(output()).toContain('Removed the old OrbitMap block from .cursorrules.');
  });

  it('uninstall finds and removes the project install and a leftover .cursorrules block, leaving no .cursor folder', async () => {
    await installAgentSkills(dir, 'cursor', 'project', { homeDir: home });
    writeFileSync(join(dir, '.cursorrules'), `${buildGenericBlock()}\n`, 'utf-8');

    const install = detectInstall(dir, 'cursor', 'project', home, {});
    expect(install?.legacyConfigPath).toBe(join(dir, '.cursorrules'));
    removeInstall(install!);

    expect(existsSync(join(dir, '.cursor'))).toBe(false);
    expect(existsSync(join(dir, '.cursorrules'))).toBe(false);
  });
});

describe('Cursor install end to end', () => {
  it('install at user scope → goes stale → context refresh rewrites it → uninstall removes it', async () => {
    await installAgentSkills(dir, 'cursor', 'user', { homeDir: home });
    const skillsDir = join(home, '.cursor', 'skills');
    const rulePath = join(home, '.cursor', 'rules', 'orbitmap.mdc');

    // An older CLI's install: outdated marker and skill text.
    writeFileSync(rulePath, read(rulePath).replace(MARKER_START, `${MARKER_START_PREFIX} v0.1.0 -->`), 'utf-8');
    writeFileSync(join(skillsDir, SKILLS[0]!.name, 'SKILL.md'), 'outdated\n', 'utf-8');

    const lines: string[] = [];
    const result = refreshStaleInstalls({ cwd: dir, homeDir: home, env: {}, log: (l) => lines.push(l) });

    expect(result.refreshed).toEqual(['~/.cursor']);
    expect(lines.join('\n')).toContain(`Updated the OrbitMap skills to v${CLI_VERSION}`);
    expectSkillsCurrent(skillsDir);
    expect(read(rulePath).startsWith(CURSOR_RULE_FRONTMATTER + MARKER_START)).toBe(true);

    const install = detectInstall(dir, 'cursor', 'user', home, {});
    expect(install?.skillDirs).toHaveLength(SKILLS.length);
    removeInstall(install!);
    expect(existsSync(join(home, '.cursor'))).toBe(false);
  });
});

describe('Cursor run from $HOME, where the project and user installs are the same files', () => {
  it('context refresh keeps the user-scope rule text, not the project caveat', async () => {
    await installAgentSkills(home, 'cursor', 'user', { homeDir: home });
    const rulePath = join(home, '.cursor', 'rules', 'orbitmap.mdc');
    const userRule = read(rulePath);
    writeFileSync(rulePath, userRule.replace(MARKER_START, `${MARKER_START_PREFIX} v0.1.0 -->`), 'utf-8');

    refreshStaleInstalls({ cwd: home, homeDir: home, env: {}, log: () => {} });

    expect(read(rulePath)).toBe(userRule);
  });

  it('a user-scope install run from $HOME removes an old ~/.cursorrules block', async () => {
    writeFileSync(join(home, '.cursorrules'), `# mine\n\n${buildGenericBlock()}\n`, 'utf-8');

    await installAgentSkills(home, 'cursor', 'user', { homeDir: home });

    expect(read(join(home, '.cursorrules'))).toBe('# mine\n');
  });

  it('uninstall at user scope also finds an old ~/.cursorrules block', async () => {
    writeFileSync(join(home, '.cursorrules'), `${buildGenericBlock()}\n`, 'utf-8');

    const install = detectInstall(home, 'cursor', 'user', home, {});
    expect(install?.legacyConfigPath).toBe(join(home, '.cursorrules'));
  });
});
