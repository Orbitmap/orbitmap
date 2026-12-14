/**
 * The probe machinery of the skill-command proofs, shared by the files-mode proof
 * (`skills-commands-on-files.test.ts`) and the Postgres one (`pg/skills-on-postgres.test.ts`):
 * the extractor that reads `orbitmap <command> --flags` out of the exported skill texts, a
 * well-formed argv per command, a sample value per flag, and the classifier of what the built
 * CLI answers. Mode-specific parts (workspace setup, what may be refused) stay in the test files.
 */
import { SKILLS } from '../../src/agent-instructions.js';
import type { Sandbox } from './cli-sandbox.js';

// ── Seeded refs ────────────────────────────────────────────────────────────

// Entity codes are random, so the numbers are filled in by `seed()` from its create calls.
export const R = {
  TS: '',
  TS2: '',
  IN: '',
  MS: '',
  IS: '',
  ID: '',
  VB: '',
  DOC: 'probe-doc',
  AREA: 'web-app',
  UUID: '00000000-0000-4000-8000-000000000000',
};
export const LOG = 'note:A probe work log entry long enough to pass';

export const OUTCOMES = [
  '# Outcomes list',
  '',
  '1. A user can run every skill on files. [user]',
  '',
  '## Source',
  '',
  'Outcomes accepted by Probe on 2026-12-02.',
].join('\n');

/** Create the records the probes point at, through the CLI of the (already initialised) sandbox. */
export async function seedProbeRecords(sandbox: Pick<Sandbox, 'runOk'>, docFile: string): Promise<void> {
  /** Run a create command with `--json` and return the display number it minted. */
  const created = async (...args: string[]): Promise<string> => {
    const result = await sandbox.runOk([...args, '--json']);
    return JSON.parse(result.stdout).data.display_number as string;
  };
  R.MS = await created('mission', 'create', 'Probe mission', '--outcome', 'probe');
  R.IN = await created('intent', 'create', 'Probe intent', '--outcome', OUTCOMES);
  R.TS = await created('create', 'Probe task one', '--intent', R.IN);
  R.TS2 = await created('create', 'Probe task two', '--intent', R.IN);
  R.IS = await created('issue', 'register', 'Probe issue', '--description', 'd');
  R.ID = await created('idea', 'add', 'a probe idea');
  R.VB = await created('vibe', 'log', 'a probe vibe', '--type', 'discovery');
  await sandbox.runOk(['doc-import', 'Probe Doc', '--file', docFile, '--type', 'guide']);
}

// ── Probes: one argv template per command, every flag value a skill may show ─

type Templates = (file: string) => string[][];

/** Arguments that make the command well-formed on the seeded workspace (flags excluded). */
export const PROBES: Record<string, Templates> = {
  context: () => [[]],
  areas: () => [[]],
  overview: () => [[]],
  tasks: () => [[]],
  intents: () => [[]],
  missions: () => [[]],
  docs: () => [[]],
  task: () => [[R.TS]],
  get: () => [[R.TS]],
  start: () => [[R.TS]],
  status: () => [[R.TS, 'in_progress']],
  create: () => [['Probe task three']],
  split: () => [[R.TS, 'Probe subtask']],
  assign: () => [[R.TS]],
  'dep add': () => [[R.TS, R.TS2]],
  'dep remove': () => [[R.TS, R.TS2]],
  // `log` takes every kind of target.
  log: () => [R.TS, R.IN, R.MS, R.IS].map((ref) => [ref, 'A probe entry long enough to log']),
  'issue register': () => [['Probe issue two', '--description', 'd']],
  'issue list': () => [[]],
  'issue show': () => [[R.IS]],
  'issue status': () => [[R.IS, 'investigating']],
  'issue resolve': () => [[R.IS, '--resolution', 'fixed it properly']],
  'idea add': () => [['a second probe idea']],
  'idea list': () => [[]],
  'idea show': () => [[R.ID]],
  'idea status': () => [[R.ID, '--status', 'used']],
  'vibe log': () => [['a probe vibe two', '--type', 'discovery']],
  'vibe list': () => [[]],
  'vibe show': () => [[R.VB]],
  'mission list': () => [[]],
  'mission show': () => [[R.MS]],
  'mission create': () => [['Probe mission two']],
  'mission update': () => [[R.MS, '--desc', 'd']],
  'mission status': () => [[R.MS, 'active']],
  'mission link': () => [[R.MS, '--type', 'task', '--id', R.TS]],
  'mission unlink': () => [[R.MS, '--type', 'task', '--id', R.TS]],
  'intent list': () => [[]],
  'intent show': () => [[R.IN]],
  'intent create': () => [['Probe intent two']],
  'intent update': () => [[R.IN, '--title', 'Probe intent']],
  'intent link': () => [[R.IN, '--type', 'task', '--id', R.TS]],
  'intent unlink': () => [[R.IN, '--type', 'task', '--id', R.TS]],
  doc: () => [[R.DOC]],
  'doc-import': (file) => [['Probe Doc Two', '--file', file, '--type', 'guide']],
  'doc-update': (file) => [[R.DOC, '--file', file]],
  'doc-patch': () => [[R.DOC, '--base-version', '1', '--replace-section', '## Auth', '--content', 'x']],
  // Surfaces files mode refuses on purpose — present so the negative control can run them.
  'orbit list': () => [[]],
  'orbit show': () => [['some-orbit']],
  'intent orbit': () => [[R.IN, R.UUID]],
  'doc-share': () => [[R.DOC, R.AREA]],
  'doc-unshare': () => [[R.DOC, R.AREA]],
  'doc-visibility': () => [[R.DOC, R.AREA]],
};

