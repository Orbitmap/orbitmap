/**
 * Machine-local CLI bookkeeping in `~/.orbitmap/state.json` (or the relocated OrbitMap home,
 * see src/paths.ts): when the update check last ran, which once-a-day notices were printed,
 * when the agent hooks last fired. None of it is domain data and none of it is a secret —
 * losing the file only means a notice may repeat.
 *
 * Reads are lenient (`{}` on any problem) because a broken state file must never break a
 * command. Writes are read-merge-write through `writeJsonAtomic`, so concurrent CLI processes
 * never observe a half-written file; the last writer of the same key wins, which is fine for
 * timestamps.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { writeJsonAtomic } from './config.js';
import { resolveOrbitMapHome, resolveReadPath, resolveWritePath } from './paths.js';
import type { Caller } from './version.js';

export const STATE_FILENAME = 'state.json';

export interface CliState {
  /** Last npm registry lookup: ISO time and the `latest` version it returned. */
  update_check?: { checked_at: string; latest: string };
  /** Notice key → `YYYY-MM-DD` it was last printed (once-per-day gates). */
  notified?: Record<string, string>;
  /** ISO time `emit-instructions` last relayed an Instructions block, per agent. */
  hook_heartbeat?: { claude?: string; codex?: string };
  /** Set by `intent update --status` when its output carried an Instructions block. */
  last_intent_update?: { at: string; caller: Caller };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Absolute path state is read from (relocated home first, legacy `~/.orbitmap` fallback). */
export function stateReadPath(): string {
  return resolveReadPath(resolveOrbitMapHome(), STATE_FILENAME);
}

/** Absolute path state is written to — always the current OrbitMap home. */
export function stateWritePath(): string {
  return resolveWritePath(resolveOrbitMapHome(), STATE_FILENAME);
}

function readRawState(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(stateReadPath(), 'utf-8')) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The current state, or `{}` when the file is missing, unreadable or not a JSON object. */
export function readState(): CliState {
  return readRawState() as CliState;
}

/**
 * Merge `patch` into the stored state and write it atomically; returns the merged state.
 *
 * Merge rule: one level deep. A top-level key whose old and new values are both objects
 * merges key by key (so setting `notified['setup:codex']` keeps `notified['update']`, and
 * `hook_heartbeat.codex` keeps `hook_heartbeat.claude`); any other value replaces. Keys the
 * patch leaves `undefined` are untouched, and keys this version does not know survive.
 */
export async function patchState(patch: CliState): Promise<CliState> {
  const merged = mergeIntoState(patch);
  await writeJsonAtomic(stateWritePath(), merged);
  return merged as CliState;
}

/**
 * Synchronous {@link patchState}, for the one caller that cannot await: a
 * `process.on('exit')` handler (the once-a-day update notice in src/update-check.ts), where
 * the event loop is already gone. Same merge rule, same temp-file-plus-rename atomicity as
 * `writeJsonAtomic`, done with the sync fs calls. Never throws — a state write that fails
 * only means a notice may repeat.
 */
export function patchStateSync(patch: CliState): CliState {
  const merged = mergeIntoState(patch);
  try {
    const file = stateWritePath();
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
    renameSync(temp, file);
  } catch {
    // Best effort: see the doc comment.
  }
  return merged as CliState;
}

/** The stored state with `patch` merged in (rule documented on {@link patchState}). */
function mergeIntoState(patch: CliState): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...readRawState() };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const current = merged[key];
    merged[key] =
      isPlainObject(current) && isPlainObject(value) ? { ...current, ...value } : value;
  }
  return merged;
}
