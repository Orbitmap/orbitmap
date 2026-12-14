/**
 * The only end-to-end run of files mode through the built CLI: a user with NO account runs the OrbitMap skill
 * lifecycle on a files workspace, from `init` to a closed intent, and every gate the skills
 * rely on answers exactly as it does in the cloud.
 *
 *   init (files) → mission → intent → brainstorm → design → plan → tasks → execute →
 *   doc-patch → close
 *
 * The built CLI is spawned with no API key, `ORBITMAP_API_URL` at an unroutable address, a
 * temp HOME, and a preload that records (and throws on) every `fetch` / socket connection —
 * so "no network" is asserted, not assumed. Refusals and the guidance blocks are asserted
 * on the `--json` output: `error.code` for refusals, `instructions.rule` for guidance.
 *
 * The task file is also read back with an independent YAML parser, not the CLI's own store, so
 * a bug in the store's serialiser cannot make the run agree with itself.
 *
 * One test, because the steps are one story that each depend on the state the last left;
 * `step` names each stage in the failure message. Requires `npm run build`.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CLI,
  HAS_DIST,
  UNROUTABLE_API_URL,
  createSandbox,
  initFilesWorkspace,
  type RunResult,
  type Sandbox,
} from './support/cli-sandbox.js';

if (!HAS_DIST) {
  console.warn(`[e2e-files-skill-lifecycle] skipped: ${CLI} is missing — run \`npm run build\`.`);
}
const describeE2E = HAS_DIST ? describe : describe.skip;

let sandbox: Sandbox;

beforeAll(async () => {
  sandbox = await createSandbox();
});

afterAll(async () => {
  await sandbox.cleanup();
});

/** Run with `--json`; the caller asserts on the parsed payload. */
async function cli(...args: string[]): Promise<RunResult> {
  return sandbox.run([...args, '--json']);
}

/** Expect success; returns the parsed JSON (`data` + optional `instructions`). */
async function ok(...args: string[]): Promise<any> {
  const result = await cli(...args);
  if (result.code !== 0 || !result.json) {
    throw new Error(`\`orbitmap ${args.join(' ')}\` failed (${result.code})\n${result.stdout}\n${result.stderr}`);
  }
  return result.json;
}

/** Expect a refusal with this error code; returns the parsed JSON for further assertions. */
async function refused(code: string, ...args: string[]): Promise<any> {
  const result = await cli(...args);
  expect(result.code, `\`orbitmap ${args.join(' ')}\` should be refused`).not.toBe(0);
  expect(result.json?.error?.code, `\`orbitmap ${args.join(' ')}\``).toBe(code);
  return result.json;
}

/** The file `<code>.md` anywhere under `dir` (task files move with their intent or mission). */
async function findEntityFile(dir: string, code: string): Promise<string | undefined> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findEntityFile(path, code);
      if (found) return found;
    } else if (entry.name === `${code}.md`) {
      return path;
    }
  }
  return undefined;
}

/** Frontmatter and body of an entity file, parsed without the CLI's own store. */
async function readEntity(path: string): Promise<{ frontmatter: Record<string, unknown>; body: string }> {
  const raw = (await readFile(path, 'utf-8')).replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
  if (!match) throw new Error(`No YAML frontmatter in ${path}:\n${raw.slice(0, 200)}`);
  return {
    frontmatter: (parseYaml(match[1] as string) ?? {}) as Record<string, unknown>,
    body: match[2] ?? '',
  };
}

const OUTCOMES_UNACCEPTED = 'Users can run every OrbitMap skill on plain files.';

/** The accepted list: numbered lines with a user type, acceptance recorded under Source. */
const outcomes = (mark: string): string =>
  [
    '# Outcomes list',
    '',
    `1. A user can run every skill without an account. [user]${mark}`,
    `2. Closing an intent is gated by its tasks and outcomes. [user]${mark}`,
    '',
    '## Source',
    '',
    'Outcomes accepted by Walkthrough on 2026-12-02.',
  ].join('\n');

