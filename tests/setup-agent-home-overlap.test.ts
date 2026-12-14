/**
 * `setup-agent --scope user` run from $HOME: the project and user install targets overlap.
 *
 * With cwd = $HOME the PROJECT-scope paths (`<cwd>/.claude/…`, Codex `<cwd>/.codex/hooks.json`)
 * ARE the user-scope ones, so the post-install stale-project check must not report the install
 * it has just written as an older project install — the interactive "Remove it? [Y/n]"
 * prompt (default yes) would delete the live user install, hooks included. The stale-install
 * detection in an ordinary project directory is covered in tests/init-skills.test.ts.
 *
 * Hermetic: every test works in its own tmpdirs and passes `homeDir` / `env` explicitly;
 * nothing reads or writes the real `~/.claude`, `~/.codex` or `$CODEX_HOME`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';

import {
  detectProjectInstall,
  installAgentSkills,
  projectScopeIsUserScope,
  resolveInstallTarget,
} from '../src/commands/setup-agent.js';

let home: string;
let other: string;
let logs: string[];
let createInterface: ReturnType<typeof vi.spyOn>;
let stdinWasTTY: unknown;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-overlap-home-')));
  other = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-overlap-proj-')));
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});

  // A human is "watching": the interactive prompt WOULD be reached if the code asked.
  stdinWasTTY = process.stdin.isTTY;
  (process.stdin as { isTTY?: unknown }).isTTY = true;
  // The prompt answers like a user pressing Enter — the default is YES, i.e. delete.
  createInterface = vi.spyOn(readline, 'createInterface').mockImplementation((() => ({
    question: (_q: string, cb: (answer: string) => void) => cb(''),
    close: () => {},
  })) as unknown as typeof readline.createInterface);
});

afterEach(() => {
  (process.stdin as { isTTY?: unknown }).isTTY = stdinWasTTY;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

const output = (): string => logs.join('\n');

describe('projectScopeIsUserScope', () => {
  it('claude: true at $HOME, false in another directory', () => {
    expect(projectScopeIsUserScope('claude', home, home, {})).toBe(true);
    expect(projectScopeIsUserScope('claude', other, home, {})).toBe(false);
  });

  it('codex: true at $HOME through the shared hooks.json even though skills and AGENTS.md differ', () => {
    const user = resolveInstallTarget('codex', 'user', home, home, {});
    const project = resolveInstallTarget('codex', 'project', home, home, {});
    expect(project.configPath).not.toBe(user.configPath);
    expect(project.skillsDir).not.toBe(user.skillsDir);
    expect(projectScopeIsUserScope('codex', home, home, {})).toBe(true);
    expect(projectScopeIsUserScope('codex', other, home, {})).toBe(false);
  });

  it('codex: true when CODEX_HOME points into the project directory', () => {
    const env = { CODEX_HOME: join(other, '.codex') };
    expect(projectScopeIsUserScope('codex', other, home, env)).toBe(true);
  });

  it('compares realpaths: a symlinked $HOME is still recognised, before or after the install exists', () => {
    const link = join(other, 'home-link');
    symlinkSync(home, link);
    expect(projectScopeIsUserScope('claude', link, home, {})).toBe(true);
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
    expect(projectScopeIsUserScope('claude', link, home, {})).toBe(true);
  });

  it('false for agents with no user-level location (their user request resolves to a project target)', () => {
    for (const agent of ['windsurf', 'generic'] as const) {
      expect(projectScopeIsUserScope(agent, home, home, {})).toBe(false);
    }
  });
});

describe('user-scope install run from $HOME', () => {
  for (const agent of ['claude', 'codex'] as const) {
    it(`${agent}: prints no "Heads up", never prompts, and the install survives`, async () => {
      const target = await installAgentSkills(home, agent, 'user', { homeDir: home, env: {} });

      expect(output()).not.toContain('Heads up');
      expect(output()).not.toContain('Remove the project-level copy');
      expect(createInterface).not.toHaveBeenCalled();
      expect(detectProjectInstall(home, agent, home, {})).toBeNull();

      expect(existsSync(join(target.skillsDir!, 'orbitmap', 'SKILL.md'))).toBe(true);
      expect(readFileSync(target.configPath, 'utf-8')).toContain('orbitmap');
    });
  }

  it('re-running is just as quiet (the install now exists on disk to be mis-detected)', async () => {
    await installAgentSkills(home, 'claude', 'user', { homeDir: home, env: {} });
    logs.length = 0;
    await installAgentSkills(home, 'claude', 'user', { homeDir: home, env: {} });
    expect(output()).not.toContain('Heads up');
    expect(createInterface).not.toHaveBeenCalled();
  });

  it('--clean-project refuses and removes nothing', async () => {
    const target = await installAgentSkills(home, 'claude', 'user', { homeDir: home, env: {} });
    const settings = join(home, '.claude', 'settings.json');
    expect(existsSync(settings)).toBe(true);
    logs.length = 0;

    await installAgentSkills(home, 'claude', 'user', {
      homeDir: home,
      env: {},
      cleanProject: true,
    });

    expect(output()).toContain(
      "Nothing to clean: this folder's project install is the same as your user install.",
    );
    expect(output()).not.toContain('Removed');
    expect(existsSync(join(target.skillsDir!, 'orbitmap', 'SKILL.md'))).toBe(true);
    expect(readFileSync(target.configPath, 'utf-8')).toContain('orbitmap');
    expect(existsSync(settings)).toBe(true);
  });

  it('--clean-project refuses for codex too (shared hooks.json is the overlap)', async () => {
    const target = await installAgentSkills(home, 'codex', 'user', { homeDir: home, env: {} });
    logs.length = 0;

    await installAgentSkills(home, 'codex', 'user', { homeDir: home, env: {}, cleanProject: true });

    expect(output()).toContain('Nothing to clean');
    expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(true);
    expect(existsSync(join(target.skillsDir!, 'orbitmap', 'SKILL.md'))).toBe(true);
  });
});
