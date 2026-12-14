/**
 * The installed skill set and its always-on hooks (src/agent-instructions.ts).
 *
 * The skills are product text for agents, so this file pins structure, not prose: which
 * skills ship, how files and marker blocks are assembled, the size of the always-loaded
 * layer, the load-order contract, and the few sentences whose exact wording is a stated
 * product requirement (each says so in a comment). Word budgets per skill live in
 * tests/skill-budgets.test.ts; the two-mode flow in tests/skills-mode-flow.test.ts; the
 * work-log rule in tests/skill-worklog-rule.test.ts. Whether every command a skill names is
 * accepted by the CLI is proven in tests/skills-commands-on-files.test.ts.
 */
import { describe, it, expect } from 'vitest';

import {
  SKILLS,
  SKILL_NAME,
  SESSION_FOCUS_SECTION,
  SKILL_ORBITMAP_BODY,
  SKILL_EXECUTE_BODY,
  SKILL_EXECUTE_REFERENCES,
  SKILL_PLAN_BODY,
  testPolicy,
  SKILL_BRAINSTORM_FRONTMATTER,
  SKILL_DESIGN_FRONTMATTER,
  SKILL_PLAN_FRONTMATTER,
  SKILL_EXECUTE_FRONTMATTER,
  SKILL_BRAINSTORM_BODY,
  SKILL_DESIGN_BODY,
  SKILL_DOCS_BODY,
  THIN_HOOK_SKILLS,
  THIN_HOOK_GENERIC,
  MARKER_START,
  MARKER_END,
  buildSkillFile,
  buildSkillsBlock,
  buildGenericBlock,
  skillScopeCaveatProject,
} from '../src/agent-instructions.js';

// ── Required sections ─────────────────────────────────────────────────────────
// The topics the skills must cover between them, as `##`/`###` section headings.
const REQUIRED_SECTIONS = [
  '## General behaviour',
  '## Area context',
  '## Task statuses',
  '## Task workflow',
  '## Logging',
  '## End of session or task',
  '### Status decision guide',
  '## Git workflow',
  '## Delivery flow',
  '## Planning mode',
  '## Documents',
  '## Rules',
  '## Error handling',
  '## Example workflows',
  '## Command reference',
] as const;

type SkillFileName = 'orbitmap' | 'orbitmap-execute' | 'orbitmap-plan' | 'orbitmap-docs';

const BODIES: Record<SkillFileName, string> = {
  'orbitmap': SKILL_ORBITMAP_BODY,
  'orbitmap-execute': SKILL_EXECUTE_BODY,
  'orbitmap-plan': SKILL_PLAN_BODY,
  'orbitmap-docs': SKILL_DOCS_BODY,
};

// Parity mapping: every required section → the skill file + heading that
// carries it in the CLI skill set.
const PARITY_MAP: Record<(typeof REQUIRED_SECTIONS)[number], { skill: SkillFileName; heading: string }> = {
  '## General behaviour': { skill: 'orbitmap', heading: '## General behaviour' },
  '## Area context': { skill: 'orbitmap', heading: '## Context' },
  '## Task statuses': { skill: 'orbitmap', heading: '## Task statuses' },
  '## Task workflow': { skill: 'orbitmap-execute', heading: '## Flow B — work on TS-x (single task)' },
  '## Logging': { skill: 'orbitmap-execute', heading: '## Logging' },
  '## End of session or task': {
    skill: 'orbitmap-execute',
    heading: '## End of session or task — MANDATORY',
  },
  '### Status decision guide': { skill: 'orbitmap-execute', heading: '### Status decision guide' },
  '## Git workflow': { skill: 'orbitmap-execute', heading: '## Git & delivery' },
  '## Delivery flow': { skill: 'orbitmap-execute', heading: '## Git & delivery' },
  '## Planning mode': { skill: 'orbitmap-execute', heading: 'Agents with a plan mode' },
  '## Documents': { skill: 'orbitmap-docs', heading: '## Token-efficient reading flow' },
  '## Rules': { skill: 'orbitmap-execute', heading: '## Rules' },
  '## Error handling': { skill: 'orbitmap', heading: '## Error handling' },
  // v2 dropped the worked example for the prescriptive Flow B steps (length budget).
  '## Example workflows': {
    skill: 'orbitmap-execute',
    heading: '## Flow B — work on TS-x (single task)',
  },
  '## Command reference': {
    skill: 'orbitmap',
    heading: '## Command reference (all commands accept --json)',
  },
};

