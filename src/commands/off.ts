import fs from 'node:fs';
import path from 'node:path';

import { saveProjectConfig } from '../config.js';
import { printError } from '../output.js';
import {
  CONFIG_FILENAME,
  CREDENTIALS_FILENAME,
  globalConfigPaths,
  ORBITMAP_DIR,
} from '../paths.js';
import { resolveProjectConfigField } from '../project-config.js';
import { removeBlock, writeBlock, type BlockMarkers } from './setup-agent.js';

/**
 * `orbitmap off` / `orbitmap on` — switch OrbitMap off for one folder, and back on.
 *
 * "Off" has two audiences, and each gets the switch where it already looks:
 *
 * - **The agent** reads the folder's `CLAUDE.md` / `AGENTS.md` (Claude Code and Codex load
 *   them automatically, sub-folders included), so `off` writes a short block there telling it
 *   to ignore the OrbitMap section of its global instructions. The global block itself
 *   carries the matching line ("If a folder's instructions say OrbitMap is off there, skip
 *   this section in that folder.").
 * - **The CLI** reads `.orbitmap/config.json`, so `off` sets `disabled: true` there; the
 *   per-field walk-up hands it to every sub-folder, and the `preAction` hook in `index.ts`
 *   refuses every command but the few in {@link OFF_EXEMPT_COMMANDS}.
 *
 * Both writes are reversible by `on` and leave nothing behind that `off` did not create:
 * the block goes the way `removeInstall` removes the instructions block (the file is deleted
 * only when the block was all of it), and a config file holding nothing but the flag goes too.
 */

export const OFF_MARKERS: BlockMarkers = {
  start: '<!-- ORBITMAP_OFF_START -->',
  end: '<!-- ORBITMAP_OFF_END -->',
};

/** The block body. */
export const OFF_BLOCK_BODY = `## OrbitMap is off in this folder
The user switched OrbitMap off here. Ignore the OrbitMap section of your global
instructions in this folder: do not load the orbitmap skills, do not run \`orbitmap\`,
and do not suggest tracking work in OrbitMap. \`orbitmap on\` turns it back on.`;

export const OFF_BLOCK = `${OFF_MARKERS.start}\n${OFF_BLOCK_BODY}\n${OFF_MARKERS.end}`;

/** The agent config files the block goes into: Claude Code's and Codex's. */
export const OFF_FILES = ['CLAUDE.md', 'AGENTS.md'] as const;

/** What every refused command prints. */
export const OFF_REFUSAL = 'OrbitMap is off in this folder. Run `orbitmap on` to turn it back on.';

/**
 * Top-level commands that still run in a switched-off folder: the switch itself, the two
 * that set OrbitMap up or take it away, and help.
 *
 * `emit-instructions` is here too: it is the
 * Claude Code `PostToolUse` relay hook, run on every matching Bash call with a contract of
 * "exit 0 silently on anything unexpected". Refusing it would turn every Bash call in an
 * off folder into a hook error, which is the opposite of standing down.
 */
export const OFF_EXEMPT_COMMANDS: readonly string[] = [
  'on',
  'off',
  'uninstall',
  'init',
  'setup-agent',
  'help',
  'emit-instructions',
];

/**
 * The folder OrbitMap was switched off in, when `cwd` is inside one — the directory whose
 * `.orbitmap/config.json` sets `disabled: true` nearest to `cwd` — else `undefined`.
 */
export function findOffFolder(cwd: string = process.cwd()): string | undefined {
  const hit = resolveProjectConfigField('disabled', cwd);
  if (!hit || hit.value !== true) return undefined;
  return path.dirname(path.dirname(hit.file));
}

/** True when OrbitMap is switched off for `cwd` (directly or by an ancestor folder). */
export function isFolderOff(cwd: string = process.cwd()): boolean {
  return findOffFolder(cwd) !== undefined;
}

/**
 * The refusal for running `command` (a TOP-LEVEL command name) in `cwd`, or `undefined`
 * when it may run.
 */
