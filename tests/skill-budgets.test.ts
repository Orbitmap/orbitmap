/**
 * Word budgets for every installed skill.
 *
 * Extends the always-on hook line budget (agent-instructions.test.ts) to whole skill bodies: each skill's word count
 * is pinned, so growth is a deliberate, reviewed budget bump rather than drift.
 * This is a PASSIVE drift guard, not a size target: word count is tracked, never
 * optimized for. Numbers follow content changes in whichever direction, adjusted
 * in the same PR with a one-line justification in the PR body.
 *
 * Budgets are set with ~3% headroom over the size at pinning time. If an edit
 * trips one, bump the number in the same PR with a line in the PR body saying
 * why the skill deserves to be bigger.
 */
import { describe, it, expect } from 'vitest';

import { SKILLS, SKILL_ORBITMAP_FRONTMATTER } from '../src/agent-instructions.js';

/** name → max words (frontmatter + body + reference files). */
const WORD_BUDGETS: Record<string, number> = {
  orbitmap: 2610,
  'orbitmap-execute': 4650, // includes references/worker-contract.md
  'orbitmap-plan': 3825,
  'orbitmap-brainstorm': 3730,
  'orbitmap-design': 3235,
  'orbitmap-docs': 540,
};

const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;

describe('skill word budgets — growth is a reviewed decision, not drift', () => {
  it('every skill has a budget and every budget has a skill', () => {
    expect(Object.keys(WORD_BUDGETS).sort()).toEqual(SKILLS.map((s) => s.name).sort());
  });

  for (const skill of SKILLS) {
    it(`${skill.name} stays within ${WORD_BUDGETS[skill.name]} words`, () => {
      const referenceWords = Object.values(skill.references ?? {}).reduce(
        (sum, content) => sum + words(content),
        0,
      );
      const total = words(skill.frontmatter) + words(skill.body) + referenceWords;
      expect(total).toBeLessThanOrEqual(WORD_BUDGETS[skill.name]);
    });
  }
});

describe('core skill description budget', () => {
  it('stays within the order of magnitude of the gate skills\' descriptions', () => {
    // A sanity ceiling, not a line-count pin: the description is what an agent routes on
    // before any body loads, and it must not balloon. The gate skills' descriptions run
    // 5-7 wrapped source lines.
    expect(SKILL_ORBITMAP_FRONTMATTER.split('\n').length).toBeLessThanOrEqual(10);
  });
});
