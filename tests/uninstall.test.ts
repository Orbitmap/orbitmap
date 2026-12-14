/**
 * `orbitmap uninstall` reverses what setup wrote locally.
 *
 * The command is the mirror image of `init` + `setup-agent`: it removes the project's
 * `.orbitmap/`, the `orbitmap` entry in `.mcp.json` and the OrbitMap lines in `.gitignore`,
 * and — at machine scope — `~/.orbitmap/`, the installed skill directories, OUR marker
 * block in the agent config file and OUR hook entry in `settings.json`. Nothing else.
 *
 * Hermetic like tests/setup-agent-hook-entry.test.ts: every test works in its own tmpdirs
 * and passes `cwd` / `homeDir` explicitly. Nothing here may read or write the real home
 * directory — the developer running this suite is live-connected to production OrbitMap,
 * and `~/.orbitmap/credentials.json` is their real API key.
 *
 * There is also NO network in this command at all, which the last test pins: a fetch spy
 * that throws would fail the run if anything reached for the API.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SKILLS } from '../src/agent-instructions.js';
import { installAgentSkills } from '../src/commands/setup-agent.js';
import { uninstallCommand } from '../src/commands/uninstall.js';

let dir: string;
let home: string;
let logs: string[];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-uninstall-')));
  home = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-uninstall-home-')));
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function output(): string {
  return logs.join('\n');
}

function write(file: string, content: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

/** The three `.gitignore` lines `init` writes (and earlier releases' `.mcp.json` line). */
const ORBITMAP_IGNORE_LINES = ['.orbitmap/docs/', '.orbitmap/link.json', '.mcp.json'];

/** A project that has been through `orbitmap init` in cloud mode. */
function seedProject(): void {
  write(join(dir, '.orbitmap', 'config.json'), '{"mode":"cloud","area":"demo"}\n');
  write(join(dir, '.orbitmap', 'link.json'), '{"area":"demo"}\n');
  write(join(dir, '.orbitmap', 'docs', 'spec.md'), '# cached doc\n');
  write(
    join(dir, '.mcp.json'),
    JSON.stringify(
      {
        mcpServers: {
          orbitmap: { type: 'http', url: 'https://mcp.orbitmap.ai/' },
          playwright: { type: 'http', url: 'https://example.test/' },
        },
      },
      null,
      2,
    ) + '\n',
  );
  write(
    join(dir, '.gitignore'),
    ['node_modules/', ...ORBITMAP_IGNORE_LINES, 'dist/'].join('\n') + '\n',
  );
  // A neighbouring file OrbitMap never wrote.
  write(join(dir, 'README.md'), '# my project\n');
}

/** A machine that has been through `orbitmap init` / `setup-agent --scope user`. */
async function seedMachine(): Promise<void> {
  write(join(home, '.orbitmap', 'config.json'), '{"mode":"cloud","agent":"lab"}\n');
  write(join(home, '.orbitmap', 'credentials.json'), '{"api_key":"orbitmap_secret"}\n');
  await installAgentSkills(dir, 'claude', 'user', { homeDir: home });
}

/** The user's own things, which must survive every path through this command. */
function seedUserBelongings(): void {
  write(join(home, '.claude', 'skills', 'my-skill', 'SKILL.md'), '# mine\n');
  write(join(home, '.claude', 'my-notes.md'), 'personal\n');
}

// ── The manifest ───────────────────────────────────────────────────────────────

describe('the manifest', () => {
  it('reports real counts read from disk, split into repository and machine', async () => {
    seedProject();
    await seedMachine();
    logs = [];

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    const text = output();
    expect(text).toContain('In this repository');
    expect(text).toContain('On this machine');
    expect(text).toContain('.orbitmap/');
    expect(text).toContain('.mcp.json');
    // Real counts, not literals: three OrbitMap lines in .gitignore and one directory
    // per shipped skill.
    expect(text).toContain(`${ORBITMAP_IGNORE_LINES.length} OrbitMap lines`);
    expect(text).toContain(`${SKILLS.length} skill directories`);
    expect(text).toContain('Your workspace, areas, tasks and documents are not touched');
    expect(text).toContain('orbitmap init');
  });

  it('omits the machine section entirely when nothing is installed there', async () => {
    seedProject();

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(output()).toContain('In this repository');
    expect(output()).not.toContain('On this machine');
  });

  it('says so and removes nothing when there is no OrbitMap install at all', async () => {
    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(output()).toMatch(/[Nn]othing to remove/);
    expect(readdirSync(dir)).toEqual([]);
  });
});

