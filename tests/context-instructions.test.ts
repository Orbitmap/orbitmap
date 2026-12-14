/**
 * The Instructions section in `orbitmap context` output.
 *
 * The server attaches a `first_intent` Instructions block to the `/context` envelope
 * while the workspace is empty — a top-level sibling of `data`, same shape and same
 * rendering contract as the block `intent update` and `status` already print (see
 * `tests/intent-instructions.test.ts`): text mode appends one blank line then the
 * `text` field verbatim, after all of today's human-readable output; `--json` dumps
 * the raw envelope, `instructions` key included, since it is already a passthrough
 * spread of the adapter response.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { createAdapter } from '../src/adapters/factory.js';
import { CloudAdapter } from '../src/adapters/cloud.js';
import { contextCommand, type ContextOutput } from '../src/commands/context.js';

const API_URL = 'https://test.orbitmap.ai/api/agent';

type Dict = Record<string, unknown>;

// The server's text arrives fully rendered (header + two-space body), same contract as
// every other Instructions carrier in this CLI — the CLI must pass it through untouched.
const INSTRUCTIONS_TEXT = [
  'Instructions (first_intent):',
  '  This workspace has no intents yet. Before building anything, frame the first one:',
  '  brainstorm an outcome, then design, plan and execute it.',
  '',
  '  Run `orbitmap intent-create "..."` to start.',
].join('\n');

const INSTRUCTIONS = { rule: 'first_intent', text: INSTRUCTIONS_TEXT };

function contextData(extra: Dict = {}): Dict {
  return {
    agent: { id: 'agent-1', name: 'Test Agent', slug: 'test-agent' },
    missions: [],
    intents: [],
    workitems: [],
    areas: [],
    documents: [],
    meta: { more: {} },
    ...extra,
  };
}

/** Answers the GET /context with the given envelope extras riding beside `data`. */
function mockContextEndpoint(fetchSpy: ReturnType<typeof vi.spyOn>, envelopeExtra: Dict = {}): void {
  fetchSpy.mockImplementation((async () =>
    new Response(JSON.stringify({ data: contextData(), ...envelopeExtra }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as never);
}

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

let root: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let fetchSpy: ReturnType<typeof vi.spyOn>;
let logs: string[];
let errors: string[];

beforeEach(() => {
  originalCwd = process.cwd();
  // A hermetic tmp cwd with no `.orbitmap/` anywhere above it — the local resolution
  // ladder (still real; only the adapter's network call is mocked) lands on the
  // documented default (cloud mode, workspace scope) rather than reading the
  // developer's real ~/.orbitmap or repository config.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-context-instructions-')));
  process.chdir(root);

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const configHome = join(root, 'home');
  mkdirSync(configHome, { recursive: true });
  writeFileSync(join(configHome, 'config.json'), '{}', 'utf-8');
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;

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
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('context — Instructions section (text mode)', () => {
  it('renders the block verbatim after the human-readable output, when the server sent one', async () => {
    mockContextEndpoint(fetchSpy, { instructions: INSTRUCTIONS });

    await contextCommand({ json: false });

    expect(errors).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);

    const output = logs.join('\n');
    // The last thing printed is one blank line then the server's text, untouched.
    expect(output.endsWith(`\n${INSTRUCTIONS_TEXT}`)).toBe(true);
    // The hook's grep — /^Instructions \(/m on stdout — must hit.
    expect(output).toMatch(/^Instructions \(/m);

    // Every non-empty line after the header is indented by two spaces, same marker
    // contract as `intent update` / `status`.
    const lines = output.split('\n');
    const headerIndex = lines.findIndex((line) => /^Instructions \(/.test(line));
    expect(headerIndex).toBeGreaterThan(-1);
    for (const line of lines.slice(headerIndex + 1)) {
      if (line !== '') expect(line).toMatch(/^ {2}/);
    }
  });

  it("renders byte-identical output to a response carrying no instructions", async () => {
    mockContextEndpoint(fetchSpy); // no `instructions` in the envelope

    await contextCommand({ json: false });

    expect(errors).toEqual([]);
    const withoutInstructions = logs.join('\n');
    expect(withoutInstructions).not.toContain('Instructions');
    expect(withoutInstructions.endsWith('\n')).toBe(false);

    // Re-run the exact same mocked response a second time: the output must be
    // byte-for-byte identical — no stray blank line, no missing/extra section.
    logs = [];
    await contextCommand({ json: false });
    expect(logs.join('\n')).toBe(withoutInstructions);
  });
});

describe('context --json — Instructions key', () => {
  it('passes the raw envelope through with the instructions key untouched', async () => {
    mockContextEndpoint(fetchSpy, { instructions: INSTRUCTIONS });

    await contextCommand({ json: true });

    expect(errors).toEqual([]);
    const parsed = JSON.parse(logs.join('\n')) as ContextOutput;
    expect(parsed.instructions).toEqual(INSTRUCTIONS);
    expect(parsed.data.agent.slug).toBe('test-agent');
  });

  it('omits the key when the server sent none', async () => {
    mockContextEndpoint(fetchSpy);

    await contextCommand({ json: true });

    const parsed = JSON.parse(logs.join('\n')) as Dict;
    expect(parsed).not.toHaveProperty('instructions');
  });
});
