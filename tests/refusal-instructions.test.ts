/**
 * The refusal carrier (API 10.8.0).
 *
 * A rejection the server wants the agent to retry after acting on rides an
 * `instructions` sibling of `error` (not inside it) — e.g. `intent_close_blocked` on the
 * 422 `INTENT_CLOSE_OPEN_ITEMS` an intent close raises while it still has open work
 * items (see the vendored golden `error-422-intent-close-open-items.json`). Same
 * contract as the success-path `instructions` sibling of `data` (pinned in
 * `intent-instructions.test.ts` / `status-instructions.test.ts`): `text` arrives fully
 * rendered and must reach the terminal verbatim — a refusal an agent is meant to act on
 * must not go unseen just because it rode the error path instead of a success envelope.
 *
 * Two layers:
 * - `CloudAdapter` parses the envelope: {@link OrbitMapAPIError.fromResponse} must lift
 *   the top-level `instructions` sibling onto the thrown error, not drop it.
 * - `printError` renders it, on BOTH the `--json` and text branches.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { OrbitMapAPIError } from '../src/errors.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { printError } from '../src/output.js';
import { loadGolden } from './contract/fixtures.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';

/** The vendored golden (contract 10.8.0) as the wire shape: `error` + sibling `instructions`. */
function intentCloseBlockedGolden(): {
  error: { code: string; message: string; status: number; open_items: unknown };
  instructions: { rule: string; text: string };
} {
  return loadGolden('error-422-intent-close-open-items') as {
    error: { code: string; message: string; status: number; open_items: unknown };
    instructions: { rule: string; text: string };
  };
}

describe('CloudAdapter — refusal carrier parsing', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lifts the instructions sibling onto the thrown OrbitMapAPIError', async () => {
    const golden = intentCloseBlockedGolden();
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify(golden), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const error = (await new CloudAdapter('key', 'orbitmap-cli', API_URL)
      .getTasks()
      .catch((e: unknown) => e)) as OrbitMapAPIError;

    expect(error).toBeInstanceOf(OrbitMapAPIError);
    expect(error.code).toBe('INTENT_CLOSE_OPEN_ITEMS');
    expect(error.status).toBe(422);
    expect(error.instructions).toEqual(golden.instructions);
    // The rest of `error` (beyond code/message/status/details) is folded into `details`,
    // same as every other rich error (403s, the 409 reassign confirmation) — `open_items`
    // rides there, not lost.
    expect(error.details?.['open_items']).toEqual(golden.error.open_items);
  });
});