// ── Full removal ───────────────────────────────────────────────────────────────

describe('the API key notice', () => {
  const NOTICE =
    'Your API key is still valid. To reconnect later: app → Settings → Agents & API keys → ' +
    'your agent → Reveal Key, then run `npx orbitmap@latest init --cloud`.';

  it('--all with credentials: the manifest row says where to reveal the key, and the notice closes the output', async () => {
    seedProject();
    await seedMachine();
    logs = [];

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(home, '.orbitmap', 'credentials.json'))).toBe(false);
    const lines = output().split('\n');
    const row = lines.find((l) => l.includes('config and your API key'));
    expect(row).toContain('Settings → Agents & API keys');
    expect(row).toContain('reveal it again');
    const summaryAt = lines.findIndex((l) => l.includes('Your workspace, areas, tasks and documents are untouched'));
    expect(summaryAt).toBeGreaterThan(-1);
    expect(lines[summaryAt + 1]).toBe(NOTICE);
    expect(lines.filter((l) => l === NOTICE)).toHaveLength(1);
    expect(output()).not.toContain('orbitmap_secret');
  });

  it('--all without a credentials file: no notice, plain "config" row', async () => {
    seedProject();
    await seedMachine();
    rmSync(join(home, '.orbitmap', 'credentials.json'));
    logs = [];

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(output()).not.toContain('Reveal Key');
    expect(output()).not.toContain('your API key');
  });

  it('--all with only a database connection saved: no API-key advice, the database is said to be untouched', async () => {
    seedProject();
    await seedMachine();
    write(
      join(home, '.orbitmap', 'credentials.json'),
      '{"databases":{"db.example.test:5432/team":{"url":"postgres://u:orbitmap_secret@db.example.test:5432/team"}}}\n',
    );
    logs = [];

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(output()).not.toContain('Reveal Key');
    expect(output()).not.toContain('your API key');
    expect(output()).toContain('init --postgres');
    expect(output()).not.toContain('orbitmap_secret');
  });

  it('project-only uninstall: the notice is not printed and the key stays', async () => {
    seedProject();
    await seedMachine();
    logs = [];

    await uninstallCommand({ project: true, yes: true, cwd: dir, homeDir: home });

    expect(output()).not.toContain('Your API key is still valid');
    expect(output()).not.toContain('Reveal Key');
    expect(existsSync(join(home, '.orbitmap', 'credentials.json'))).toBe(true);
  });
});

describe('a full uninstall', () => {
  it('leaves the project tree and the home directory free of OrbitMap files', async () => {
    seedProject();
    await seedMachine();

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    // Project half.
    expect(existsSync(join(dir, '.orbitmap'))).toBe(false);
    // Machine half.
    expect(existsSync(join(home, '.orbitmap'))).toBe(false);
    for (const skill of SKILLS) {
      expect(existsSync(join(home, '.claude', 'skills', skill.name))).toBe(false);
    }
    expect(existsSync(join(home, '.claude', 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
  });

  it('leaves neighbouring files intact', async () => {
    seedProject();
    await seedMachine();
    seedUserBelongings();

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    // The user's own files, in the project and on the machine.
    expect(readFileSync(join(dir, 'README.md'), 'utf-8')).toBe('# my project\n');
    expect(existsSync(join(home, '.claude', 'skills', 'my-skill', 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(home, '.claude', 'my-notes.md'), 'utf-8')).toBe('personal\n');

    // Another MCP server in the same file survives; only our entry goes.
    const mcp = readJson(join(dir, '.mcp.json'));
    const servers = mcp.mcpServers as Record<string, unknown>;
    expect(Object.keys(servers)).toEqual(['playwright']);

    // Only the OrbitMap lines leave .gitignore.
    const ignore = readFileSync(join(dir, '.gitignore'), 'utf-8').split('\n').filter(Boolean);
    expect(ignore).toEqual(['node_modules/', 'dist/']);
  });

  it("keeps the user's own keys in settings.json and does not prune a .claude with content", async () => {
    await seedMachine();
    write(join(home, '.claude', 'my-notes.md'), 'personal\n');
    // Re-install so our hook entry sits beside the user's own key.
    write(
      join(home, '.claude', 'settings.json'),
      JSON.stringify(
        {
          theme: 'dark',
          hooks: {
            PostToolUse: [
              { matcher: 'Bash', hooks: [{ type: 'command', command: 'orbitmap emit-instructions' }] },
            ],
          },
        },
        null,
        2,
      ) + '\n',
    );

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    const settings = readJson(join(home, '.claude', 'settings.json'));
    expect(settings.theme).toBe('dark');
    expect(settings.hooks).toBeUndefined();
    // `.claude/` still holds the user's note, so it is not pruned.
    expect(existsSync(join(home, '.claude'))).toBe(true);
    expect(existsSync(join(home, '.claude', 'my-notes.md'))).toBe(true);
  });

  it('deletes .mcp.json when the orbitmap entry was its whole content', async () => {
    write(
      join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { orbitmap: { type: 'http', url: 'x' } } }, null, 2) + '\n',
    );

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(dir, '.mcp.json'))).toBe(false);
  });

  it("leaves a .mcp.json that is not ours — and its .gitignore line — alone", async () => {
    write(
      join(dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { playwright: { type: 'http', url: 'x' } } }, null, 2) + '\n',
    );
    write(join(dir, '.gitignore'), ['.orbitmap/docs/', '.mcp.json'].join('\n') + '\n');
    write(join(dir, '.orbitmap', 'config.json'), '{}\n');

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(dir, '.mcp.json'))).toBe(true);
    const ignore = readFileSync(join(dir, '.gitignore'), 'utf-8').split('\n').filter(Boolean);
    expect(ignore).toEqual(['.mcp.json']);
  });

  it('deletes .gitignore when it held nothing but the OrbitMap lines', async () => {
    write(join(dir, '.gitignore'), ORBITMAP_IGNORE_LINES.join('\n') + '\n');

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(dir, '.gitignore'))).toBe(false);
  });
});

