/**
 * Static proof: every `orbitmap <command> --flag` the installed
 * skills tell an agent to run is accepted by files mode, never refused as
 * NOT_SUPPORTED_IN_LOCAL_MODE.
 *
 * How: the commands are read out of the EXPORTED skill texts (SKILLS: bodies + reference
 * files), then each command + each flag the skills show on it is EXECUTED through the built
 * CLI against a seeded files workspace. A semantic refusal (a gate, a validation error) is
 * fine — it proves the surface is wired; only a NOT_SUPPORTED_IN_LOCAL_MODE refusal (or a command /
 * option the CLI does not know at all) fails the check.
 *
 * A command or flag a skill starts using that has no probe here fails the test too, so the
 * proof cannot silently go stale: whoever adds it adds its probe, and the probe then shows
 * whether files mode accepts it. The negative control feeds the same check a synthetic skill
 * text that uses surfaces files mode refuses and asserts they are reported.
 *
 * Classification of what skills may NOT use in files mode (each is refused by the adapter,
 * pinned by the negative control): orbits (`orbit *`, `intent orbit`), document sharing and
 * visibility (`doc-share`, `doc-unshare`, `doc-visibility`), document scope (`doc-import
 * --scope`). Cloud-only commands that need an account but no adapter surface (`members`)
 * are not part of any skill and would fail the unprobed
 * check if one started using them — that is deliberate: the skill must then say what files
 * mode does instead.
 *
 * Requires `npm run build`; without `dist/` the file skips with a message.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CLI, HAS_DIST, createSandbox, initFilesWorkspace, type Sandbox } from './support/cli-sandbox.js';
import {
  extractSkillCommands,
  probe,
  seedProbeRecords,
  skillTexts,
} from './support/skill-probes.js';

if (!HAS_DIST) {
  console.warn(`[skills-commands-on-files] skipped: ${CLI} is missing — run \`npm run build\`.`);
}
const describeE2E = HAS_DIST ? describe : describe.skip;

let sandbox: Sandbox;
let docFile: string;

async function seed(): Promise<void> {
  await initFilesWorkspace(sandbox);
  docFile = join(sandbox.root, 'probe-doc.md');
  await writeFile(docFile, '# Probe Doc\n\nintro\n\n## Auth\n\nold auth\n', 'utf-8');
  await seedProbeRecords(sandbox, docFile);
}

describeE2E('every skill command is accepted by files mode', () => {
  beforeAll(async () => {
    sandbox = await createSandbox();
    await seed();
  }, 60_000);

  afterAll(async () => {
    await sandbox.cleanup();
  });

  it('extracts the commands the skills actually show (guards the extractor itself)', () => {
    const commands = skillTexts().flatMap(({ text }) => extractSkillCommands(text));
    const seen = new Set(commands.map((c) => c.path.join(' ')));
    // A spread across every skill and every command family the lifecycle needs.
    for (const expected of [
      'context',
      'intent show',
      'intent update',
      'intent create',
      'mission status',
      'log',
      'status',
      'start',
      'create',
      'dep add',
      'doc',
      'doc-import',
      'doc-update',
    ]) {
      expect(seen, `extractor missed \`orbitmap ${expected}\``).toContain(expected);
    }
    const flags = new Set(commands.flatMap((c) => c.flags));
    for (const expected of ['--log', '--status', '--meta', '--type', '--delivery', '--outcome']) {
      expect(flags, `extractor missed ${expected}`).toContain(expected);
    }
  });

  it(
    'files mode accepts every command and flag in the installed skills (no NOT_SUPPORTED_IN_LOCAL_MODE)',
    async () => {
      const commands = skillTexts().flatMap(({ name, text }) =>
        extractSkillCommands(text).map((c) => ({ ...c, source: `${name}: ${c.source}` })),
      );
      const report = await probe(commands, sandbox, docFile);

      expect(report.executed).toBeGreaterThan(50);
      expect(report.unprobed, 'skill uses a command/flag this proof has no probe for').toEqual([]);
      expect(report.refused, 'skill uses a surface files mode refuses').toEqual([]);
      expect(report.usage, 'skill uses a command/option the CLI does not know').toEqual([]);
    },
    240_000,
  );

  // Negative control: the check must be able to fail. A skill text that sends the agent to
  // surfaces files mode refuses has to be reported, command by command.
  it('reports skill commands that files mode refuses (negative control)', async () => {
    const synthetic = [
      'Attach it: `orbitmap orbit list`.',
      '```',
      'orbitmap doc-import <title> --file <f.md> --type guide --scope workspace',
      'orbitmap doc-share <slug> web-app',
      'orbitmap doc-visibility <slug> web-app',
      'orbitmap intent orbit IN-x <uuid>',
      '```',
    ].join('\n');

    const report = await probe(extractSkillCommands(synthetic), sandbox, docFile);
    const refused = report.refused.map((f) => f.command).sort();

    expect(refused).toEqual(
      ['doc-import --scope', 'doc-share', 'doc-visibility', 'intent orbit', 'orbit list'].sort(),
    );
    // …and a command nobody wrote a probe for is flagged, not skipped.
    const unknown = await probe(extractSkillCommands('`orbitmap teleport IN-x --now`'), sandbox, docFile);
    expect(unknown.unprobed).toContain('command `teleport`');
  }, 60_000);
});
