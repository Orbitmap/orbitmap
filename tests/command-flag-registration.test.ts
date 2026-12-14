/**
 * The field-edit flags are registered with Commander.
 *
 * The command functions are tested in process, but nothing in process parses argv
 * (`src/index.ts` calls `program.parse()` at import time), so a flag missing from the
 * registration would pass every other test. The skill probes in the files-mode suite cover
 * the flags the shipped skills tell an agent to use; these are the ones no skill names.
 *
 * Only the flag names are checked, never the help prose. Needs a build (`npm run build`, or
 * `npm run verify` which does both), like every suite that spawns `dist/index.js`.
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

function help(args: string[]): Promise<{ code: number; text: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ORBITMAP_')) delete env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args, '--help'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    let text = '';
    child.stdout.on('data', (chunk) => void (text += String(chunk)));
    child.stderr.on('data', (chunk) => void (text += String(chunk)));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 0, text }));
  });
}

const FLAGS: Array<[string[], string[]]> = [
  [['idea', 'update'], ['--title', '--content', '--priority']],
  [['intent', 'update'], ['--roadmap-priority']],
  [['doc-meta'], ['--title', '--type', '--context', '--base-version', '--changelog']],
  [['vibe', 'delete'], ['--yes']],
  [['doc-patch'], ['--context']],
];

describe('field-edit flags reach the command line', () => {
  it('every command registers its flags', async () => {
    const results = await Promise.all(FLAGS.map(([command]) => help(command)));

    FLAGS.forEach(([command, flags], index) => {
      const { code, text } = results[index]!;
      expect(code, command.join(' ')).toBe(0);
      for (const flag of flags) {
        expect(text, `${command.join(' ')} ${flag}`).toContain(flag);
      }
    });
  });
});
