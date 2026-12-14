/**
 * `orbitmap task update` — the task content editor under `task` (API 10.14.0).
 *
 * Two things are at stake and each has its own section:
 *
 *  1. **The six fields.** `--title`, `--description`, `--agent-instructions`, `--priority`,
 *     `--effort` and `--branch` must land on `title`, `description`, `agent_instructions`,
 *     `priority`, `estimated_effort` and `branch_name` — the two renamed flags are exactly
 *     where a silent regression would hide. Asserted on the wire in cloud mode and on the
 *     Markdown frontmatter in local mode.
 *  2. **The argv rewrite.** `task` carries subcommands, so `orbitmap task TS-x` only
 *     works because `routeTaskArgv` inserts a `show`. It changes how an existing
 *     command parses, so every reference form gets a case, and so does a word that is neither a reference nor a subcommand.
 *
 * Sections 1–2 run in process; the registration itself (`task` subcommand list, the refusal
 * text) is proved against the built `dist/index.js`, because
 * `src/index.ts` calls `program.parse()` at import time and no in-process test can reach it.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { LocalAdapter } from '../src/adapters/local/adapter.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { taskUpdateCommand } from '../src/commands/task-update.js';
import { routeTaskArgv, looksLikeTaskReference, TASK_SUBCOMMANDS } from '../src/task-argv.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';
const TASK_UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';

// ── Section 1: the six fields, on the wire ──────────────────────────────────

describe('task update sends every editable field (cloud)', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  /** The golden `task-edit-content` shape (API 10.14.0): flat, with `updated`. */
  const RESPONSE = {
    data: {
      task_id: TASK_UUID,
      title: 'Task After Edit',
      description: 'Filed with the first plan only.',
      agent_instructions: null,
      priority: 'critical',
      estimated_effort: '4h',
      branch_name: 'feature/golden-contract',
      updated: true,
    },
  };

  function paths(): string[] {
    return fetchSpy.mock.calls.map((call) => String(call[0]).replace(API_URL, ''));
  }

  function body(index = 0): Record<string, unknown> {
    const init = fetchSpy.mock.calls[index]?.[1] as { body?: string } | undefined;
    return JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
  }

  function method(index = 0): string | undefined {
    return (fetchSpy.mock.calls[index]?.[1] as { method?: string } | undefined)?.method;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockImplementation((async () =>
      new Response(JSON.stringify(RESPONSE), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as never);
    vi.mocked(createAdapter).mockImplementation(
      async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  // The two renamed flags (`--effort` → `estimated_effort`, `--branch` → `branch_name`) are
  // where a silent regression would hide; values travel byte-identical, slashes and all.
  it('sends all six together, and nothing else', async () => {
    await taskUpdateCommand(TASK_UUID, {
      json: true,
      area: 'orbitmap-cli',
      title: 'A better title',
      description: 'What the task actually is.',
      agentInstructions: 'Read the doc first.',
      priority: 'critical',
      effort: '4h',
      branch: 'feature/golden-contract',
    });

    expect(paths()).toEqual([`/tasks/${TASK_UUID}/content`]);
    expect(body()).toEqual({
      title: 'A better title',
      description: 'What the task actually is.',
      agent_instructions: 'Read the doc first.',
      priority: 'critical',
      estimated_effort: '4h',
      branch_name: 'feature/golden-contract',
    });
  });

  it('omits the fields that were not given', async () => {
    await taskUpdateCommand(TASK_UUID, { json: true, area: 'orbitmap-cli', priority: 'high' });

    const sent = body();
    for (const field of ['title', 'description', 'agent_instructions', 'estimated_effort', 'branch_name']) {
      expect(sent, field).not.toHaveProperty(field);
    }
  });

  it('prints the golden envelope verbatim in --json mode', async () => {
    await taskUpdateCommand(TASK_UUID, { json: true, area: 'orbitmap-cli', priority: 'critical' });

    const printed = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join('\n');
    expect(JSON.parse(printed)).toEqual(RESPONSE);
  });

  it('renders the flat response — the echoed fields, not an `updated_fields` list', async () => {
    await taskUpdateCommand(TASK_UUID, {
      json: false,
      area: 'orbitmap-cli',
      priority: 'critical',
      effort: '4h',
      branch: 'feature/golden-contract',
    });

    const printed = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join('\n');
    expect(printed).toContain('Task updated (priority, estimated_effort, branch_name).');
    expect(printed).toContain('Priority: critical');
    expect(printed).toContain('Effort: 4h');
    expect(printed).toContain('Branch: feature/golden-contract');
  });

  it('refuses with no flags at all, before any request', async () => {
    await taskUpdateCommand(TASK_UUID, { json: true, area: 'orbitmap-cli' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const err = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
    const parsed = JSON.parse(err) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe('VALIDATION_ERROR');
    for (const flag of ['--title', '--description', '--agent-instructions', '--priority', '--effort', '--branch']) {
      expect(parsed.error.message, flag).toContain(flag);
    }
  });

  it('refuses a priority outside the shared vocabulary, before any request', async () => {
    await taskUpdateCommand(TASK_UUID, { json: false, area: 'orbitmap-cli', priority: 'urgent' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const err = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join('\n');
    expect(err).toContain('Invalid priority "urgent"');
    expect(err).toContain('critical, high, medium, low');
  });
});

// ── Section 1b: the same six fields in local mode ───────────────────────────

describe('task update writes the new fields in local mode', () => {
  let dir: string;
  let store: LocalStore;
  let adapter: LocalAdapter;
  const AREA_SLUG = 'my-app';

  beforeEach(async () => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dir = await mkdtemp(join(tmpdir(), 'orbitmap-task-update-'));
    const workspacePath = join(dir, 'workspace');
    store = new LocalStore(workspacePath);
    await store.scaffold({
      name: 'My Orbit',
      slug: 'my-orbit',
      area: { name: 'My App', slug: AREA_SLUG },
    });
    adapter = new LocalAdapter({ workspacePath, area: AREA_SLUG });
    vi.mocked(createAdapter).mockImplementation(async () => adapter as never);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  async function frontmatter(displayNumber: string): Promise<Record<string, unknown>> {
    const raw = await readFile(store.entityPath('task', displayNumber, AREA_SLUG), 'utf8');
    const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw.replace(/\r\n/g, '\n'));
    return (parseYaml(match?.[1] ?? '') ?? {}) as Record<string, unknown>;
  }

  it('updates priority, effort and branch on the task file', async () => {
    const created = (await adapter.createTask({ title: 'Filed in a hurry' })) as {
      data: { display_number: string };
    };
    const ref = created.data.display_number;

    await taskUpdateCommand(ref, {
      json: true,
      priority: 'critical',
      effort: '4h',
      branch: 'feature/golden-contract',
    });

    expect(process.exitCode).toBeUndefined();
    expect(await frontmatter(ref)).toMatchObject({
      priority: 'critical',
      estimated_effort: '4h',
      branch_name: 'feature/golden-contract',
    });
  });

  it('still updates the original three, and answers the flat envelope', async () => {
    const created = (await adapter.createTask({ title: 'Filed in a hurry' })) as {
      data: { display_number: string };
    };
    const ref = created.data.display_number;

    const response = (await adapter.editTaskContent(ref, {
      title: 'Filed properly',
      description: 'The real description.',
      agent_instructions: 'Read the doc first.',
      priority: 'low',
    })) as { data: Record<string, unknown> };

    expect(response.data).toMatchObject({
      title: 'Filed properly',
      description: 'The real description.',
      agent_instructions: 'Read the doc first.',
      priority: 'low',
      updated: true,
    });
    // Same key set as the provider's golden — local mode must not invent or drop fields.
    expect(Object.keys(response.data).sort()).toEqual(
      [
        'agent_instructions',
        'branch_name',
        'description',
        'estimated_effort',
        'priority',
        'task_id',
        'title',
        'updated',
      ].sort(),
    );
  });

  it('refuses a priority outside the vocabulary at the adapter too', async () => {
    const created = (await adapter.createTask({ title: 'Filed in a hurry' })) as {
      data: { display_number: string };
    };

    await expect(
      adapter.editTaskContent(created.data.display_number, { priority: 'urgent' }),
    ).rejects.toThrow(/priority/);
  });
});

// ── Section 2: the argv rewrite ─────────────────────────────────────────────

describe('routeTaskArgv keeps `orbitmap task <reference>` on the show path', () => {
  const argv = (...args: string[]): string[] => ['node', 'orbitmap', ...args];

  /** Every reference form the task commands accept. */
  const REFERENCES = [
    'TS-ddd555',
    'ddd555',
    '12345',
    '019cc8a1-621b-71fa-ad96-75eb06a7aa9a',
  ];

  it.each(REFERENCES)('task %s → task show %s', (ref) => {
    const routed = routeTaskArgv(argv('task', ref));

    expect(routed.error).toBeUndefined();
    expect(routed.argv).toEqual(argv('task', 'show', ref));
  });

  it('keeps the reference byte-identical — routing is not resolution', () => {
    for (const ref of REFERENCES) {
      expect(routeTaskArgv(argv('task', ref)).argv.at(-1)).toBe(ref);
    }
  });

  it('inserts the show after program-level flags, wherever they sit', () => {
    expect(routeTaskArgv(argv('--json', 'task', 'TS-ddd555')).argv).toEqual(
      argv('--json', 'task', 'show', 'TS-ddd555'),
    );
    expect(routeTaskArgv(argv('--area', 'orbitmap-cli', 'task', 'TS-ddd555')).argv).toEqual(
      argv('--area', 'orbitmap-cli', 'task', 'show', 'TS-ddd555'),
    );
    // `--area task` — the option VALUE is not the command word.
    expect(routeTaskArgv(argv('--area', 'task', 'task', 'TS-ddd555')).argv).toEqual(
      argv('--area', 'task', 'task', 'show', 'TS-ddd555'),
    );
    expect(routeTaskArgv(argv('--area=orbitmap-cli', 'task', 'TS-ddd555')).argv).toEqual(
      argv('--area=orbitmap-cli', 'task', 'show', 'TS-ddd555'),
    );
  });

  it('leaves the real subcommands alone', () => {
    for (const sub of TASK_SUBCOMMANDS) {
      expect(routeTaskArgv(argv('task', sub, 'TS-ddd555')).argv).toEqual(
        argv('task', sub, 'TS-ddd555'),
      );
    }
    expect(routeTaskArgv(argv('task', 'update', 'TS-ddd555', '--priority', 'high')).argv).toEqual(
      argv('task', 'update', 'TS-ddd555', '--priority', 'high'),
    );
    expect(routeTaskArgv(argv('task', 'help')).argv).toEqual(argv('task', 'help'));
  });

  it('leaves a bare `task`, its help flag and every other command untouched', () => {
    for (const args of [
      ['task'],
      ['task', '--help'],
      ['tasks', '--status', 'todo'],
      ['split', 'TS-ddd555', 'x'],
      ['get', 'TS-ddd555'],
      ['status', 'TS-ddd555', 'done'],
    ]) {
      expect(routeTaskArgv(argv(...args)).argv, args.join(' ')).toEqual(argv(...args));
    }
  });

  it('refuses a word that is neither a subcommand nor a reference, naming both', () => {
    const routed = routeTaskArgv(argv('task', 'frobnicate'));

    expect(routed.argv).toEqual(argv('task', 'frobnicate'));
    expect(routed.error).toBeDefined();
    for (const sub of TASK_SUBCOMMANDS) {
      expect(routed.error, sub).toContain(sub);
    }
    expect(routed.error).toContain('frobnicate');
    expect(routed.error).toContain('TS-');
  });

  it('knows a reference from a word', () => {
    for (const ref of REFERENCES) expect(looksLikeTaskReference(ref), ref).toBe(true);
    for (const word of ['frobnicate', '', 'TS-', 'edit-content']) {
      expect(looksLikeTaskReference(word), word).toBe(false);
    }
  });

  it('reads `update` as the subcommand even though it has a bare code\'s shape', () => {
    // `update` is six lowercase alphanumerics, i.e. exactly what a bare task code looks
    // like — so the subcommand check MUST run before the reference check, or
    // `orbitmap task update TS-x` would route to the show path for a task called "update".
    expect(looksLikeTaskReference('update')).toBe(true);
    expect(routeTaskArgv(argv('task', 'update')).argv).toEqual(argv('task', 'update'));
    expect(routeTaskArgv(argv('task', 'update')).error).toBeUndefined();
  });
});

// ── Section 3: the registration, against the built CLI ──────────────────────

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(REPO_ROOT, 'dist', 'index.js');
const HAS_DIST = existsSync(CLI);

if (!HAS_DIST) {
  console.warn(
    `[task-update] registration section skipped: ${CLI} is missing — run \`npm run build\` ` +
      'first (`npm run verify` does that for you).',
  );
}

const describeCLI = HAS_DIST ? describe : describe.skip;

describeCLI('the built CLI registers `task update`', () => {
  let root: string;

  interface RunResult {
    code: number;
    stdout: string;
    stderr: string;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'orbitmap-task-update-cli-'));
    // The project directory must exist before anything is spawned with it as its cwd.
    await mkdir(join(root, 'project'), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Same sandbox as the local-mode E2E: no real home, no OrbitMap env, no network. */
  function run(args: string[], cwd: string = root): Promise<RunResult> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('ORBITMAP_')) delete env[key];
    delete env['XDG_CONFIG_HOME'];
    env['HOME'] = root;
    env['USERPROFILE'] = root;
    env['ORBITMAP_CONFIG_HOME'] = join(root, '.orbitmap');

    return new Promise((res, rej) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => void (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => void (stderr += String(chunk)));
      child.on('error', rej);
      child.on('close', (code) => res({ code: code ?? 0, stdout, stderr }));
    });
  }

  it('names both subcommands under `task --help`, with what update edits', async () => {
    const help = await run(['task', '--help']);

    expect(help.code).toBe(0);
    expect(help.stdout).toContain('show');
    expect(help.stdout).toContain('update');
    const updateHelp = (await run(['task', 'update', '--help'])).stdout;
    for (const flag of ['--title', '--description', '--agent-instructions', '--priority', '--effort', '--branch']) {
      expect(updateHelp, flag).toContain(flag);
    }
  });

  it('refuses an unknown `task <word>` by naming the real subcommands', async () => {
    const refused = await run(['task', 'frobnicate']);

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('show');
    expect(refused.stderr).toContain('update');
    expect(refused.stderr).not.toContain('NOT_FOUND');
  });

  it('shows a task through `task TS-x`, and edits it through `task update` (local mode)', async () => {
    const workspace = join(root, 'orbit-data');
    const project = join(root, 'project');

    const init = await run([
      'init',
      '--local',
      '--workspace',
      workspace,
      '--workspace-name',
      'Demo Orbit',
      '--area',
      'Web App',
      '--no-skills',
    ]);
    expect(init.code, init.stderr).toBe(0);

    const created = await run(['create', 'Filed in a hurry', '--yes'], project);
    expect(created.code, created.stderr).toBe(0);
    // Entity codes are random: read the number back from the output.
    const number = /TS-[abcdefghjkmnpqrstuvwxyz23456789]{6}/.exec(created.stdout)?.[0] ?? '';
    expect(number).not.toBe('');

    // The argv rewrite: a bare reference after `task` still reaches the show path.
    const shown = await run(['task', number], project);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toContain('Filed in a hurry');

    const updated = await run(
      [
        '--json',
        'task',
        'update',
        number,
        '--title',
        'Filed properly',
        '--priority',
        'critical',
        '--effort',
        '4h',
        '--branch',
        'feature/golden-contract',
      ],
      project,
    );
    expect(updated.code, updated.stderr).toBe(0);
    expect(JSON.parse(updated.stdout).data).toMatchObject({
      title: 'Filed properly',
      priority: 'critical',
      estimated_effort: '4h',
      branch_name: 'feature/golden-contract',
      updated: true,
    });

    const raw = await readFile(
      join(workspace, 'inbox', 'tasks', `${number}.md`),
      'utf-8',
    );
    const front = (parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(raw)?.[1] ?? '') ?? {}) as Record<
      string,
      unknown
    >;
    expect(front).toMatchObject({
      title: 'Filed properly',
      priority: 'critical',
      estimated_effort: '4h',
      branch_name: 'feature/golden-contract',
    });
  });
});
