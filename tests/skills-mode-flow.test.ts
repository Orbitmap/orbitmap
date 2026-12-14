/**
 * The two-mode gate flow (fast track / full cycle) in the installed skill text.
 *
 * These pin the structural invariants of the flow, not its prose: every instruction that
 * stops the agent or asks the user is qualified as full-cycle (the only exception: plan
 * never auto-chains into execution), both hooks name both modes, fast-track tasks are not
 * runnable before the user approves, and Flow B never starts a task whose intent is not at
 * `build`. The brainstorm outcomes-list example must parse with the server's grammar.
 */
import { describe, expect, it } from 'vitest';
import {
  SKILL_BRAINSTORM_BODY,
  SKILL_DESIGN_BODY,
  SKILL_PLAN_BODY,
  SKILL_EXECUTE_BODY,
  THIN_HOOK_SKILLS,
  THIN_HOOK_GENERIC,
} from '../src/agent-instructions.js';

/** Collapse wrapping so assertions survive re-flowing of the source text. */
const flat = (t: string): string => t.replace(/\s+/g, ' ').trim();

/** A `## Heading` section: from the heading line to the next `## ` heading (or the end). */
function section(body: string, heading: string): string {
  const start = body.indexOf(`\n${heading}\n`);
  if (start === -1) throw new Error(`section not found: ${heading}`);
  const from = start + 1;
  const next = body.indexOf('\n## ', from + heading.length);
  return next === -1 ? body.slice(from) : body.slice(from, next);
}

/** The text of numbered Flow step `n` (continuation lines included). */
function flowStep(body: string, n: number): string {
  const flow = section(body, '## Flow');
  const parts = flow.split(/^(?=\d+\. )/m);
  const step = parts.find((p) => p.startsWith(`${n}. `));
  if (!step) throw new Error(`flow step ${n} not found`);
  return step;
}

const DOT_BLOCK = /```dot\n([\s\S]*?)```/g;
const dotBlocks = (body: string): string[] => [...body.matchAll(DOT_BLOCK)].map((m) => m[1]);

describe('both hooks name both modes', () => {
  it.each([
    ['THIN_HOOK_SKILLS', THIN_HOOK_SKILLS],
    ['THIN_HOOK_GENERIC', THIN_HOOK_GENERIC],
  ])('%s names "fast track" and "full cycle"', (_name, hook) => {
    expect(hook).toContain('fast track');
    expect(hook).toContain('full cycle');
  });
});

describe('plan — fast track', () => {
  const s11 = flat(flowStep(SKILL_PLAN_BODY, 11));

  it('fast track keeps the intent at `plan` so the tasks are not runnable before approval', () => {
    expect(s11).toContain('keep the intent at `plan`');
    expect(s11).toContain('the tasks must not be runnable before the user approves');
  });
});

describe('execute — Flow B guard', () => {
  const flowB = flat(section(SKILL_EXECUTE_BODY, '## Flow B — work on TS-x (single task)'));

  it('Flow B does not start a task whose intent is not yet at `build`', () => {
    expect(flowB).toContain('a task linked to an intent that is not yet at `build`');
    expect(flowB).toContain('`orbitmap intent show IN-x --slim`');
    expect(flowB).toContain("is neither resumed nor started — its plan still awaits the user's approval");
    expect(flowB).toContain("point at the plan gate's checkpoint digest");
  });
});

// ── Stop-instruction consistency ────────────────────────────────────────────────

/** Lines that stop the agent, ask the user or forbid continuing. */
const STOP_PATTERN = /auto-chain|until the user has approved|get the user's approval|let the user pick/i;
const FULL_CYCLE_QUALIFIER = /FULL CYCLE|full cycle/;

/**
 * Split a skill body into "units" — a numbered step, a rule bullet or a paragraph — each
 * flattened to one line, so wrapped steps are judged as a whole. Out of scope (covered by
 * the core PRECEDENCE rule): dot blocks, the Key principles section; the frontmatter
 * description is not part of the body at all.
 */