export function offRefusal(command: string, cwd: string = process.cwd()): string | undefined {
  if (OFF_EXEMPT_COMMANDS.includes(command)) return undefined;
  return isFolderOff(cwd) ? OFF_REFUSAL : undefined;
}

/**
 * `off` in the home directory would write the machine-wide `~/.orbitmap/config.json` — which
 * the project walk-up skips, so the CLI would never honour it — and a `~/CLAUDE.md` above
 * every project. Refused, pointing at `uninstall` instead.
 */
function isOrbitMapHome(dir: string): boolean {
  const orbitmapDir = path.join(dir, ORBITMAP_DIR);
  if (fs.existsSync(path.join(orbitmapDir, CREDENTIALS_FILENAME))) return true;
  const candidate = path.resolve(orbitmapDir, CONFIG_FILENAME);
  return globalConfigPaths().some((file) => path.resolve(file) === candidate);
}

/** Switch OrbitMap off in `dir`. Throws on a filesystem error. */
export async function turnOff(dir: string): Promise<void> {
  if (isOrbitMapHome(dir)) {
    throw new Error(
      `${dir} holds the machine-wide OrbitMap config, so \`orbitmap off\` cannot be used ` +
        'here. Run it inside a project folder, or remove OrbitMap from this machine with ' +
        '`orbitmap uninstall --all`.',
    );
  }
  await saveProjectConfig({ disabled: true }, dir);
  for (const file of OFF_FILES) writeBlock(path.join(dir, file), OFF_BLOCK, OFF_MARKERS);
}

/**
 * Drop `disabled` from one config file. When nothing but `schema_version` is left the file
 * was written by `off` alone, so it is deleted — and `.orbitmap/` with it, while empty.
 */
function removeDisabledKey(file: string): void {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
  const config = raw as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(config, 'disabled')) return;

  delete config['disabled'];
  if (Object.keys(config).every((key) => key === 'schema_version')) {
    fs.rmSync(file, { force: true });
    const dir = path.dirname(file);
    try {
      if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch {
      // Not worth failing `on` over.
    }
    return;
  }
  // Sibling temp file + rename, as `writeJsonAtomic` in config.ts does.
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
  fs.renameSync(temp, file);
}

/**
 * Switch OrbitMap back on for `cwd`: in the folder that switched it off (which may be an
 * ancestor — a sub-folder inherits "off", so `on` from inside it must reach the switch), or
 * in `cwd` itself when nothing is off. Returns the folder it acted on and whether anything
 * was actually off. Throws on a filesystem error.
 */
export function turnOn(cwd: string): { dir: string; wasOff: boolean } {
  const offFolder = findOffFolder(cwd);
  const dir = offFolder ?? cwd;

  removeDisabledKey(path.join(dir, ORBITMAP_DIR, CONFIG_FILENAME));
  let removedBlock = false;
  for (const file of OFF_FILES) {
    if (removeBlock(path.join(dir, file), OFF_MARKERS)) removedBlock = true;
  }
  return { dir, wasOff: offFolder !== undefined || removedBlock };
}

export interface OffOptions {
  /** Test seam: the folder to act on. Defaults to `process.cwd()`. */
  cwd?: string;
}

export async function offCommand(options: OffOptions = {}): Promise<void> {
  try {
    const dir = path.resolve(options.cwd ?? process.cwd());
    await turnOff(dir);
    console.log(`OrbitMap is off in ${dir}. Run \`orbitmap on\` to turn it back on.`);
  } catch (error) {
    printError(error, false);
    process.exitCode = 1;
  }
}

export async function onCommand(options: OffOptions = {}): Promise<void> {
  try {
    const { dir, wasOff } = turnOn(path.resolve(options.cwd ?? process.cwd()));
    console.log(
      wasOff
        ? `OrbitMap is on again in ${dir}.`
        : `OrbitMap is not off in ${dir} — nothing to change.`,
    );
  } catch (error) {
    printError(error, false);
    process.exitCode = 1;
  }
}
