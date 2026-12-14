/**
 * Every list prints an identifier the follow-up command accepts.
 *
 * Six listings each need it: `orbit list` prints the UUID because `orbit attach/detach
 * --id` takes nothing else; `vibe list` prints an identifier so `vibe show` is reachable
 * from its own list; `docs` prints the ID (doc-share and friends are pinned to a uuid
 * route) and keeps `_workspace`, so an area document and a workspace document can be told
 * apart; `task` shows subtasks by display number (or uuid), never an ordinal `1..n` no
 * command accepts; `subtask` prints an identifier, not only a title and a status.
 * `get VB-x` is the pattern.
 *
 * These tests read the rendered TABLE, not the JSON — the failure mode is data that is in
 * `--json` all along while the human-facing output throws it away.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));
vi.mock('../src/write-target.js', () => ({ confirmWriteTarget: vi.fn(async () => {}) }));

import { createAdapter } from '../src/adapters/factory.js';
import { orbitListCommand } from '../src/commands/orbit.js';
import { vibeListCommand } from '../src/commands/vibes.js';
import { docsCommand } from '../src/commands/docs.js';
import { issueListCommand } from '../src/commands/issues.js';
import { ideaListCommand } from '../src/commands/ideas.js';
import { printTaskDetail } from '../src/commands/task.js';
import { subtaskCommand } from '../src/commands/subtask.js';

const ORBIT_UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';
const DOC_UUID = '019efe55-0188-72a8-9715-68533efa3ad6';
const SUB_UUID = '019fba02-110d-70e7-922e-e5dfa22e8957';

/** Everything written to stdout during the call, as one string. */
function output(): string {
  return vi.mocked(console.log).mock.calls.map((c) => c.join(' ')).join('\n');
}

