#!/usr/bin/env node
// Runs the README quickstart exactly as printed, in the current directory, so it cannot rot:
//
//   node scripts/run-readme-quickstart.mjs --bin "<orbitmap command>" [--readme README.md]
//
// --bin replaces the leading `orbitmap` of each line and may hold arguments ("node dist/index.js").
// The `npm install -g orbitmap` line is skipped: the caller supplies the installed binary.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function argument(name) {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
}

function fail(message) {
  console.error(`quickstart: ${message}`);
  process.exit(1);
}

const bin = argument('--bin');
if (!bin) fail('usage: run-readme-quickstart.mjs --bin "<orbitmap command>" [--readme <file>]');
const readme = argument('--readme') ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'README.md');

const block = /<!-- quickstart:start -->\s*```bash\r?\n([\s\S]*?)```\s*<!-- quickstart:end -->/.exec(readFileSync(readme, 'utf8'));
if (!block) fail(`no quickstart block between the markers in ${readme}`);
const commands = block[1].split(/\r?\n/).filter((line) => line.trim() !== '' && line.trim() !== 'npm install -g orbitmap');
if (commands.length === 0) fail('the quickstart block holds no command to run');

const title = /orbitmap intent create "([^"]+)"/.exec(block[1])?.[1];
if (!title) fail('the quickstart creates no intent');

let output = '';
for (const command of commands) {
  if (!command.startsWith('orbitmap ')) fail(`not an orbitmap command: ${command}`);
  console.log(`$ ${command}`);
  // No terminal on stdin: a command that stopped to ask a question would hang a newcomer too.
  const run = spawnSync(bin + command.slice('orbitmap'.length), { shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  output = run.stdout;
  process.stdout.write(output);
  if (run.status !== 0) fail(`failed with exit code ${run.status}: ${command}`);
}
if (!output.includes(title)) fail(`the last command does not show the intent "${title}"`);
console.log('quickstart: ok');
