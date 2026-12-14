/**
 * The Instructions section in `task status` output (API 10.8.0).
 *
 * `PATCH /tasks/{id}/status` can carry server-composed agent instructions as a
 * top-level `instructions` sibling of `data` — the `task_close_check` rule, raised when
 * a task moves into `in_review`/`done` with close-out gaps (no closing `code_change` log
 * entry, or `delivery_status` unset). Same contract as the intent-update channel pinned
 * in `intent-instructions.test.ts`: the server renders the whole section (`Instructions
 * (…):` header at column 0, body indented two spaces) and the CLI passes those bytes
 * through untouched — text mode appends one blank line then the text verbatim, `--json`
 * dumps the raw envelope, key included.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { statusCommand } from '../src/commands/status.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';
const UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9b';

type Dict = Record<string, unknown>;

// Shaped after the vendored golden `task-update-status-close.json` (contract 10.8.0).
const INSTRUCTIONS_TEXT = [
  'Instructions (task close check):',
  '  TS-jjj222 moved to in_review, but its close-out record has gaps — fix them now:',
  '  - No closing code_change since in_progress — log what shipped before',
  '    finishing: orbitmap log TS-jjj222 "…" --type code_change',
  '  - The delivery status is not set — set it:',
  '    orbitmap status TS-jjj222 in_review --delivery <on_branch|merged|released>',
].join('\n');

const INSTRUCTIONS = { rule: 'task_close_check', text: INSTRUCTIONS_TEXT };

let fetchSpy: ReturnType<typeof vi.spyOn>;
let logs: string[];
let errors: string[];

/** Answers the PATCH with the given envelope extras riding beside `data`. */
function mockStatusEndpoint(envelopeExtra: Dict = {}): void {
  fetchSpy.mockImplementation((async () =>
    new Response(
      JSON.stringify({
        data: { task_id: UUID, status: 'in_review', delivery_status: null, updated: true },
        ...envelopeExtra,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as never);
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

describe('task status — Instructions section (text mode)', () => {
  it('renders the task_close_check section verbatim after the status line', async () => {
    mockStatusEndpoint({ instructions: INSTRUCTIONS });

    await statusCommand(UUID, 'in_review', { json: false, yes: true });

    expect(logs).toEqual([`Status updated to "in_review".\n\n${INSTRUCTIONS_TEXT}`]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('keeps the section after the delivery-status line when --delivery is also passed', async () => {
    mockStatusEndpoint({
      instructions: INSTRUCTIONS,
      data: { task_id: UUID, status: 'in_review', delivery_status: 'on_branch', updated: true },
    });

    await statusCommand(UUID, 'in_review', { json: false, yes: true, delivery: 'on_branch' });

    expect(logs).toEqual([
      `Status updated to "in_review". Delivery: on_branch.\n\n${INSTRUCTIONS_TEXT}`,
    ]);
  });

  it("renders exactly today's output when the response carries no instructions", async () => {
    mockStatusEndpoint();

    await statusCommand(UUID, 'in_review', { json: false, yes: true });

    expect(logs).toEqual(['Status updated to "in_review".']);
    expect(logs.join('\n')).not.toContain('Instructions');
  });
});

describe('task status — Instructions key in --json mode', () => {
  it('emits the raw envelope with the instructions key untouched', async () => {
    mockStatusEndpoint({ instructions: INSTRUCTIONS });

    await statusCommand(UUID, 'in_review', { json: true, yes: true });

    const parsed = JSON.parse(logs.join('\n')) as Dict;
    expect(parsed.instructions).toEqual(INSTRUCTIONS);
  });

  it('omits the key when the server sent none', async () => {
    mockStatusEndpoint();

    await statusCommand(UUID, 'in_review', { json: true, yes: true });

    const parsed = JSON.parse(logs.join('\n')) as Dict;
    expect(parsed).not.toHaveProperty('instructions');
  });
});