describe('printError — refusal carrier rendering', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  function refusalError(): OrbitMapAPIError {
    const golden = intentCloseBlockedGolden();
    return new OrbitMapAPIError(
      golden.error.message,
      golden.error.code,
      golden.error.status,
      { open_items: golden.error.open_items },
      golden.instructions,
    );
  }

  it('text mode: prints the error line, then the Instructions block verbatim', () => {
    const error = refusalError();
    printError(error, false);

    const rendered = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(rendered).toContain('Error [INTENT_CLOSE_OPEN_ITEMS] (422):');
    // The marker contract: header at column 0, reachable by the same grep the
    // emit-instructions hook uses on a success envelope.
    expect(rendered).toMatch(/^Instructions \(/m);
    expect(rendered).toContain(error.instructions!.text);
  });

  it('--json mode: the envelope carries an instructions sibling of error, untouched', () => {
    const error = refusalError();
    printError(error, true);

    const parsed = JSON.parse(errSpy.mock.calls[0]?.[0] as string) as {
      error: { code: string };
      instructions?: { rule: string; text: string };
    };
    expect(parsed.error.code).toBe('INTENT_CLOSE_OPEN_ITEMS');
    expect(parsed.instructions).toEqual(error.instructions);
  });

  it('text mode: a list of objects in the details is readable', () => {
    printError(
      new OrbitMapAPIError('No list.', 'INTENT_OUTCOMES_REQUIRED', 422, { problems: [{ code: 'bad_numbering', line: 2 }] }),
      false,
    );

    expect(errSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('problems: {"code":"bad_numbering","line":2}');
  });

  it('omits the instructions key (both modes) when the error carries none', () => {
    const error = new OrbitMapAPIError('Nope.', 'SOME_ERROR', 400);

    printError(error, true);
    const parsedJson = JSON.parse(errSpy.mock.calls[0]?.[0] as string) as Record<
      string,
      unknown
    >;
    expect(parsedJson).not.toHaveProperty('instructions');

    errSpy.mockClear();
    printError(error, false);
    const rendered = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(rendered).not.toContain('Instructions');
  });
});

describe('describeWorkLogRequirement — must not swallow the refusal carrier', () => {
  it('returns an instructions-carrying 422 untouched (no missing-logs rewrap)', async () => {
    const { describeWorkLogRequirement } = await import('../src/work-log.js');
    const golden = intentCloseBlockedGolden();
    const error = new OrbitMapAPIError(
      golden.error.message,
      golden.error.code,
      golden.error.status,
      { open_items: golden.error.open_items },
      golden.instructions,
    );

    // The misfiring signal: a status change with zero --log flags. Rewrapping the error
    // here would drop `instructions` entirely.
    const result = describeWorkLogRequirement(error, {
      entity: 'intent',
      statusChanged: true,
      logCount: 0,
    });

    expect(result).toBe(error);
    expect((result as OrbitMapAPIError).instructions?.rule).toBe('intent_close_blocked');
  });
});

/**
 * `INTENT_OUTCOMES_REQUIRED` (API 10.9.0) — the same refusal carrier, proven against
 * its own fixture rather than
 * `INTENT_CLOSE_OPEN_ITEMS`: the mechanism in `output.ts` needs no special-casing per
 * refusal code, so this is a second data point on the same code path, not new CLI logic.
 */
function intentOutcomesRequiredGolden(): {
  error: { code: string; message: string; status: number; problems: unknown };
  instructions: { rule: string; text: string };
} {
  return loadGolden('error-422-intent-outcomes-required') as {
    error: { code: string; message: string; status: number; problems: unknown };
    instructions: { rule: string; text: string };
  };
}

describe('printError — INTENT_OUTCOMES_REQUIRED (second refusal-carrier data point)', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.exitCode = undefined;
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  function refusalError(): OrbitMapAPIError {
    const golden = intentOutcomesRequiredGolden();
    return new OrbitMapAPIError(
      golden.error.message,
      golden.error.code,
      golden.error.status,
      { problems: golden.error.problems },
      golden.instructions,
    );
  }

  it('text mode: prints the error line, then the Instructions block verbatim', () => {
    const error = refusalError();
    printError(error, false);

    const rendered = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(rendered).toContain('Error [INTENT_OUTCOMES_REQUIRED] (422):');
    expect(rendered).toMatch(/^Instructions \(intent outcomes required\):/m);
    expect(rendered).toContain(error.instructions!.text);
    // Both problem lines from the golden's `problems[]` ride inside the rendered text.
    expect(rendered).toContain('no outcomes list at the top of the field');
    expect(rendered).toContain('no acceptance record under Source');
  });

  it('--json mode: the envelope carries an instructions sibling of error, untouched', () => {
    const error = refusalError();
    printError(error, true);

    const parsed = JSON.parse(errSpy.mock.calls[0]?.[0] as string) as {
      error: { code: string };
      instructions?: { rule: string; text: string };
    };
    expect(parsed.error.code).toBe('INTENT_OUTCOMES_REQUIRED');
    expect(parsed.instructions).toEqual(error.instructions);
  });
});

describe('CloudAdapter — INTENT_OUTCOMES_UNVERIFIED refusal carrier parsing', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lifts the instructions sibling and the `lines[]` detail onto the thrown error', async () => {
    const golden = loadGolden('error-422-intent-outcomes-unverified') as {
      error: { code: string; message: string; status: number; lines: unknown };
      instructions: { rule: string; text: string };
    };
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify(golden), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const error = (await new CloudAdapter('key', 'orbitmap-cli', API_URL)
      .getTasks()
      .catch((e: unknown) => e)) as OrbitMapAPIError;

    expect(error).toBeInstanceOf(OrbitMapAPIError);
    expect(error.code).toBe('INTENT_OUTCOMES_UNVERIFIED');
    expect(error.instructions).toEqual(golden.instructions);
    expect(error.details?.['lines']).toEqual(golden.error.lines);
  });
});

describe('intent update --close-with-open-items', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends close_with_open_items verbatim on the PATCH body', async () => {
    const { CloudAdapter } = await import('../src/adapters/cloud.js');
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ data: { status: 'done' } }), { status: 200 }),
    );
    const adapter = new CloudAdapter('key', 'https://test.orbitmap.ai/api/agent');
    await adapter.updateIntent('IN-a1b2c3', {
      status: 'done',
      logs: [{ type: 'note', content: 'closing with the relocate answer' }],
      close_with_open_items: 'relocate',
    });
    const [, init] = fetchSpy.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.close_with_open_items).toBe('relocate');
  });

  it('omits the field entirely when no answer is given', async () => {
    const { CloudAdapter } = await import('../src/adapters/cloud.js');
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ data: { status: 'build' } }), { status: 200 }),
    );
    const adapter = new CloudAdapter('key', 'https://test.orbitmap.ai/api/agent');
    await adapter.updateIntent('IN-a1b2c3', { status: 'build', logs: [{ type: 'note', content: 'plain transition without the answer' }] });
    const [, init] = fetchSpy.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect('close_with_open_items' in body).toBe(false);
  });

  it('rejects an invalid choice client-side, before any request', async () => {
    const { intentUpdateCommand } = await import('../src/commands/intent.js');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await intentUpdateCommand('IN-a1b2c3', {
      json: false,
      status: 'done',
      closeWithOpenItems: 'obliterate',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    const output = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(output).toContain('relocate, cancel, force');
  });
});