/** Point `createAdapter` at an object with just the methods the command under test calls. */
function withAdapter(methods: Record<string, unknown>): void {
  vi.mocked(createAdapter).mockImplementation(async () => methods as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('orbit list prints the UUID the orbit commands require', () => {
  beforeEach(() => {
    withAdapter({
      listOrbits: async () => ({
        data: [
          {
            id: ORBIT_UUID,
            name: 'Platform Health',
            slug: 'platform-health',
            status: 'active',
            color: null,
          },
        ],
        meta: { count: 1 },
      }),
    });
  });

  it('shows the id alongside the slug', async () => {
    await orbitListCommand({ json: false });

    const out = output();
    // Both, not one: `orbit show`/`create --orbit` take the slug, `orbit attach --id` and
    // `intent orbit` take the uuid. Dropping either re-breaks one half of the workflow.
    expect(out).toContain(ORBIT_UUID);
    expect(out).toContain('platform-health');
  });
});

describe('vibe list prints VB- numbers', () => {
  it('shows display_number, which `vibe show` accepts', async () => {
    withAdapter({
      listVibes: async () => ({
        data: [
          {
            id: '019cc8a1-0000-7000-8000-000000000001',
            vibe_number: 'fff777',
            display_number: 'VB-fff777',
            type: 'note',
            title: 'Looked at the cache',
            content: 'irrelevant',
            author: { type: 'agent', id: '1', name: 'Alan' },
            created_at: '2026-07-31T21:08:45+00:00',
          },
        ],
        meta: { count: 1 },
      }),
    });

    await vibeListCommand({ json: false });

    const out = output();
    expect(out).toContain('VB-fff777');
    // The author arrives as an object; the table prints its name, never `[object Object]`.
    expect(out).toContain('Alan');
    expect(out).not.toContain('[object Object]');
  });

  it('falls back to the bare code, then the uuid, when the number is missing', async () => {
    withAdapter({
      listVibes: async () => ({
        data: [
          {
            id: 'uuid-only-vibe',
            type: 'note',
            title: 'No number served',
            content: 'c',
            author: null,
            created_at: '2026-07-31T21:08:45+00:00',
          },
        ],
        meta: { count: 1 },
      }),
    });

    await vibeListCommand({ json: false });

    // Never an empty identifier column: `vibe show` takes a uuid too.
    expect(output()).toContain('uuid-only-vibe');
  });
});

describe('docs prints the ID and the workspace/area scope', () => {
  it('shows the uuid doc-share needs and distinguishes the two scopes', async () => {
    withAdapter({
      getDocuments: async () => ({
        data: [
          {
            id: DOC_UUID,
            title: 'Agent Playbook',
            context: null,
            slug: 'agent-playbook',
            type: 'guide',
            version: 3,
            status: 'published',
            updated_at: '2026-07-31T21:08:45+00:00',
            _shared: false,
            _workspace: true,
            sections_count: 24,
          },
          {
            id: '019efe55-0000-7000-8000-000000000002',
            title: 'CLI Architecture',
            context: null,
            slug: 'cli-architecture',
            type: 'architecture',
            version: 1,
            status: 'published',
            updated_at: '2026-07-31T21:08:45+00:00',
            _shared: false,
            _workspace: false,
            sections_count: 37,
          },
        ],
        meta: { count: 2 },
      }),
    });

    await docsCommand({ json: false });

    const out = output();
    expect(out).toContain(DOC_UUID);
    // Without `_workspace` these two rows would look identical.
    expect(out).toContain('workspace');
    expect(out).toContain('area');
  });
});

describe('task subtasks are addressable', () => {
  const BASE = {
    task: {
      id: 'parent-uuid',
      area_id: 'area-1',
      parent_task_id: null,
      agent_id: null,
      title: 'Parent',
      description: null,
      status: 'in_progress',
      priority: 'high',
      delivery_status: null,
      agent_instructions: null,
      branch_name: null,
      sort_order: 0,
      estimated_effort: null,
      created_at: '2026-07-31T21:08:45+00:00',
      updated_at: '2026-07-31T21:08:45+00:00',
      task_number: 'parent',
      display_number: 'TS-parent',
    },
    logs: [],
    area: { name: 'orbitmap-cli', git_url: null, default_branch: 'main', agent_instructions_template: null },
    dependencies: { depends_on: [], blocks: [], related: [] },
    available_docs: [],
    workspace_knowledge: [],
    orbit_docs: [],
  };

  it('prints the display number when the provider serves one', () => {
    printTaskDetail({
      data: {
        ...BASE,
        subtasks: [
          { id: SUB_UUID, task_number: 'ab12cd', display_number: 'TS-ab12cd', title: 'Sub one', status: 'todo', priority: 'medium', sort_order: 0 },
        ],
      },
    } as never);

    const out = output();
    expect(out).toContain('TS-ab12cd');
  });

  it('falls back to the uuid — never the 1..n ordinal, which no command accepts', () => {
    // This is today's provider behaviour: the subtasks block selects only
    // id/title/status/priority/sort_order, so no display number is served.
    printTaskDetail({
      data: {
        ...BASE,
        subtasks: [
          { id: SUB_UUID, title: 'Sub one', status: 'todo', priority: 'medium', sort_order: 0 },
          { id: 'second-uuid', title: 'Sub two', status: 'done', priority: 'low', sort_order: 1 },
        ],
      },
    } as never);

    const out = output();
    expect(out).toContain(SUB_UUID);
    expect(out).toContain('second-uuid');
    // The old output numbered the rows 1 and 2 under a `#` heading.
    expect(out).not.toMatch(/^#\s/m);
  });
});

describe('subtask creation names the thing it created', () => {
  it('prints an identifier, not just the title and status', async () => {
    withAdapter({
      createSubtasks: async () => ({
        data: {
          parent_task_id: 'parent-uuid',
          created_subtasks: [
            { id: SUB_UUID, title: 'Sub one', status: 'todo', agent_id: 'a', sort_order: 0 },
          ],
        },
      }),
    });

    await subtaskCommand('TS-parent', 'Sub one', { json: false, yes: true });

    const printed = vi
      .mocked(console.log)
      .mock.calls.concat(vi.mocked(console.error).mock.calls)
      .map((c) => c.join(' '))
      .join('\n');
    expect(printed).toContain(SUB_UUID);
    expect(printed).toContain('Sub one');
  });
});

// ── Area grouping: live when the field is served, invisible when it is not ──

describe('issue and idea lists group by area only once the payload carries one', () => {
  const ISSUE = {
    id: 'i1',
    issue_number: 'aaa111',
    display_number: 'IS-aaa111',
    title: 'Broken thing',
    severity: 'high',
    status: 'open',
    created_at: '2026-07-31T21:08:45+00:00',
  };

  it('degrades to the flat table when no row names an area', async () => {
    withAdapter({ listIssues: async () => ({ data: [ISSUE], meta: { count: 1 } }) });

    await issueListCommand({ json: false });

    const out = output();
    expect(out).toContain('IS-aaa111');
    // No heading, no empty Area column — the plain table.
    expect(out).not.toContain('──');
    expect(out).not.toContain('Narrow this down');
  });

  it('groups under an area heading once the payload serves the `area` block', async () => {
    withAdapter({
      listIssues: async () => ({
        data: [
          { ...ISSUE, area: { id: 'a1', slug: 'orbitmap-cli', name: 'orbitmap-cli' } },
          { ...ISSUE, id: 'i2', display_number: 'IS-bbb222', area: { id: 'a2', slug: 'acme-app', name: 'acme-app' } },
        ],
        meta: { count: 2 },
      }),
    });

    await issueListCommand({ json: false });

    const out = output();
    expect(out).toContain('── orbitmap-cli (orbitmap-cli) (1) ──');
    expect(out).toContain('── acme-app (acme-app) (1) ──');
    expect(out).toContain('Narrow this down with --area <slug>');
  });

  it('ideas degrade the same way', async () => {
    withAdapter({
      listIdeas: async () => ({
        data: [
          {
            id: 'd1',
            idea_number: 'ccc333',
            display_number: 'ID-ccc333',
            title: 'An idea',
            content: 'c',
            status: 'pending',
            priority: 'medium',
            created_at: '2026-07-31T21:08:45+00:00',
          },
        ],
        meta: { count: 1 },
      }),
    });

    await ideaListCommand({ json: false });

    const out = output();
    expect(out).toContain('ID-ccc333');
    expect(out).not.toContain('──');
  });
});
