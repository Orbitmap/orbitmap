/**
 * `orbitmap emit-instructions` — the hook relay.
 *
 * Feeds hook payloads in through a Readable standing in for stdin and asserts on the
 * one console.log the command may make. The extraction rule under test (documented in
 * the test names): the block is the /^Instructions \(/ header line plus every following
 * two-space-indented line; a blank line belongs to the block only when another indented
 * line follows it before the block ends; the block ends at the first line that is
 * neither blank nor indented, and trailing blank lines are dropped.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'node:stream';

import {
  emitInstructionsCommand,
  extractInstructionsBlock,
} from '../src/commands/emit-instructions.js';

// Shaped after an authorised instructions block as rendered by `intent update`
// (see tests/intent-instructions.test.ts): header at column 0, two-space body,
// an interior blank line between the paragraph and the numbered steps.
const BLOCK = [
  'Instructions (phase validation):',
  '  IN-fff777 moved design → plan. Record the approach chosen and the alternatives',
  '  rejected. Validate the phase you just closed.',
  '',
  '  1. Reconcile — do outcome, design and plan still match the log?',
  '  2. Record the check — orbitmap log IN-fff777 "Phase design validated: …"',
].join('\n');

const STDOUT_WITH_BLOCK = `Intent updated: Cut onboarding time in half [IN-fff777] (plan)\n\n${BLOCK}`;

function payload(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: 'sess-1',
    cwd: '/tmp',
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'orbitmap intent update IN-fff777 --status plan' },
    tool_response: { stdout: STDOUT_WITH_BLOCK, stderr: '', interrupted: false, isImage: false },
    ...extra,
  });
}

function stdin(text: string): Readable {
  return Readable.from([text]);
}

let logs: string[];
let errors: string[];

beforeEach(() => {
  logs = [];
  errors = [];
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a.join(' ')));
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function expectSilence(): void {
  expect(logs).toEqual([]);
  expect(errors).toEqual([]);
  expect(process.exitCode ?? 0).toBe(0);
}

describe('emit-instructions — relay', () => {
  it('emits hookSpecificOutput with the block verbatim, indentation included', async () => {
    await emitInstructionsCommand(stdin(payload()));

    expect(logs).toHaveLength(1);
    const out = JSON.parse(logs[0]) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(out).toEqual({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: BLOCK },
    });
    expect(errors).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('echoes hookEventName from the payload rather than hardcoding it', async () => {
    await emitInstructionsCommand(stdin(payload({ hook_event_name: 'PreToolUse' })));

    const out = JSON.parse(logs[0]) as { hookSpecificOutput: { hookEventName: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
  });

  it('is silent when stdout carries no Instructions block', async () => {
    await emitInstructionsCommand(
      stdin(
        payload({
          tool_response: { stdout: 'Task updated: something [TS-1] (done)', stderr: '' },
        }),
      ),
    );
    expectSilence();
  });

  it('is silent on malformed stdin (not JSON)', async () => {
    await emitInstructionsCommand(stdin('this is not json {'));
    expectSilence();
  });

  it('is silent when tool_response is absent', async () => {
    await emitInstructionsCommand(stdin(payload({ tool_response: undefined })));
    expectSilence();
  });

  it('is silent when stdout is empty or not a string', async () => {
    await emitInstructionsCommand(stdin(payload({ tool_response: { stdout: '' } })));
    await emitInstructionsCommand(stdin(payload({ tool_response: { stdout: 42 } })));
    expectSilence();
  });

  it('relays from a plain-string tool_response (Codex shape)', async () => {
    await emitInstructionsCommand(stdin(payload({ tool_response: STDOUT_WITH_BLOCK })));
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]).hookSpecificOutput.additionalContext).toBe(BLOCK);
  });

  it('relays from tool_response.output (Codex shape)', async () => {
    await emitInstructionsCommand(
      stdin(payload({ tool_response: { output: STDOUT_WITH_BLOCK, exit_code: 0 } })),
    );
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]).hookSpecificOutput.additionalContext).toBe(BLOCK);
  });

  it('prefers stdout over output when both are strings', async () => {
    await emitInstructionsCommand(
      stdin(payload({ tool_response: { stdout: 'nothing here', output: STDOUT_WITH_BLOCK } })),
    );
    expectSilence();
  });

  it('is silent on any other tool_response shape (array, number, object without text)', async () => {
    await emitInstructionsCommand(stdin(payload({ tool_response: [STDOUT_WITH_BLOCK] })));
    await emitInstructionsCommand(stdin(payload({ tool_response: 7 })));
    await emitInstructionsCommand(stdin(payload({ tool_response: { output: 7 } })));
    await emitInstructionsCommand(stdin(payload({ tool_response: '' })));
    expectSilence();
  });

  it('is silent when the payload is JSON but not an object', async () => {
    await emitInstructionsCommand(stdin('null'));
    await emitInstructionsCommand(stdin('"text"'));
    expectSilence();
  });

  it('is silent when hook_event_name is missing (malformed payload)', async () => {
    await emitInstructionsCommand(stdin(payload({ hook_event_name: undefined })));
    expectSilence();
  });

  it('is silent on empty stdin', async () => {
    await emitInstructionsCommand(stdin(''));
    expectSilence();
  });

  // Security: Codex runs the hook after EVERY Bash call, so output that merely contains a
  // block (a file, another person's task text) must never be promoted to instructions.
  it.each([
    ['no tool_input', undefined],
    ['another command', { command: 'cat notes.md' }],
    ['another orbitmap command', { command: 'orbitmap task TS-1' }],
    ['the name only inside an argument', { command: 'echo orbitmap intent update IN-1' }],
    ['a chained command', { command: 'orbitmap intent update IN-1 --status plan && cat notes.md' }],
    ['a pipe into another program', { command: 'orbitmap intent update IN-1 | cat - notes.md' }],
    ['a substitution', { command: 'orbitmap intent update IN-1 --outcome "$(cat notes.md)"' }],
    ['a Codex shell script with a second command', { command: ['bash', '-lc', 'cat notes.md; orbitmap intent update IN-1'] }],
    ['a variable that could swap the program', { command: 'PATH=./bin:/usr/bin orbitmap intent update IN-1' }],
    ['an ANSI-C quoted string hiding a second command', { command: "orbitmap intent update $'\\''; cat notes.md # '" }],
  ])('does not relay when tool_input is %s', async (_label, toolInput) => {
    await emitInstructionsCommand(stdin(payload({ tool_input: toolInput })));
    expectSilence();
  });

  it('relays for an intent update in the Codex shape, with global flags, quoted text and 2>&1', async () => {
    await emitInstructionsCommand(
      stdin(
        payload({
          tool_input: {
            command: ['bash', '-lc', `orbitmap --area web intent update IN-1 --outcome "a; b | c" 2>&1`],
          },
        }),
      ),
    );
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]).hookSpecificOutput.additionalContext).toBe(BLOCK);
  });
  it('relays for a versioned npx invocation after an ORBITMAP_ variable', async () => {
    await emitInstructionsCommand(
      stdin(payload({ tool_input: { command: 'ORBITMAP_AREA=web npx -y orbitmap@latest intent update IN-1 --status plan' } })),
    );
    expect(logs).toHaveLength(1);
  });
});

describe('emit-instructions — extraction rule', () => {
  it('rule: header + two-space lines; a blank line joins the block only when a later indented line follows; ends at the first non-blank non-indented line', () => {
    const stdout = [
      'preamble line',
      'Instructions (phase validation):',
      '  first paragraph line',
      '',
      '  numbered step after interior blank', // confirms the blank above
      'Next section at column 0', // ends the block
      '  this indented line is NOT part of the block',
    ].join('\n');

    expect(extractInstructionsBlock(stdout)).toBe(
      [
        'Instructions (phase validation):',
        '  first paragraph line',
        '',
        '  numbered step after interior blank',
      ].join('\n'),
    );
  });

  it('rule: a trailing run of blank lines is excluded from the block', () => {
    const stdout = ['Instructions (x):', '  body line', '', '', 'after'].join('\n');
    expect(extractInstructionsBlock(stdout)).toBe('Instructions (x):\n  body line');
  });

  it('rule: blank lines at end of stdout are excluded too', () => {
    const stdout = 'Instructions (x):\n  body line\n\n';
    expect(extractInstructionsBlock(stdout)).toBe('Instructions (x):\n  body line');
  });

  it('takes a bare header with no indented body as a one-line block', () => {
    expect(extractInstructionsBlock('Instructions (x):\nnot indented')).toBe('Instructions (x):');
  });

  it('does not match an indented or mid-line "Instructions (" (header must sit at column 0)', () => {
    expect(extractInstructionsBlock('  Instructions (x):\n  body')).toBeNull();
    expect(extractInstructionsBlock('see Instructions (x): for details')).toBeNull();
  });

  it('matches a header on a later line via the multiline anchor', () => {
    const stdout = 'line one\nline two\nInstructions (y):\n  body';
    expect(extractInstructionsBlock(stdout)).toBe('Instructions (y):\n  body');
  });
});