// ── Files mode ─────────────────────────────────────────────────────────────────

describe('a files-mode workspace', () => {
  /** `init --local`: `.orbitmap/` IS the workspace, records included. */
  function seedFilesWorkspace(): string {
    write(join(dir, '.orbitmap', 'config.json'), '{"mode":"local","areas":{".":"demo"}}\n');
    write(join(dir, '.orbitmap', 'workspace.yml'), 'schema_version: 3\n');
    const task = join(dir, '.orbitmap', 'inbox', 'tasks', 'TS-abc123.md');
    write(task, '---\nnumber: TS-abc123\ntitle: Precious task\n---\n');
    return task;
  }

  it('keeps every record, removes the rest, and says the records are kept', async () => {
    const task = seedFilesWorkspace();
    await installAgentSkills(dir, 'claude', 'project', { homeDir: home });

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(readFileSync(task, 'utf-8')).toContain('Precious task');
    expect(existsSync(join(dir, '.orbitmap', 'workspace.yml'))).toBe(true);
    for (const skill of SKILLS) {
      expect(existsSync(join(dir, '.claude', 'skills', skill.name))).toBe(false);
    }
    expect(output()).not.toMatch(/Removed \.orbitmap/);
    expect(output()).toContain('Kept');
    expect(output()).toContain('records in .orbitmap');
  });

  it('with nothing else installed, removes nothing and does not claim there are no files', async () => {
    const task = seedFilesWorkspace();

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(task)).toBe(true);
    expect(output()).not.toContain('no OrbitMap files');
  });

  it('keeps a workspace nested under a removed link file, and an area marker holding one', async () => {
    write(join(dir, '.orbitmap', 'config.json'), '{"mode":"local","areas":{".":"demo","web":"web"}}\n');
    write(join(dir, '.orbitmap', 'link.json'), '{"workspace":"ws"}\n');
    const nested = join(dir, '.orbitmap', 'ws', 'inbox', 'tasks', 'TS-abc123.md');
    write(join(dir, '.orbitmap', 'ws', 'workspace.yml'), 'schema_version: 3\n');
    write(nested, '---\nnumber: TS-abc123\n---\n');
    const marker = join(dir, 'web', '.orbitmap', 'workspace.yml');
    write(marker, 'schema_version: 3\n');

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(nested)).toBe(true);
    expect(existsSync(marker)).toBe(true);
  });

  it('names a linked workspace outside the repo and how to reconnect to it', async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-uninstall-ws-')));
    const outside = join(parent, 'My Workspace');
    try {
      write(join(outside, 'workspace.yml'), 'schema_version: 3\n');
      write(join(dir, '.orbitmap', 'config.json'), '{"mode":"local"}\n');
      write(
        join(dir, '.orbitmap', 'link.json'),
        JSON.stringify({ workspace: outside, area: 'demo' }) + '\n',
      );

      await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

      expect(existsSync(join(dir, '.orbitmap'))).toBe(false);
      expect(existsSync(join(outside, 'workspace.yml'))).toBe(true);
      // One shell word, and the area the removed link named, or init would create a new one.
      expect(output()).toContain(`orbitmap init --local --workspace '${outside}' --area demo`);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('treats a symlinked workspace.yml as a workspace', async () => {
    const real = join(dir, 'workspace-real.yml');
    write(real, 'schema_version: 3\n');
    write(join(dir, '.orbitmap', 'config.json'), '{"mode":"local"}\n');
    symlinkSync(real, join(dir, '.orbitmap', 'workspace.yml'));
    const task = join(dir, '.orbitmap', 'inbox', 'tasks', 'TS-abc123.md');
    write(task, '---\nnumber: TS-abc123\n---\n');

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(task)).toBe(true);
  });

  it('a workspace in the OrbitMap home loses only the API key, run from the home itself', async () => {
    write(join(home, '.orbitmap', 'workspace.yml'), 'schema_version: 3\n');
    write(join(home, '.orbitmap', 'config.json'), '{"mode":"local"}\n');
    write(join(home, '.orbitmap', 'credentials.json'), '{"api_key":"orbitmap_secret"}\n');
    const task = join(home, '.orbitmap', 'inbox', 'tasks', 'TS-abc123.md');
    write(task, '---\nnumber: TS-abc123\n---\n');

    await uninstallCommand({ all: true, yes: true, cwd: home, homeDir: home });

    expect(existsSync(task)).toBe(true);
    expect(existsSync(join(home, '.orbitmap', 'credentials.json'))).toBe(false);
    expect(output()).toContain('Kept');
  });
});

