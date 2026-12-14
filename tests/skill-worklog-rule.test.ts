/**
 * The work-log keep/drop rule in the gate skills.
 *
 * `code_change` is a caller-authorable type, so the rule's drop list ("mechanical facts
 * recoverable from git") must not forbid it: without an explicit exemption, workers obeying
 * the rule write why every decision was made and never what was built. One shared
 * definition carries the exemption and renders at the right indent in every gate skill.
 */
import { describe, expect, it } from 'vitest';
import {
  SKILLS,
  buildSkillFile,
} from '../src/agent-instructions.js';

const GATE_SKILLS = ['orbitmap-execute', 'orbitmap-plan', 'orbitmap-brainstorm', 'orbitmap-design'];

function bodyOf(name: string): string {
  const skill = SKILLS.find((s) => s.name === name);
  if (!skill) throw new Error(`skill ${name} not registered`);
  return buildSkillFile(skill);
}

describe('the keep/drop test has ONE definition', () => {
  it('renders into every gate skill', () => {
    for (const name of GATE_SKILLS) {
      expect(bodyOf(name), name).toContain('KEEP/DROP TEST');
    }
  });

  it('is absent from skills that never asked for it', () => {
    for (const name of ['orbitmap', 'orbitmap-docs']) {
      expect(bodyOf(name), name).not.toContain('KEEP/DROP TEST');
    }
  });

  it('renders at the indent each skill uses for its bullets', () => {
    // execute writes the block at the top level of a list; the three conversational
    // gates nest it one level deeper. A wrong indent renders as a broken list in the
    // installed SKILL.md, which is why this is pinned rather than eyeballed.
    expect(bodyOf('orbitmap-execute')).toContain('\n- KEEP/DROP TEST');
    for (const name of ['orbitmap-plan', 'orbitmap-brainstorm', 'orbitmap-design']) {
      expect(bodyOf(name), name).toContain('\n   - KEEP/DROP TEST');
    }
  });
});

describe('the rules do not forbid what they require', () => {
  it('exempts code_change from the mechanical-facts rule, in every gate skill', () => {
    for (const name of GATE_SKILLS) {
      const body = bodyOf(name);
      expect(body, name).toContain('EXEMPTION');
      expect(body, name).toContain('`code_change` is the one type');
    }
  });

  it('tells workers to close with one code_change entry', () => {
    // The worker contract is what a dispatched subagent actually reads — the skill body
    // is the orchestrator's. The rule has to reach both or workers keep not writing it.
    const execute = SKILLS.find((s) => s.name === 'orbitmap-execute');
    const contract = execute?.references?.['references/worker-contract.md'] ?? '';
    expect(contract).toContain('code_change');
    expect(contract).toContain('never a file listing');
  });
});
