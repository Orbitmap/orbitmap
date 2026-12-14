/**
 * The intent outcomes digest and multi-line TL;DRs in the CLI output:
 *
 * - `intent show` (printIntentDetail) and `intent update`'s success echo print the
 *   `Outcomes: <count> accepted <accepted_on> · <verified> verified · <struck> dropped`
 *   digest from `data.outcomes_summary` — or `Outcomes: <count> accepted · …` with no
 *   acceptance date, or `Outcomes: none` when the field carries no parsed list at all.
 * - `intent show --slim` (printIntentSlim) prints EVERY line of a multi-line TL;DR —
 *   the server's TL;DR is the accepted outcomes list (or a `# Summary` paragraph)
 *   joined by `\n`, not a single collapsed line — as `<label>:`
 *   followed by each line indented two spaces. The probe payload (`formatIntentSlim`,
 *   target ~150 tokens) does not carry `outcomes_summary`, so slim prints no Outcomes
 *   line — proven negatively below. Both TL;DR labels go through one `printTldrLine`.
 * - `orbitmap context` (`printIntents` / `printMissions`) applies the same multi-line
 *   TL;DR handling, indented under each handle.
 *
 * The golden `intent-show` digest is pinned in `tests/contract/commands.test.ts`; one
 * `intent update` case runs against the VENDORED golden (contract 10.9.0) so the exact wire
 * shape drives the assertion; the remaining shapes (null summary, no acceptance date, struck lines,
 * multi-line TL;DRs) are covered with hand-built payloads, since no single golden
 * fixture exercises all of them.
 *
 * Mocked provider throughout — no network, no credentials.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { intentShowCommand, intentUpdateCommand } from '../src/commands/intent.js';
import { contextCommand } from '../src/commands/context.js';
import { loadGolden } from './contract/fixtures.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';
const UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';

type Dict = Record<string, unknown>;

let fetchSpy: ReturnType<typeof vi.spyOn>;
let logs: string[];
let errors: string[];

function rendered(): string {
  return logs.join('\n');
}

function respond(body: unknown, status = 200): void {
  fetchSpy.mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }) as never,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.join(' ')));

  fetchSpy = vi.spyOn(globalThis, 'fetch');

  vi.mocked(createAdapter).mockImplementation(
    async () => new CloudAdapter('test-key', 'test-area', API_URL) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

// ---------------------------------------------------------------------------
// `intent show` — the Outcomes line (printIntentDetail)
// ---------------------------------------------------------------------------

describe('intent show prints the Outcomes line', () => {
  it('Outcomes: none when outcomes_summary is null (no parsed list)', async () => {
    respond({
      data: {
        id: UUID,
        intent_number: 'fff777',
        display_number: 'IN-fff777',
        name: 'Legacy intent',
        outcome: 'A plain paragraph, not an outcomes list.',
        outcomes_summary: null,
        design: null,
        plan: null,
        status: 'build',
        workspace_id: 'workspace-1',
        orbit_id: null,
        mission_id: null,
        assigned_user_id: null,
        assigned_agent_id: null,
        created_by: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    });

    await intentShowCommand('IN-fff777', { json: false });

    expect(rendered()).toContain('Outcomes: none');
  });

  it('omits the acceptance date when accepted_on is null', async () => {
    respond({
      data: {
        id: UUID,
        intent_number: 'fff777',
        display_number: 'IN-fff777',
        name: 'Fresh list, not yet dated',
        outcome: '# Outcomes list\n\n1. A user promise. [user]',
        outcomes_summary: { count: 3, verified: 1, struck: 0, accepted_on: null },
        design: null,
        plan: null,
        status: 'new',
        workspace_id: 'workspace-1',
        orbit_id: null,
        mission_id: null,
        assigned_user_id: null,
        assigned_agent_id: null,
        created_by: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    });

    await intentShowCommand('IN-fff777', { json: false });

    expect(rendered()).toContain('Outcomes: 3 accepted · 1 verified · 0 dropped');
    expect(rendered()).not.toMatch(/3 accepted \d{4}-\d{2}-\d{2}/);
  });
});

// ---------------------------------------------------------------------------
// `intent update` — the same line on the success echo
// ---------------------------------------------------------------------------

describe('intent update echoes the Outcomes line', () => {
  it('against the vendored golden (new → design)', async () => {
    respond(loadGolden('intent-update'));

    await intentUpdateCommand('IN-abcdef', { json: false, status: 'design' });

    expect(rendered()).toContain('Outcomes: 2 accepted 2026-09-09 · 0 verified · 0 dropped');
  });

  it('struck lines count separately from verified ones', async () => {
    respond({
      data: {
        id: UUID,
        intent_number: 'fff777',
        display_number: 'IN-fff777',
        name: 'Mixed outcomes',
        outcome: null,
        outcomes_summary: { count: 4, verified: 2, struck: 1, accepted_on: '2026-08-01' },
        design: null,
        plan: null,
        status: 'done',
        workspace_id: 'workspace-1',
        orbit_id: null,
        mission_id: null,
        assigned_user_id: null,
        assigned_agent_id: null,
        created_by: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    });

    await intentUpdateCommand('IN-fff777', { json: false, status: 'done' });

    expect(rendered()).toContain('Outcomes: 4 accepted 2026-08-01 · 2 verified · 1 dropped');
  });

  it('falls back to Outcomes: none when the response omits outcomes_summary entirely', async () => {
    // Defensive path: a server older than 10.9.0, or any envelope missing the key.
    respond({
      data: {
        id: UUID,
        intent_number: 'fff777',
        display_number: 'IN-fff777',
        name: 'Untouched by 10.9.0',
        outcome: null,
        design: null,
        plan: null,
        status: 'build',
        workspace_id: 'workspace-1',
        orbit_id: null,
        mission_id: null,
        assigned_user_id: null,
        assigned_agent_id: null,
        created_by: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    });

    await intentUpdateCommand('IN-fff777', { json: false, title: 'Renamed' });

    expect(rendered()).toContain('Outcomes: none');
  });
});

// ---------------------------------------------------------------------------
// `intent show --slim` — multi-line TL;DR, and NO Outcomes line
// ---------------------------------------------------------------------------

describe('intent show --slim prints every TL;DR line', () => {
  const MULTI_LINE_OUTCOME = [
    '1. A user can see the change described here. [user]',
    '2. The product no longer does the old thing. [user]',
  ].join('\n');

  function slimData(extra: Dict = {}): Dict {
    return {
      number: 'IN-fff777',
      name: 'Slim with a full list',
      status: 'build',
      outcome_tldr: MULTI_LINE_OUTCOME,
      design_tldr: 'A single-line design TL;DR.',
      plan_tldr: null,
      areas: [],
      mission: null,
      task_counts: {},
      updated_at: '2026-01-01T00:00:00Z',
      last_log_id: null,
      ...extra,
    };
  }

  it('a multi-line Outcome TL;DR prints the label alone, then every line indented', async () => {
    respond({ data: slimData() });

    await intentShowCommand('IN-fff777', { json: false, slim: true });

    const text = rendered();
    expect(text).toContain('Outcome TL;DR:\n  1. A user can see the change described here. [user]\n  2. The product no longer does the old thing. [user]');
    // The historical single-line form for a TL;DR with no newline.
    expect(text).toContain('Design TL;DR: A single-line design TL;DR.');
    expect(text).not.toContain('Plan TL;DR'); // null → omitted, unchanged
  });

  it('never prints an Outcomes: line — the probe payload carries no outcomes_summary', async () => {
    respond({ data: slimData() });

    await intentShowCommand('IN-fff777', { json: false, slim: true });

    expect(rendered()).not.toContain('Outcomes:');
  });
});

// ---------------------------------------------------------------------------
// `orbitmap context` — multi-line TL;DR under missions and intents
// ---------------------------------------------------------------------------

describe('orbitmap context prints every TL;DR line, indented', () => {
  const ENV_KEYS = [
    'ORBITMAP_MODE',
    'ORBITMAP_WORKSPACE',
    'ORBITMAP_WORKSPACE_ID',
    'ORBITMAP_AREA',
    'ORBITMAP_AGENT',
    'ORBITMAP_API_KEY',
    'ORBITMAP_API_URL',
    'ORBITMAP_CONFIG_HOME',
    'XDG_CONFIG_HOME',
  ] as const;

  let sandbox: string;
  let originalCwd: string;
  let savedEnv: Record<string, string | undefined>;

  const MULTI_LINE_MISSION_TLDR = 'Mission line one.\nMission line two.';
  const MULTI_LINE_INTENT_TLDR = [
    '1. First accepted outcome. [user]',
    '2. Second accepted outcome. [user]',
  ].join('\n');

  function respondContext(): void {
    fetchSpy.mockImplementation((async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith('/context')) {
        return new Response(JSON.stringify({ data: null }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          data: {
            agent: { id: 'agent-me', name: 'Fresh Agent', slug: 'fresh-agent' },
            workspace: { id: 'ws-1', name: 'Orbitmap', slug: 'orbitmap' },
            missions: [
              {
                number: 'MS-000001',
                name: 'Launch',
                status: 'active',
                outcome_tldr: MULTI_LINE_MISSION_TLDR,
              },
            ],
            intents: [
              {
                number: 'IN-abcdef',
                name: 'Grouped under the mission',
                status: 'build',
                mission: 'MS-000001',
                areas: [],
                outcome_tldr: MULTI_LINE_INTENT_TLDR,
                design_tldr: null,
                plan_tldr: null,
              },
              {
                number: 'IN-fedcba',
                name: 'Backlog intent',
                status: 'design',
                mission: null,
                areas: [],
                outcome_tldr: null,
                design_tldr: 'Design line one.\nDesign line two.',
                plan_tldr: null,
              },
            ],
            workitems: [],
            areas: [],
            documents: [],
            meta: { more: {} },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as never);
  }

  beforeEach(() => {
    originalCwd = process.cwd();
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-wazu8k-context-')));
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    process.env['ORBITMAP_CONFIG_HOME'] = join(sandbox, 'config');
    process.chdir(sandbox);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(sandbox, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('printMissions indents every line of a multi-line outcome TL;DR', async () => {
    respondContext();

    await contextCommand({ json: false });

    const text = rendered();
    expect(text).toContain('      Mission line one.\n      Mission line two.');
  });

  it('printIntents indents every line of a multi-line TL;DR, grouped and in the backlog', async () => {
    respondContext();

    await contextCommand({ json: false });

    const text = rendered();
    // Grouped under its mission: the handle line prints at 4 spaces, the TL;DR one
    // level deeper at 8 (`printIndentedTldr(tldr, \`${indent}    \`)` in printIntents).
    expect(text).toContain(
      '        1. First accepted outcome. [user]\n        2. Second accepted outcome. [user]',
    );
    // Backlog / other section — same indent, falls back to design_tldr (outcome is null).
    expect(text).toContain('        Design line one.\n        Design line two.');
  });
});