const ALL_GENERATED = [
  buildSkillsBlock(),
  buildGenericBlock(),
  ...SKILLS.map((skill) => buildSkillFile(skill)),
].join('\n');

/** Collapse wrapping so assertions survive re-flowing of the source text. */
const flat = (t: string): string => t.replace(/\s+/g, ' ');

const HOOKS = [THIN_HOOK_SKILLS, THIN_HOOK_GENERIC];

describe('agent-instructions — the skill set', () => {
  it('maps every required section onto a skill heading', () => {
    expect(Object.keys(PARITY_MAP)).toHaveLength(REQUIRED_SECTIONS.length);
    for (const section of REQUIRED_SECTIONS) {
      const target = PARITY_MAP[section];
      expect(target, `no mapping for oracle section ${section}`).toBeDefined();
      expect(
        BODIES[target.skill],
        `oracle section ${section} → ${target.skill}: missing heading "${target.heading}"`,
      ).toContain(target.heading);
    }
  });

  it('installs exactly the six skills of the spec', () => {
    expect(SKILLS.map((s) => s.name)).toEqual([
      'orbitmap',
      'orbitmap-execute',
      'orbitmap-plan',
      'orbitmap-brainstorm',
      'orbitmap-design',
      'orbitmap-docs',
    ]);
    expect(SKILL_NAME).toBe('orbitmap');
  });

  it('never mentions the pre-6.3 project vocabulary', () => {
    expect(ALL_GENERATED).not.toContain('--project');
    expect(ALL_GENERATED).not.toContain('ORBITMAP_PROJECT_ID');
    expect(ALL_GENERATED).not.toContain('ORBITMAP_PROJECT');
    expect(ALL_GENERATED).not.toContain('project_id');
    expect(ALL_GENERATED).not.toContain('project-id');
    // "project" as an entity (the pre-6.3 name of Area) is gone. The only surviving
    // uses are adjectival ("project management", "project documentation") or the one
    // historical note that Area was formerly called Project.
    for (const match of ALL_GENERATED.matchAll(/projects?\b(?!\s*management|-management)/gi)) {
      const context = ALL_GENERATED.slice(Math.max(0, match.index - 40), match.index + 60);
      expect(
        /formerly Project|project documentation|This project tracks|project-management/i.test(context),
        `entity-style "project" wording found: …${context}…`,
      ).toBe(true);
    }
  });
});

describe('agent-instructions — the always-on hooks', () => {
  it('the hook builders take no environment input at all', () => {
    // Nothing environment-specific can enter CLAUDE.md / AGENTS.md: the block is a
    // constant per (scope, agent) — both are closed enums with defaults, never a path.
    expect(buildSkillsBlock.length).toBe(0);
    expect(buildGenericBlock.length).toBe(0);
    expect(buildSkillsBlock()).toBe(buildSkillsBlock());
    expect(buildSkillsBlock()).toBe(buildSkillsBlock('user', 'claude'));
    for (const scope of ['user', 'project'] as const) {
      for (const agent of ['claude', 'codex'] as const) {
        expect(buildSkillsBlock(scope, agent)).toBe(buildSkillsBlock(scope, agent));
        expect(buildSkillsBlock(scope, agent)).not.toContain(process.cwd());
      }
    }
  });

  it('keep the always-on layer small (system-instruction budget)', () => {
    // Every line here is loaded into every session; raising either ceiling is a reviewed decision.
    const skillsLines = THIN_HOOK_SKILLS.trim().split('\n').filter((l) => l.trim() !== '');
    const genericLines = THIN_HOOK_GENERIC.trim().split('\n').filter((l) => l.trim() !== '');
    expect(skillsLines.length).toBeLessThanOrEqual(17);
    expect(genericLines.length).toBeLessThanOrEqual(16);
  });

  it('point at the right deep layer', () => {
    expect(THIN_HOOK_SKILLS.toLowerCase()).toContain('skill');
    // The hook points at the skill SET and does not enumerate names: an inventory duplicates
    // the always-visible descriptions and goes stale on its own. Routing rides the descriptions.
    for (const skill of SKILLS) {
      if (skill.name === 'orbitmap') continue; // the CLI's own name, legitimately present
      expect(THIN_HOOK_SKILLS).not.toContain(`\`${skill.name}\``);
    }
    // Generic hook does not promise a skill that agents without a skills directory cannot load.
    expect(THIN_HOOK_GENERIC.toLowerCase()).not.toContain('skill');
  });

  it('trigger on what the user wants done, not only on OrbitMap nouns', () => {
    // A request such as "add a login page" names no OrbitMap noun; the hook must still match it.
    for (const hook of HOOKS) {
      expect(flat(hook)).toContain('build, add, change or fix something');
      expect(flat(hook)).toContain('in whatever words they use');
      // The nouns stay as a second, complementary trigger.
      expect(flat(hook)).toContain('backlog, tasks, missions, intents');
    }
  });

  it('the finish rule covers every entity that can carry a work log', () => {
    // Tasks, intents and missions are the only work-log targets; issues and ideas finish
    // through resolve/status and cannot take a log.
    for (const hook of HOOKS) {
      expect(flat(hook)).toContain('task, intent or mission');
      expect(hook).toContain('in_review');
    }
  });
});