/** Flags that take no value. */
export const BOOLEAN_FLAGS = new Set([
  '--slim',
  '--no-logs',
  '--no-bundle',
  '--full',
  '--confirm-reassign',
  '--dry-run',
  '--all',
  '--unassigned',
  '--force',
  '--clear',
  '--append',
  '--insert-section',
]);

/** Sample value per flag; `path --flag` keys override the generic `--flag` entry. */
export const FLAG_VALUES: Record<string, string> = {
  '--status': 'todo',
  'create --status': 'backlog',
  'intent update --status': 'design',
  'intent create --status': 'new',
  'mission status --status': 'active',
  '--type': 'note',
  'log --type': 'decision',
  'vibe log --type': 'discovery',
  'mission link --type': 'task',
  'mission unlink --type': 'task',
  'intent link --type': 'task',
  'intent unlink --type': 'task',
  'doc-import --type': 'guide',
  '--delivery': 'on_branch',
  get '--intent'() {
    return R.IN;
  },
  get '--mission'() {
    return R.MS;
  },
  '--area': R.AREA,
  '--areas': R.AREA,
  '--priority': 'high',
  '--log': LOG,
  '--meta': '{"files":["a.ts"]}',
  '--outcome': OUTCOMES,
  '--design': 'Design notes',
  '--plan': 'Plan notes',
  '--title': 'A title',
  '--desc': 'A description',
  '--description': 'A description',
  '--section': '## Auth',
  '--context': 'when relevant',
  '--severity': 'high',
  get '--resolved-task'() {
    return R.TS;
  },
  get '--id'() {
    return R.TS;
  },
  '--scope': 'workspace',
  '--resolution': 'fixed it properly',
  '--base-version': '1',
  '--content': 'content',
  '--after': '## Auth',
  '--replace-section': '## Auth',
  '--changelog': 'a change',
  '--source-path': 'docs/x.md',
  '--close-with-open-items': 'force',
  get '--move-to'() {
    return R.MS;
  },
  '--limit': '5',
  '--agent': 'me',
  '--end-date': '2026-12-31',
};

const USAGE_ERROR =
  /unknown (command|option)|too many arguments|missing required argument|required option .* not specified/i;

interface Finding {
  command: string;
  argv: string[];
  detail: string;
}

export interface Report {
  /** Executed and refused as NOT_SUPPORTED_IN_LOCAL_MODE — the files-mode gaps. */
  refused: Finding[];
  /** Executed and rejected as an unknown command/option/argument shape. */
  usage: Finding[];
  /** No probe (command) or no sample value (flag) — the proof needs extending. */
  unprobed: string[];
  executed: number;
}

/** Run every extracted command + flag against the seeded workspace and classify. */
export async function probe(
  commands: readonly SkillCommand[],
  sandbox: Pick<Sandbox, 'run'>,
  docFile: string,
): Promise<Report> {
  const report: Report = { refused: [], usage: [], unprobed: [], executed: 0 };
  // The skills show the same command + flag in many places; one run per distinct argv proves
  // the same thing as one run per occurrence, at a fraction of the spawns.
  const seen = new Set<string>();

  const exec = async (command: string, argv: string[]): Promise<void> => {
    const id = argv.join('\0');
    if (seen.has(id)) return;
    seen.add(id);
    const result = await sandbox.run([...argv, '--json']);
    report.executed += 1;
    const output = `${result.stdout}\n${result.stderr}`;
    if (output.includes('NOT_SUPPORTED_IN_LOCAL_MODE')) {
      report.refused.push({ command, argv, detail: output.trim().slice(0, 200) });
    } else if (result.code !== 0 && USAGE_ERROR.test(output)) {
      report.usage.push({ command, argv, detail: output.trim().slice(0, 200) });
    }
  };

  for (const { path } of commands) {
    const key = path.join(' ');
    if (!PROBES[key]) report.unprobed.push(`command \`${key}\``);
  }

  for (const { path, flags } of commands) {
    const key = path.join(' ');
    const template = PROBES[key];
    if (!template) continue;

    for (const base of template(docFile)) {
      const argv = [...path, ...base];
      await exec(key, argv);
      for (const flag of flags) {
        if (argv.includes(flag)) continue; // already part of the well-formed command
        if (BOOLEAN_FLAGS.has(flag)) {
          await exec(`${key} ${flag}`, [...argv, flag]);
          continue;
        }
        const value = FLAG_VALUES[`${key} ${flag}`] ?? FLAG_VALUES[flag];
        if (value === undefined) {
          report.unprobed.push(`flag \`${flag}\` on \`${key}\``);
          continue;
        }
        await exec(`${key} ${flag}`, [...argv, flag, value]);
      }
    }
  }
  report.unprobed = [...new Set(report.unprobed)];
  return report;
}