// ── The marker block ───────────────────────────────────────────────────────────

describe('the OrbitMap block in the agent config file', () => {
  it('is removed without taking the surrounding text with it', async () => {
    write(join(home, '.claude', 'CLAUDE.md'), '# My rules\n\nAlways use tabs.\n');
    await installAgentSkills(dir, 'claude', 'user', { homeDir: home });
    const withBlock = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(withBlock).toContain('<!-- ORBITMAP_START');

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    const after = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(after).toContain('# My rules');
    expect(after).toContain('Always use tabs.');
    expect(after).not.toContain('ORBITMAP_START');
    expect(after).not.toContain('ORBITMAP_END');
  });

  it('takes the file with it when the block was its entire content', async () => {
    await installAgentSkills(dir, 'claude', 'user', { homeDir: home });

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(home, '.claude', 'CLAUDE.md'))).toBe(false);
  });

  it('is invisible when the config file carries no block of ours', async () => {
    write(join(home, '.claude', 'CLAUDE.md'), '# Just mine\n');

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8')).toBe('# Just mine\n');
  });

  it('reports a trimmed file differently from a deleted one', async () => {
    write(join(home, '.claude', 'CLAUDE.md'), '# My rules\n');
    await installAgentSkills(dir, 'claude', 'user', { homeDir: home });
    logs = [];

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    // The file survived, so the report must not claim it was removed.
    expect(output()).toContain('Removed the OrbitMap block from');
    expect(output()).not.toMatch(/Removed [~/\\.\w-]*CLAUDE\.md\.$/m);
  });
});

// ── Scope ──────────────────────────────────────────────────────────────────────