describe('agent-instructions — the load-order contract', () => {
  it('every non-core skill requires the core skill, as the last sentence of its description', () => {
    for (const skill of SKILLS) {
      if (skill.name === 'orbitmap') continue;
      const description = flat(skill.frontmatter.split('description: >')[1] ?? '').replace(/---`?\s*$/, '').trim();
      expect(description.endsWith('Requires the `orbitmap` core skill.'), skill.name).toBe(true);
    }
  });

  it('the core skill does not require itself', () => {
    const core = SKILLS.find((s) => s.name === 'orbitmap');
    expect(core).toBeDefined();
    expect(core!.frontmatter).not.toContain('Requires the `orbitmap` core skill.');
  });

  it('the skills hook tells the agent to load core first (user-authorized wording, verbatim)', () => {
    // The user authorized this exact sentence. Any change to it is a change to always-on text
    // installed into ~/.claude/CLAUDE.md (and ~/.codex/AGENTS.md) and needs fresh
    // authorization, which is why it is pinned character-for-character here.
    expect(THIN_HOOK_SKILLS).toContain(
      "Load the core skill 'orbitmap' first, before any other orbitmap-* skill — they all build on it.",
    );
  });

  it('the gate flow is assemblable from the always-visible descriptions alone', () => {
    expect(SKILL_BRAINSTORM_FRONTMATTER).toContain('first gate');
    expect(SKILL_DESIGN_FRONTMATTER).toContain('second gate');
    expect(SKILL_PLAN_FRONTMATTER).toContain('third gate');
    expect(SKILL_EXECUTE_FRONTMATTER).toContain('fourth gate');
  });
});

describe('agent-instructions — assembly', () => {
  it('builds every skill file with valid frontmatter', () => {
    for (const skill of SKILLS) {
      const file = buildSkillFile(skill);
      expect(file.startsWith('---\n')).toBe(true);
      expect(file).toContain(`name: ${skill.name}`);
      expect(file).toContain('description: >');
      expect(file).toContain(`\n---\n\n${skill.body.split('\n')[0]}`);
      expect(file.endsWith('\n')).toBe(true);
    }
  });

  it('wraps the skills hook in markers and excludes the heavy bodies', () => {
    const block = buildSkillsBlock();
    expect(block.startsWith(MARKER_START)).toBe(true);
    expect(block.trimEnd().endsWith(MARKER_END)).toBe(true);
    expect(block).toContain(THIN_HOOK_SKILLS);
    // The config file stays thin — no full command reference inlined.
    expect(block).not.toContain('## Command reference');
  });

  it('the user-scope block is the same for both agents — no caveat', () => {
    expect(buildSkillsBlock('user', 'codex')).toBe(buildSkillsBlock('user', 'claude'));
    expect(buildSkillsBlock('user', 'codex')).not.toContain('PROJECT scope');
  });

  it('the project caveat names Claude Code\'s own folders', () => {
    const caveat = skillScopeCaveatProject('claude');
    expect(caveat).toContain("this directory's `.claude/skills/`");
    expect(caveat).toContain('`~/.claude/skills/`');
    expect(caveat).toContain('orbitmap setup-agent --scope user');
    expect(caveat).not.toContain('.agents/');
    expect(caveat).not.toContain('.codex/');
    expect(skillScopeCaveatProject()).toBe(caveat);
    expect(buildSkillsBlock('project', 'claude')).toContain(`${THIN_HOOK_SKILLS}\n${caveat}`);
    // The default agent stays Claude, so an existing project install does not churn.
    expect(buildSkillsBlock('project')).toBe(buildSkillsBlock('project', 'claude'));
  });

  it('the project caveat names Codex\'s own folders, including CODEX_HOME', () => {
    const caveat = skillScopeCaveatProject('codex');
    expect(caveat).toContain("this directory's `.agents/skills/`");
    expect(caveat).toContain('`~/.codex/skills/`');
    expect(caveat).toContain('`$CODEX_HOME/skills/`');
    expect(caveat).toContain('orbitmap setup-agent --scope user');
    expect(caveat).not.toContain('.claude/');
    const block = buildSkillsBlock('project', 'codex');
    expect(block).toContain(`${THIN_HOOK_SKILLS}\n${caveat}`);
    expect(block.startsWith(MARKER_START)).toBe(true);
    expect(block.trimEnd().endsWith(MARKER_END)).toBe(true);
  });

  it('inlines every skill body for the generic fallback block', () => {
    const block = buildGenericBlock();
    expect(block.startsWith(MARKER_START)).toBe(true);
    expect(block.trimEnd().endsWith(MARKER_END)).toBe(true);
    expect(block).toContain(THIN_HOOK_GENERIC);
    for (const skill of SKILLS) {
      expect(block).toContain(skill.body);
    }
    expect(block).toContain('## Command reference');
  });
});

// ── Session focus: the derivation flow an agent follows before acting ─────────
//
// The shared section lives once, in the core body. Assertions run against
// whitespace-collapsed text so they pin the rule, not the line breaks.

describe('agent-instructions — session focus', () => {
  const CORE_FLAT = flat(SESSION_FOCUS_SECTION);
  const SIX_BODIES: Array<[string, string]> = [
    ['orbitmap', SKILL_ORBITMAP_BODY],
    ['orbitmap-execute', SKILL_EXECUTE_BODY],
    ['orbitmap-plan', SKILL_PLAN_BODY],
    ['orbitmap-brainstorm', SKILL_BRAINSTORM_BODY],
    ['orbitmap-design', SKILL_DESIGN_BODY],
    ['orbitmap-docs', SKILL_DOCS_BODY],
  ];

  it('ships inside the core body and demands a one-line statement of the match', () => {
    expect(SKILL_ORBITMAP_BODY).toContain(SESSION_FOCUS_SECTION);
    expect(CORE_FLAT).toContain(
      "STATE the match in one line — the intent's NAME, its number only at first mention",
    );
  });

  it('offers to frame through the brainstorm gate instead of creating a bare shell', () => {
    expect(CORE_FLAT).toContain('offer to frame an intent (brainstorm gate) — never create a bare shell');
  });

  it('falls back to the fetched missions and intents when the offer is declined', () => {
    expect(CORE_FLAT).toContain('if declined, work from the fetched missions and intents ("look wider")');
  });

  it('turns INTENT_CLOSED into a stated re-derivation', () => {
    expect(CORE_FLAT).toContain('If a write fails INTENT_CLOSED: your focus is stale — re-derive and say so.');
  });

  it('no skill body or hook demands an unconditional context call', () => {
    const FORBIDDEN = [
      'START HERE',
      'context first',
      'context` first',
      'start from `orbitmap context`',
      'run `orbitmap context` first',
      'in ONE call everything',
      'one call gives',
    ];
    const texts: Array<[string, string]> = [...SIX_BODIES, ['skills hook', THIN_HOOK_SKILLS], ['generic hook', THIN_HOOK_GENERIC]];
    for (const [name, text] of texts) {
      for (const fragment of FORBIDDEN) {
        expect(flat(text), `${name}: still says "${fragment}"`).not.toContain(fragment);
      }
    }
  });
});

describe('agent-instructions — test policy', () => {
  it('reaches every place a test is decided, and every finished task records its tests', () => {
    const contract = SKILL_EXECUTE_REFERENCES['references/worker-contract.md'];
    expect(SKILL_PLAN_BODY).toContain(testPolicy('   '));
    expect(SKILL_EXECUTE_BODY).toContain(testPolicy());
    expect(contract).toContain(testPolicy('  '));
    // Product requirement: the locked policy text itself, not only its placement.
    expect(testPolicy()).toContain('Add one only for a guarantee nothing protects; zero new tests is a');
    expect(testPolicy()).toContain('a deletion names the test that takes over the guarantee or the requirement');
    // The worker report and both closing code_change entries carry the Tests record.
    expect(contract).toMatch(/- \*\*Tests\*\* — reused \/ added \/ changed \/ removed/);
    expect(contract).toContain('End the closing entry with one line — Tests: reused / added / changed / removed');
    expect(SKILL_EXECUTE_BODY).toContain('ends with one line — Tests: reused /');
  });
});
