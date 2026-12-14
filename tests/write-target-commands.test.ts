/**
 * The write commands actually run the target-area guard (command level; the guard's own
 * rules are in tests/write-target.test.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, loadConfig: vi.fn() };
});
vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

const readlineQuestion = vi.fn();
const fakeInterface = () => ({
  question: (q: string, cb: (answer: string) => void) => {
    cb(readlineQuestion(q) as string);
  },
  close: () => {},
});
vi.mock('node:readline', () => ({
  createInterface: fakeInterface,
  default: { createInterface: fakeInterface },
}));

import { createCommand } from '../src/commands/create.js';
import { statusCommand } from '../src/commands/status.js';
import { logCommand } from '../src/commands/log.js';
import { issueRegisterCommand } from '../src/commands/issues.js';
import { ideaAddCommand } from '../src/commands/ideas.js';
import { vibeLogCommand } from '../src/commands/vibes.js';
import { subtaskCommand } from '../src/commands/subtask.js';
import { assignCommand } from '../src/commands/assign.js';
import { startCommand } from '../src/commands/start.js';
import { taskUpdateCommand } from '../src/commands/task-update.js';
import { depAddCommand, depRemoveCommand } from '../src/commands/dep.js';
import { issueResolveCommand, issueStatusCommand } from '../src/commands/issues.js';
import { ideaStatusCommand, ideaUpdateCommand } from '../src/commands/ideas.js';
import { vibeUpdateCommand, vibeDeleteCommand } from '../src/commands/vibes.js';
import { docMetaCommand } from '../src/commands/doc-meta.js';
import { docUpdateCommand } from '../src/commands/doc-update.js';
import { docPatchCommand } from '../src/commands/doc-patch.js';
import {
  docShareCommand,
  docUnshareCommand,
  docVisibilityCommand,
} from '../src/commands/doc-share.js';
import { loadConfig } from '../src/config.js';
import { createAdapter } from '../src/adapters/factory.js';

const mockLoadConfig = vi.mocked(loadConfig);
const mockCreateAdapter = vi.mocked(createAdapter);

describe('write commands announce their target area', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let cwd: string;
  let originalCwd: string;
  const savedEnv = { ...process.env };
  let stdinTTY: unknown;
  let stdoutTTY: unknown;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    stdinTTY = process.stdin.isTTY;
    stdoutTTY = process.stdout.isTTY;
    (process.stdin as { isTTY?: unknown }).isTTY = false;
    (process.stdout as { isTTY?: unknown }).isTTY = false;
    for (const key of ['ORBITMAP_AREA', 'ORBITMAP_MODE', 'ORBITMAP_YES', 'ORBITMAP_NO_AREA_ECHO']) {
      delete process.env[key];
    }
    mockLoadConfig.mockResolvedValue({} as never);
    // The commands resolve from process.cwd(); this repo has its own .orbitmap/config.json,
    // which would supply a `project-config` rung and hide the weak-rung cases under test.
    cwd = mkdtempSync(join(tmpdir(), 'orbitmap-write-cmd-'));
    originalCwd = process.cwd();
    process.chdir(cwd);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    (process.stdin as { isTTY?: unknown }).isTTY = stdinTTY;
    (process.stdout as { isTTY?: unknown }).isTTY = stdoutTTY;
    process.env = { ...savedEnv };
    errorSpy.mockRestore();
    logSpy.mockRestore();
    rmSync(cwd, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  const stderr = () => errorSpy.mock.calls.map((c) => String(c[0])).join('\n');

  /** Every write path, with the adapter double it needs and the label it must echo. */
  const WRITES: Array<{ label: string; method: string; run: () => Promise<void> }> = [
    {
      label: 'create task',
      method: 'createTask',
      run: () => createCommand('T', { json: false, area: 'acme-app' }),
    },
    {
      label: 'split task',
      method: 'createSubtasks',
      run: () => subtaskCommand('TS-1', 'S', { json: false, area: 'acme-app' }),
    },
    {
      label: 'register issue',
      method: 'registerIssue',
      run: () =>
        issueRegisterCommand({ json: false, area: 'acme-app', title: 't', description: 'd' }),
    },
    {
      label: 'add idea',
      method: 'createIdea',
      run: () => ideaAddCommand({ json: false, area: 'acme-app', content: 'c' }),
    },
    {
      label: 'log vibe',
      method: 'logVibe',
      run: () => vibeLogCommand({ json: false, area: 'acme-app', content: 'c', type: 'note' }),
    },
  ];

  for (const { label, method, run } of WRITES) {
    it(`${label} echoes the resolved target area and rung`, async () => {
      vi.clearAllMocks();
      process.exitCode = undefined;
      mockLoadConfig.mockResolvedValue({} as never);
      mockCreateAdapter.mockResolvedValue({
        [method]: vi.fn().mockResolvedValue({
          data: {
            title: 'T',
            status: 'todo',
            priority: 'medium',
            display_number: 'TS-1',
            created_subtasks: [{ title: 'S', status: 'todo' }],
            type: 'note',
            assigned: true,
            display_number_: null,
          },
        }),
      } as never);

      await run();

      expect(stderr()).toContain(`${label} → creates in area acme-app`);
      expect(stderr()).toContain('--area flag');
      expect(stderr()).not.toContain('WARNING');
    });
  }


  // ── id-targeted writes: honest wording, announced but never interactive ──────

  /**
   * These commands act on an object named by id. The resolved area scopes the *lookup*,
   * so it cannot misplace the write — a mismatch is a NOT_FOUND, not a stray object.
   */
  const EXISTING: Array<{ label: string; methods: string[]; run: () => Promise<void> }> = [
    {
      label: 'update task status',
      methods: ['updateTaskStatus'],
      run: () => statusCommand('TS-1', 'done', { json: false, area: 'acme-app' }),
    },
    {
      label: 'log work',
      methods: ['logWork'],
      run: () => logCommand('TS-1', 'm', { json: false, area: 'acme-app', type: 'note' }),
    },
    {
      label: 'assign',
      methods: ['assignItem'],
      run: () => assignCommand('TS-1', 'agent-1', { json: false, area: 'acme-app' }),
    },
    {
      label: 'start task',
      methods: ['startTask'],
      run: () => startCommand('TS-1', { json: false, area: 'acme-app' }),
    },
    {
      label: 'update task content',
      methods: ['editTaskContent'],
      run: () =>
        taskUpdateCommand('TS-1', { json: false, area: 'acme-app', title: 'x' }),
    },
    {
      label: 'add task dependency',
      methods: ['addTaskDependency'],
      run: () => depAddCommand('TS-1', 'TS-2', { json: false, area: 'acme-app' }),
    },
    {
      label: 'remove task dependency',
      methods: ['removeTaskDependency'],
      run: () => depRemoveCommand('TS-1', 'TS-2', { json: false, area: 'acme-app' }),
    },
    {
      label: 'resolve issue',
      methods: ['updateIssueStatus'],
      run: () =>
        issueResolveCommand('IS-1', {
          json: false,
          area: 'acme-app',
          status: 'resolved',
          resolution: 'fixed',
        }),
    },
    {
      label: 'update issue status',
      methods: ['updateIssueStatus'],
      run: () => issueStatusCommand('IS-1', 'investigating', { json: false, area: 'acme-app' }),
    },
    {
      label: 'update idea status',
      methods: ['updateIdeaStatus'],
      run: () => ideaStatusCommand('ID-1', { json: false, area: 'acme-app', status: 'accepted' }),
    },
    {
      label: 'update idea',
      methods: ['editIdeaContent'],
      run: () =>
        ideaUpdateCommand('ID-1', { json: false, area: 'acme-app', title: 'Sharpened' }),
    },
    {
      label: 'update vibe',
      methods: ['updateVibe'],
      run: () => vibeUpdateCommand('VB-1', { json: false, area: 'acme-app', title: 't' }),
    },
    {
      // `--yes` is the confirmation for the DELETION, not for the target area; the area
      // echo has to happen either way.
      label: 'delete vibe',
      methods: ['deleteVibe'],
      run: () => vibeDeleteCommand('VB-1', { json: false, area: 'acme-app', yes: true }),
    },
    {
      label: 'update document metadata',
      methods: ['updateDocumentMetadata'],
      run: () => docMetaCommand('doc-1', { json: false, area: 'acme-app', type: 'guide' }),
    },
    {
      label: 'patch document',
      methods: ['patchDocument'],
      run: () =>
        docPatchCommand('doc-1', {
          json: false,
          area: 'acme-app',
          baseVersion: '1',
          replaceSection: '## Intro',
          content: 'x',
        }),
    },
    {
      label: 'share document',
      methods: ['shareDocument'],
      run: () => docShareCommand('doc-1', 'other-area', { json: false, area: 'acme-app' }),
    },
    {
      label: 'unshare document',
      methods: ['unshareDocument'],
      run: () => docUnshareCommand('doc-1', 'other-area', { json: false, area: 'acme-app' }),
    },
    {
      label: 'set document visibility',
      methods: ['setDocumentVisibility'],
      run: () =>
        docVisibilityCommand('doc-1', 'other-area', { json: false, area: 'acme-app' }),
    },
  ];

  for (const { label, methods, run } of EXISTING) {
    it(`${label} says "scoped to area", not "creates in"`, async () => {
      const spies = Object.fromEntries(
        methods.map((m) => [m, vi.fn().mockResolvedValue({ data: { id: 'x', version: 2 } })]),
      );
      mockCreateAdapter.mockResolvedValue(spies as never);

      await run();

      expect(stderr()).toContain(`${label} → scoped to area acme-app`);
      expect(stderr()).not.toContain('creates in area');
      expect(methods.some((m) => spies[m]!.mock.calls.length > 0)).toBe(true);
    });
  }

  it('update document (file-backed) announces the lookup scope', async () => {
    const file = join(cwd, 'doc.md');
    writeFileSync(file, '# Hi\n');
    mockCreateAdapter.mockResolvedValue({
      presignedUpdate: vi.fn().mockResolvedValue(null),
      updateDocument: vi.fn().mockResolvedValue({ data: { document_id: 'doc-1', version: 2 } }),
    } as never);

    await docUpdateCommand('doc-1', { json: false, area: 'acme-app', file });

    expect(stderr()).toContain('update document → scoped to area acme-app');
  });

  it('a declined confirmation aborts the write — createTask is never called', async () => {
    (process.stdin as { isTTY?: unknown }).isTTY = true;
    (process.stdout as { isTTY?: unknown }).isTTY = true;
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);
    const createTask = vi.fn();
    mockCreateAdapter.mockResolvedValue({
      createTask,
      getAreas: vi.fn().mockResolvedValue({ data: [{ slug: 'demo' }, { slug: 'acme-app' }] }),
    } as never);
    readlineQuestion.mockReturnValue('n');

    await createCommand('T', { json: false });

    expect(createTask).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain('WRITE_TARGET_DECLINED');
  });
});