describe('scope', () => {
  it('--project leaves the home directory untouched', async () => {
    seedProject();
    await seedMachine();
    const before = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8');

    await uninstallCommand({ project: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(dir, '.orbitmap'))).toBe(false);
    expect(existsSync(join(home, '.orbitmap', 'credentials.json'))).toBe(true);
    expect(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8')).toBe(before);
    for (const skill of SKILLS) {
      expect(existsSync(join(home, '.claude', 'skills', skill.name, 'SKILL.md'))).toBe(true);
    }
  });

  it('removes a project-scope agent install as part of the repository half', async () => {
    await installAgentSkills(dir, 'claude', 'project', { homeDir: home });

    await uninstallCommand({ project: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(dir, '.claude'))).toBe(false);
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(false);
  });

  it('removes nothing, non-interactively, when a machine install exists and no scope was given', async () => {
    seedProject();
    await seedMachine();

    await uninstallCommand({ yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(dir, '.orbitmap'))).toBe(true);
    expect(existsSync(join(home, '.orbitmap'))).toBe(true);
    expect(output()).toMatch(/--all|--project/);
  });

  it('removes nothing, non-interactively, when a scope was given without --yes', async () => {
    seedProject();

    await uninstallCommand({ project: true, cwd: dir, homeDir: home });

    expect(existsSync(join(dir, '.orbitmap'))).toBe(true);
    expect(output()).toContain('--yes');
  });
});

// ── The server is untouchable ──────────────────────────────────────────────────

describe('no network', () => {
  it('never reaches for the API', async () => {
    seedProject();
    await seedMachine();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('uninstall must not make network calls');
    });

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ── Codex: CODEX_HOME and project-scope installs ──────────────────────────────

describe('Codex installs outside ~/.codex', () => {
  let codexHome: string;

  beforeEach(() => {
    codexHome = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-uninstall-codexhome-')));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(codexHome, { recursive: true, force: true });
  });

  it('removes a CODEX_HOME user install and leaves the rest of CODEX_HOME alone', async () => {
    const env = { CODEX_HOME: codexHome };
    write(join(codexHome, 'config.toml'), 'model = "gpt-5"\n');
    write(join(codexHome, 'auth.json'), '{"token":"x"}\n');
    write(join(codexHome, 'skills', 'my-skill', 'SKILL.md'), '# mine\n');
    write(join(codexHome, 'AGENTS.md'), '# My Codex rules\n\nBe terse.\n');
    await installAgentSkills(dir, 'codex', 'user', { homeDir: home, env });
    // Precondition: the install really went to CODEX_HOME, not to <home>/.codex.
    expect(existsSync(join(codexHome, 'skills', 'orbitmap', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(codexHome, 'hooks.json'))).toBe(true);
    expect(existsSync(join(home, '.codex'))).toBe(false);
    logs = [];

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home, env });

    for (const skill of SKILLS) {
      expect(existsSync(join(codexHome, 'skills', skill.name)), skill.name).toBe(false);
    }
    expect(readFileSync(join(codexHome, 'skills', 'my-skill', 'SKILL.md'), 'utf-8')).toBe('# mine\n');
    const agents = readFileSync(join(codexHome, 'AGENTS.md'), 'utf-8');
    expect(agents).toContain('Be terse.');
    expect(agents).not.toContain('ORBITMAP_START');
    expect(existsSync(join(codexHome, 'hooks.json'))).toBe(false);
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf-8')).toBe('model = "gpt-5"\n');
    expect(existsSync(join(codexHome, 'auth.json'))).toBe(true);
  });

  it('removes a project install — .agents/skills, the AGENTS.md block, the .codex/hooks.json entry', async () => {
    write(join(dir, 'AGENTS.md'), '# Repo rules\n\nRun the tests.\n');
    write(join(dir, '.agents', 'skills', 'team-skill', 'SKILL.md'), '# team\n');
    write(join(dir, '.codex', 'config.toml'), 'approval_policy = "never"\n');
    write(
      join(dir, '.codex', 'hooks.json'),
      JSON.stringify(
        { hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint' }] }] } },
        null,
        2,
      ) + '\n',
    );
    await installAgentSkills(dir, 'codex', 'project', { homeDir: home });
    expect(existsSync(join(dir, '.agents', 'skills', 'orbitmap', 'SKILL.md'))).toBe(true);
    logs = [];

    await uninstallCommand({ project: true, yes: true, cwd: dir, homeDir: home });

    for (const skill of SKILLS) {
      expect(existsSync(join(dir, '.agents', 'skills', skill.name)), skill.name).toBe(false);
    }
    expect(readFileSync(join(dir, '.agents', 'skills', 'team-skill', 'SKILL.md'), 'utf-8')).toBe(
      '# team\n',
    );
    const agents = readFileSync(join(dir, 'AGENTS.md'), 'utf-8');
    expect(agents).toContain('Run the tests.');
    expect(agents).not.toContain('ORBITMAP_START');
    const hooks = readJson(join(dir, '.codex', 'hooks.json'));
    expect(JSON.stringify(hooks)).toContain('"lint"');
    expect(JSON.stringify(hooks)).not.toContain('orbitmap emit-instructions');
    expect(existsSync(join(dir, '.codex', 'config.toml'))).toBe(true);
    expect(output()).toContain('Removed the OrbitMap hook from');
  });

  it('a project install that was all ours leaves no .agents/ or .codex/ behind', async () => {
    await installAgentSkills(dir, 'codex', 'project', { homeDir: home });
    logs = [];

    await uninstallCommand({ project: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(dir, '.agents'))).toBe(false);
    expect(existsSync(join(dir, '.codex'))).toBe(false);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
  });

  it('an explicit homeDir never reaches the CODEX_HOME of the process environment', async () => {
    // A developer whose shell exports CODEX_HOME must not have their real Codex install
    // removed by a sandboxed run: an explicit homeDir makes the environment empty.
    await installAgentSkills(dir, 'codex', 'user', {
      homeDir: home,
      env: { CODEX_HOME: codexHome },
    });
    vi.stubEnv('CODEX_HOME', codexHome);
    logs = [];

    await uninstallCommand({ all: true, yes: true, cwd: dir, homeDir: home });

    expect(existsSync(join(codexHome, 'skills', 'orbitmap', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(codexHome, 'hooks.json'))).toBe(true);
    expect(readFileSync(join(codexHome, 'AGENTS.md'), 'utf-8')).toContain('ORBITMAP_START');
  });
});

// ── The Commander wiring: --yes in either position ─────────────────────────────

/**
 * The program declares its own `--yes` (write-target confirmation), and Commander hands a
 * parent's option the flag wherever it is typed — so the subcommand's own `--yes` can
 * arrive as `undefined`, and `uninstall --project --yes` would print "Nothing was removed…
 * Re-run with --yes" in a non-interactive session. `src/index.ts` parses argv at import time, so
 * this drives the real registration in-process: tmp cwd, tmp HOME, real uninstall action.
 */
describe('uninstall --yes through the real Commander wiring', () => {
  let savedArgv: string[];
  let savedCwd: string;
  let savedEnv: Record<string, string | undefined>;
  const ENV = ['HOME', 'USERPROFILE', 'ORBITMAP_CONFIG_HOME', 'XDG_CONFIG_HOME', 'CODEX_HOME'];

  beforeEach(() => {
    savedArgv = process.argv;
    savedCwd = process.cwd();
    savedEnv = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
    process.env['HOME'] = home;
    process.env['USERPROFILE'] = home;
    process.env['ORBITMAP_CONFIG_HOME'] = join(home, '.orbitmap');
    delete process.env['XDG_CONFIG_HOME'];
    delete process.env['CODEX_HOME'];
    process.chdir(dir);
    // Never run the real action anywhere but the tmpdir: it deletes what it finds.
    expect(realpathSync(process.cwd())).toBe(dir);
  });

  afterEach(() => {
    process.chdir(savedCwd);
    process.argv = savedArgv;
    for (const key of ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    process.exitCode = undefined;
    vi.resetModules();
  });

  async function runCli(...args: string[]): Promise<void> {
    process.argv = ['node', 'orbitmap', ...args];
    vi.resetModules();
    await import('../src/index.js');
  }

  it.each([
    ['uninstall --project --yes', ['uninstall', '--project', '--yes']],
    ['--yes uninstall --project', ['--yes', 'uninstall', '--project']],
  ])('`orbitmap %s` removes the repository half non-interactively', async (_label, args) => {
    seedProject();

    await runCli(...args);
    await vi.waitFor(() => expect(existsSync(join(dir, '.orbitmap'))).toBe(false));

    expect(output()).not.toContain('Nothing was removed');
    expect(existsSync(join(dir, 'README.md'))).toBe(true);
  });

  it('`orbitmap uninstall --project` without --yes still removes nothing', async () => {
    seedProject();

    await runCli('uninstall', '--project');
    await vi.waitFor(() => expect(output()).toContain('Nothing was removed'));

    expect(existsSync(join(dir, '.orbitmap'))).toBe(true);
  });
});

// ── Run from $HOME ────────────────────────────────────────────────────────────

describe('run from the home directory', () => {
  it('--project does not list or remove the user-scope install it shares paths with', async () => {
    await installAgentSkills(home, 'claude', 'user', { homeDir: home });
    logs = [];

    await uninstallCommand({ project: true, yes: true, cwd: home, homeDir: home });

    for (const skill of SKILLS) {
      expect(existsSync(join(home, '.claude', 'skills', skill.name, 'SKILL.md'))).toBe(true);
    }
  });
  it('--all removes the area markers of a cloud umbrella initialised in the home directory', async () => {
    write(join(home, '.orbitmap', 'config.json'), '{"mode":"cloud","areas":{"web":"web"}}\n');
    write(join(home, 'web', '.orbitmap', 'config.json'), '{"area":"web"}\n');

    await uninstallCommand({ all: true, yes: true, cwd: home, homeDir: home });

    expect(existsSync(join(home, '.orbitmap'))).toBe(false);
    expect(existsSync(join(home, 'web', '.orbitmap'))).toBe(false);
  });
});