/** Every command in every exported skill text (bodies and reference files). */
export function skillTexts(): Array<{ name: string; text: string }> {
  return SKILLS.flatMap((skill) => [
    { name: skill.name, text: skill.body },
    ...Object.entries(skill.references ?? {}).map(([file, text]) => ({
      name: `${skill.name}/${file}`,
      text,
    })),
  ]);
}

// ── Skill command extraction ───────────────────────────────────────────────

export interface SkillCommand {
  /** Command words, e.g. `['intent', 'update']`, `['doc-import']`, `['log']`. */
  path: string[];
  /** Every `--flag` shown on that command in the text (deduplicated, in order). */
  flags: string[];
  /** The text it was read from, for failure messages. */
  source: string;
}

/** Sub-commands of the command groups; a second word outside the list is a positional. */
const GROUP_SUBCOMMANDS: Record<string, readonly string[]> = {
  task: ['show', 'update'],
  issue: ['register', 'list', 'show', 'edit', 'resolve', 'status'],
  vibe: ['log', 'list', 'show', 'update', 'delete'],
  idea: ['list', 'show', 'add', 'update', 'status'],
  intent: ['list', 'show', 'create', 'update', 'link', 'unlink', 'orbit'],
  mission: ['list', 'show', 'create', 'update', 'status', 'link', 'unlink'],
  dep: ['add', 'remove'],
  orbit: ['list', 'show', 'create', 'update', 'items', 'attach', 'detach', 'area', 'dep'],
};

/** Code spans of a skill text: fenced-block lines (continuations joined) and inline spans. */
function codeSegments(text: string): string[] {
  const segments: string[] = [];
  let rest = text;
  rest = rest.replace(/```[a-z]*\n([\s\S]*?)```/g, (_m, block: string) => {
    segments.push(...block.replace(/\\\n\s*/g, ' ').split('\n'));
    return '';
  });
  for (const m of rest.matchAll(/`([^`]+)`/g)) {
    segments.push((m[1] as string).replace(/\s+/g, ' '));
  }
  return segments;
}

/**
 * Every `orbitmap <command> …` a skill text shows to the agent, as command path + flags.
 * `a|b|c` alternations expand to one command each. Only code spans count (inline backticks
 * and fenced blocks) — prose that merely mentions the word "orbitmap" is not a command.
 */
export function extractSkillCommands(text: string): SkillCommand[] {
  const found = new Map<string, SkillCommand>();

  for (const segment of codeSegments(text)) {
    const parts = segment.split(/(?<![\w-])orbitmap\s+/).slice(1);
    for (const part of parts) {
      const tokens = part.trim().split(/\s+/);
      const first = tokens[0] ?? '';
      if (!/^[a-z][a-z-]*(\|[a-z][a-z-]*)*$/.test(first)) continue;

      const firsts = first.split('|');
      const paths: string[][] = [];
      for (const head of firsts) {
        const subs = GROUP_SUBCOMMANDS[head];
        const second = tokens[1] ?? '';
        const alt = /^[a-z][a-z-]*(\|[a-z][a-z-]*)*$/.test(second) ? second.split('|') : [];
        if (subs && alt.length > 0 && alt.every((word) => subs.includes(word))) {
          for (const sub of alt) paths.push([head, sub]);
        } else {
          paths.push([head]);
        }
      }

      const flags = [...new Set(part.match(/(?<![\w-])--[a-z][a-z-]*/g) ?? [])];
      for (const path of paths) {
        const key = path.join(' ');
        const existing = found.get(key);
        if (existing) {
          existing.flags = [...new Set([...existing.flags, ...flags])];
        } else {
          found.set(key, { path, flags, source: part.slice(0, 80) });
        }
      }
    }
  }
  return [...found.values()];
}