describeE2E('a full skill lifecycle on a files workspace, offline', () => {
  it(
    'init → mission → intent → design → plan → tasks → execute → doc-patch → close',
    async () => {
      // Entity codes are random: each number is read back from its create call.
      const CODE = /^(MS|IN|TS)-[abcdefghjkmnpqrstuvwxyz23456789]{6}$/;
      let MS = '';
      let IN = '';
      let TS1 = '';
      let TS2 = '';
      let stage = 'start';
      const step = (name: string): void => {
        stage = name;
      };

      try {
        // Control for the network trap itself: if it did not catch a connection, the
        // "no network" assertion at the end would prove nothing.
        step('network trap control');
        const probe = await sandbox.runNode(['-e', `try { fetch('${UNROUTABLE_API_URL}') } catch {}`]);
        expect(probe.code).toBe(0);
        expect((await sandbox.networkAttempts()).join('\n')).toContain('fetch');
        await writeFile(sandbox.netLog, '', 'utf-8'); // forget the control's own attempt

        // ── init (files): no key, no credentials ─────────────────────────────
        step('init --local');
        await initFilesWorkspace(sandbox);
        expect(existsSync(join(sandbox.home, '.orbitmap', 'credentials.json'))).toBe(false);
        expect(existsSync(join(sandbox.workspace, 'workspace.yml'))).toBe(true);

        // ── mission ──────────────────────────────────────────────────────────
        step('mission');
        const mission = await ok('mission', 'create', 'Open-source CLI', '--outcome', 'Files mode runs every skill');
        MS = mission.data.display_number;
        expect(MS).toMatch(CODE);
        await ok('mission', 'status', MS, 'active', '--log', 'decision:Starting the mission to prove the skills');

        // ── intent, with an outcome that is NOT yet an accepted list ─────────
        step('intent create');
        const intent = await ok('intent', 'create', 'Skills on files', '--outcome', OUTCOMES_UNACCEPTED);
        IN = intent.data.display_number;
        expect(IN).toMatch(CODE);
        expect(intent.data.status).toBe('new');
        await ok('mission', 'link', MS, '--type', 'intent', '--id', IN);

        // ── gates on leaving `new` ───────────────────────────────────────────
        step('status change without a log is refused');
        await refused('INTENT_STATUS_LOG_REQUIRED', 'intent', 'update', IN, '--status', 'design');

        step('leaving new without accepted outcomes is refused');
        const noOutcomes = await refused(
          'INTENT_OUTCOMES_REQUIRED',
          'intent',
          'update',
          IN,
          '--status',
          'design',
          '--log',
          'decision:Framing the outcome with the user before design',
        );
        expect(noOutcomes.instructions?.rule).toBe('intent_outcomes_required');

        // ── brainstorm: accept the outcomes, log decisions, move to design ───
        step('brainstorm → design');
        await ok('intent', 'update', IN, '--outcome', outcomes(''));
        await ok(
          'log',
          IN,
          'Mode: full brainstorm — the user accepted both outcome lines',
          '--type',
          'decision',
          '--meta',
          '{"source":"walkthrough"}',
        );
        const toDesign = await ok(
          'intent',
          'update',
          IN,
          '--status',
          'design',
          '--log',
          'decision:Outcome agreed with the user as two lines',
        );
        expect(toDesign.data.status).toBe('design');
        expect(toDesign.instructions.rule).toBe('phase_validation');

        // ── design → plan ────────────────────────────────────────────────────
        step('design → plan');
        await ok('intent', 'update', IN, '--design', '# Design\n\nReuse the files adapter as is.');
        const toPlan = await ok(
          'intent',
          'update',
          IN,
          '--status',
          'plan',
          '--log',
          'decision:Reuse the files adapter; nothing new to build',
        );
        expect(toPlan.data.status).toBe('plan');
        expect(toPlan.instructions.rule).toBe('phase_validation');

        // ── plan: tasks, dependency, plan notes, → build ─────────────────────
        step('plan: tasks');
        const created = (await ok('create', 'Wire the probe', '--intent', IN, '--priority', 'high')).data;
        TS1 = created.display_number;
        TS2 = (await ok('create', 'Write the docs', '--intent', IN)).data.display_number;
        expect(TS1).toMatch(CODE);
        expect(TS2).toMatch(CODE);
        expect(TS2).not.toBe(TS1);
        await ok('dep', 'add', TS2, TS1);
        await ok('intent', 'update', IN, '--plan', '1. Wire the probe\n2. Write the docs', '--areas', 'web-app');
        const toBuild = await ok(
          'intent',
          'update',
          IN,
          '--status',
          'build',
          '--log',
          'decision:Two tasks, probe first then docs',
          '--log',
          `note:Resume point is ${TS1}`,
        );
        expect(toBuild.data.status).toBe('build');
        expect(toBuild.instructions.rule).toBe('phase_validation');

        // ── execute: start, log, status changes ──────────────────────────────
        step('execute');
        const started = await sandbox.runOk(['start', TS1]);
        expect(started.stdout).toContain('Wire the probe');
        await ok('log', TS1, 'Implemented the probe against the built CLI', '--type', 'code_change');
        const inReview = await ok('status', TS1, 'in_review', '--delivery', 'on_branch');
        expect(inReview.data).toMatchObject({ status: 'in_review', delivery_status: 'on_branch' });

        step('the task file on disk');
        const taskFile = await findEntityFile(sandbox.workspace, TS1);
        expect(taskFile, `no ${TS1}.md under the workspace`).toBeDefined();
        const task = await readEntity(taskFile as string);
        expect(task.frontmatter).toMatchObject({
          id: created.task_id, // the identity the create envelope reported
          task_number: TS1,
          title: 'Wire the probe',
          status: 'in_review',
          delivery_status: 'on_branch',
          priority: 'high',
        });
        expect(task.body).toContain('## Work Log');
        expect(task.body).toContain('Implemented the probe against the built CLI');
        expect(task.body).toContain('Status changed from in_progress to in_review');
        await ok('intent', 'update', IN, '--status', 'in_review', '--log', 'note:All work is on its branch for review');

        // ── closing: open items, then unverified outcomes ────────────────────
        step('close with open tasks is refused');
        const openClose = await refused(
          'INTENT_CLOSE_OPEN_ITEMS',
          'intent',
          'update',
          IN,
          '--status',
          'done',
          '--log',
          'note:Trying to close while tasks are still open',
        );
        // Same-second creates share `created_at`, so the order of the two is not pinned.
        expect(openClose.error.details.open_items.map((i: { number: string }) => i.number).sort()).toEqual(
          [TS1, TS2].sort(),
        );
        expect(openClose.instructions?.rule).toBe('intent_close_blocked');

        step('finish the tasks');
        await ok('status', TS1, 'done', '--delivery', 'merged');
        await ok('status', TS2, 'cancelled');

        step('close done with unverified outcomes is refused');
        const unverified = await refused(
          'INTENT_OUTCOMES_UNVERIFIED',
          'intent',
          'update',
          IN,
          '--status',
          'done',
          '--log',
          'note:Everything shipped, closing the intent',
        );
        expect(unverified.error.details.lines).toEqual([1, 2]);
        expect(unverified.instructions?.rule).toBe('intent_outcomes_unverified');

        step('verify the outcomes, then close');
        await ok('intent', 'update', IN, '--outcome', outcomes(' ✅'));
        const closed = await ok(
          'intent',
          'update',
          IN,
          '--status',
          'done',
          '--log',
          'note:Both outcome lines verified against what shipped',
        );
        expect(closed.data.status).toBe('done');

        // ── the trail it left ────────────────────────────────────────────────
        step('work log trail');
        const shown = await ok('intent', 'show', IN);
        const types = new Set((shown.data.work_logs as Array<{ type: string }>).map((l) => l.type));
        expect(types).toContain('decision');
        expect(types).toContain('status_change');

        // ── documents: doc-patch replaces a section and bumps the version ────
        step('doc-patch');
        const docFile = join(sandbox.root, 'guide.md');
        await writeFile(docFile, '# Guide\n\nintro\n\n## Auth\n\nold auth text\n\n## Other\n\nkept\n', 'utf-8');
        const imported = await ok('doc-import', 'Guide', '--file', docFile, '--type', 'guide');
        expect(imported.data).toMatchObject({ slug: 'guide', version: 1 });
        const patched = await ok(
          'doc-patch',
          'guide',
          '--base-version',
          '1',
          '--replace-section',
          '## Auth',
          '--content',
          'new auth text',
        );
        expect(patched.data.version).toBe(2);
        const section = await sandbox.runOk(['doc', 'guide', '--section', '## Auth']);
        expect(section.stdout).toContain('new auth text');
        expect(section.stdout).not.toContain('old auth text');
        const full = await sandbox.runOk(['doc', 'guide', '--full']);
        expect(full.stdout).toContain('kept'); // the neighbouring section is untouched
        // A stale base version is refused, not silently merged.
        const stale = await cli(
          'doc-patch', 'guide', '--base-version', '1', '--replace-section', '## Auth', '--content', 'lost update',
        );
        expect(stale.code).not.toBe(0);

        // ── nothing left the machine ─────────────────────────────────────────
        step('no network');
        expect(await sandbox.networkAttempts()).toEqual([]);
        expect(existsSync(join(sandbox.home, '.orbitmap', 'credentials.json'))).toBe(false);
      } catch (err) {
        throw new Error(`walkthrough failed at step "${stage}": ${(err as Error).message}`);
      }
    },
    180_000,
  );
});
