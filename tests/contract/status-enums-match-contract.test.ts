/**
 * Client-side status enums must accept every status the contract shows.
 *
 * The CLI pre-validates --status flags against hardcoded lists and refuses the
 * request locally with a 422-style error before the server ever sees it. When
 * such a list falls behind the contract, the CLI blocks a transition the server
 * supports (as when intents gained `in_review` in contract 10.5.0).
 *
 * Guard: walk every golden fixture, collect each entity `status` value, and
 * assert the matching client enum contains it. Fixture status values are
 * server-produced truth; a value missing from a client enum is client drift.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import { VALID_INTENT_STATUSES } from '../../src/commands/intent.js';
import { VALID_LIFECYCLE_STATUSES } from '../../src/commands/mission.js';
import { VALID_ORBIT_STATUSES } from '../../src/commands/orbit.js';
import { VALID_STATUSES } from '../../src/commands/status.js';
import { FIXTURES_DIR } from './fixtures.js';

type Kind = 'task' | 'intent' | 'mission' | 'orbit';

/** Client enums per entity kind. Mission's list holds transition TARGETS only,
 * so the initial `new` (never a settable target) is allowed alongside it. */
const ENUMS: Record<Kind, readonly string[]> = {
  task: VALID_STATUSES,
  intent: VALID_INTENT_STATUSES,
  mission: [...VALID_LIFECYCLE_STATUSES, 'new'],
  orbit: VALID_ORBIT_STATUSES,
};

/** Which entity kind a fixture file's top-level `data` describes, by filename.
 * Kinds with a different validation mechanism (issues use a transition map;
 * ideas/documents have no client-side status enum) are deliberately absent. */
const kindForFile = (file: string): Kind | null => {
  if (/^tasks?-/.test(file)) return 'task';
  if (/^intents?-/.test(file)) return 'intent';
  if (/^missions?-/.test(file)) return 'mission';
  if (/^orbits?-/.test(file)) return 'orbit';
  return null;
};

/** A nested block inside a fixture can belong to a different kind than the
 * file (e.g. orbit-items.json embeds tasks under `.tasks`). */
const kindForPath = (path: string, fileKind: Kind): Kind => {
  if (/\.tasks?\./.test(path) || /\.task\b/.test(path)) return 'task';
  if (/\.intents?\./.test(path)) return 'intent';
  if (/\.missions?\./.test(path)) return 'mission';
  if (/\.orbits?\./.test(path) || /\.orbit\b/.test(path)) return 'orbit';
  return fileKind;
};

/** Collect every entity status value with its path. `filters`/`meta` blocks
 * echo request parameters (including comma-joined lists), not entity state. */
const collectStatuses = (node: unknown, path: string, out: Array<[string, string]>): void => {
  if (Array.isArray(node)) {
    node.forEach((v, i) => collectStatuses(v, `${path}.${i}`, out));
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'filters' || key === 'meta' || key === 'instructions') continue;
    if (key === 'status' && typeof value === 'string') out.push([`${path}.status`, value]);
    collectStatuses(value, `${path}.${key}`, out);
  }
};

describe('client status enums accept every contract-fixture status', () => {
  const fixtureFiles = readdirSync(FIXTURES_DIR).filter((f) => f.endsWith('.json'));

  it('finds fixtures to check (sanity)', () => {
    expect(fixtureFiles.some((f) => kindForFile(f) !== null)).toBe(true);
  });

  for (const file of fixtureFiles) {
    const fileKind = kindForFile(file);
    if (!fileKind) continue;

    it(`${file}: every status is client-acceptable`, () => {
      const fixture = JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as unknown;
      const found: Array<[string, string]> = [];
      collectStatuses(fixture, '', found);

      for (const [path, status] of found) {
        const kind = kindForPath(path, fileKind);
        expect(
          ENUMS[kind],
          `${file} ${path}: server-produced status "${status}" is not in the client ${kind} enum — client validation would refuse a request the server supports`,
        ).toContain(status);
      }
    });
  }
});