function stopUnits(body: string): string[] {
  let text = body.replace(DOT_BLOCK, '');
  const kp = text.indexOf('\n## Key principles\n');
  if (kp !== -1) {
    const next = text.indexOf('\n## ', kp + 1);
    text = text.slice(0, kp) + (next === -1 ? '' : text.slice(next));
  }
  const units: string[][] = [];
  let prevBlank = true;
  let prevWasList = false;
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      prevBlank = true;
      continue;
    }
    const isHeading = /^#{1,6} /.test(line);
    const isListStart = /^(\d+\.|-) /.test(line);
    const isIndented = /^\s/.test(line);
    // A new unit starts at a heading, a list item, after a blank line, or when an
    // unindented plain line follows a list item (a paragraph after the list).
    const startsUnit = isHeading || isListStart || prevBlank || (prevWasList && !isIndented);
    if (startsUnit) {
      units.push([line]);
      prevWasList = isListStart;
    } else {
      units[units.length - 1].push(line);
    }
    prevBlank = false;
  }
  return units.map((u) => flat(u.join('\n')));
}

/** The one allowed exception: plan never auto-chains into execution, in either mode. */
const isExecutionChainException = (skill: string, unit: string): boolean =>
  skill === 'plan' &&
  /orbitmap-execute/.test(unit) &&
  /never auto-chain/i.test(unit) &&
  !/auto-chain into (design|plan)/i.test(unit);

const GATES: ReadonlyArray<readonly [string, string]> = [
  ['brainstorm', SKILL_BRAINSTORM_BODY],
  ['design', SKILL_DESIGN_BODY],
  ['plan', SKILL_PLAN_BODY],
];

describe('stop-instruction consistency — every stop instruction carries a full-cycle qualifier', () => {
  describe.each(GATES)('%s', (skill, body) => {
    const matches = stopUnits(body).filter((u) => STOP_PATTERN.test(u));

    it('the scan is not vacuous: stop instructions are found', () => {
      expect(matches.length).toBeGreaterThanOrEqual(skill === 'design' ? 5 : 3);
    });

    it('each matching step/bullet has FULL CYCLE / full cycle (or is the allowed plan exception)', () => {
      const missing = matches.filter(
        (u) => !FULL_CYCLE_QUALIFIER.test(u) && !isExecutionChainException(skill, u),
      );
      expect(missing, `stop instructions without a full-cycle qualifier:\n${missing.join('\n---\n')}`).toEqual([]);
    });
  });

  it('plan: exactly the execution-chain units are exempt, and they never mention a gate to skip', () => {
    const exempt = stopUnits(SKILL_PLAN_BODY).filter(
      (u) => STOP_PATTERN.test(u) && !FULL_CYCLE_QUALIFIER.test(u),
    );
    expect(exempt.length).toBeGreaterThanOrEqual(1);
    for (const u of exempt) expect(isExecutionChainException('plan', u)).toBe(true);
    expect(exempt.some((u) => u.startsWith('- Never auto-chain into execution'))).toBe(true);
  });
});

describe('brainstorm — outcomes list example', () => {
  const marker = 'Propose the list in the terminal in this exact format:';
  const fence = '```';

  /** Lines of the first fenced block after the "exact format" sentence. */
  function exampleLines(): string[] {
    const after = SKILL_BRAINSTORM_BODY.slice(SKILL_BRAINSTORM_BODY.indexOf(marker) + marker.length);
    const open = after.indexOf(fence);
    const close = after.indexOf(fence, open + fence.length);
    expect(open).toBeGreaterThanOrEqual(0);
    expect(close).toBeGreaterThan(open);
    return after.slice(open + fence.length, close).split('\n').map((l) => l.trimEnd()).filter((l) => l !== '');
  }

  it('example lines parse with the server grammar (`^\\d+\\.\\s` per line, nothing between heading and list)', () => {
    const lines = exampleLines();
    const list = lines[0] === '# Outcomes list' ? lines.slice(1) : lines;
    expect(list.length).toBeGreaterThanOrEqual(2);
    for (const l of list) expect(l, `not a numbered line: ${l}`).toMatch(/^\d+\.\s/);
    expect(list.map((l) => parseInt(l, 10))).toEqual(list.map((_, i) => i + 1));
  });
});
