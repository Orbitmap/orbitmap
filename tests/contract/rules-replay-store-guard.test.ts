/**
 * Guard: the generic replay driver stays store-agnostic, so a Postgres target can replay the
 * same cases by supplying only a `ReplayTarget`. It is an ALLOWLIST: value imports only from
 * the storage-neutral modules below; the files-store internals (`adapters/local/*`) are
 * reachable as types only; no builtin module, no dynamic `import(` / `require(`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/** Value imports the driver may use, each storage-neutral. */
const ALLOWED_VALUE = new Set([
  '../../src/adapters/types.js', // the WorkspaceAdapter interface (every target implements it)
  '../../src/errors.js', // OrbitMapAPIError: how the driver recognises a gate refusal
  './rules-cases.js', // the golden cases and their vocabulary
]);

/** Modules of the files store: only their TYPES (identity, store interface) may be named. */
const TYPE_ONLY = /(^|\/)adapters\/local\//;

/** Return every violation found in `source`; empty means the source is store-agnostic. */
export function violations(source: string): string[] {
  const found: string[] = [];
  // Static imports/exports, with an optional `type` modifier; `import './x'` side-effect form too.
  const staticRe = /\b(import|export)\s+(type\s+)?(?:[^'";]*?\bfrom\s*)?['"]([^'"]+)['"]/g;
  for (const m of source.matchAll(staticRe)) {
    const [, , typeOnly, spec] = m;
    if (typeOnly) {
      if (/^(node:)/.test(spec!) || isBuiltin(spec!)) found.push(`builtin type import ${spec}`);
      continue;
    }
    if (ALLOWED_VALUE.has(spec!)) continue;
    if (TYPE_ONLY.test(spec!)) found.push(`value import from files store: ${spec}`);
    else found.push(`value import not on the allowlist: ${spec}`);
  }
  if (/\bimport\s*\(/.test(source)) found.push('dynamic import(');
  if (/\brequire\s*\(/.test(source)) found.push('require(');
  return found;
}

const BUILTINS = new Set(['fs', 'fs/promises', 'path', 'os', 'child_process', 'url', 'crypto', 'util', 'stream', 'events']);
const isBuiltin = (spec: string): boolean => BUILTINS.has(spec);

describe('rules replay driver is store-agnostic', () => {
  const source = readFileSync(fileURLToPath(new URL('./rules-replay-store.ts', import.meta.url)), 'utf8');

  it('the driver has no violations', () => {
    expect(violations(source)).toEqual([]);
  });

  describe('negative controls (the checker itself)', () => {
    const rejected: Record<string, string> = {
      'bare fs/promises': `import { readFile } from 'fs/promises';`,
      'node: builtin': `import { join } from 'node:path';`,
      'value import of identity': `import { filesIdentity } from '../../src/adapters/local/identity.js';`,
      'value import of context': `import { x } from '../../src/adapters/local/context.js';`,
      'value import of adapter': `import { LocalAdapter } from '../../src/adapters/local/adapter.js';`,
      'value import of store': `import { LocalStore } from '../../src/adapters/local/store.js';`,
      'entity module': `import { t } from '../../src/adapters/local/entities/task.js';`,
      'local-harness': `import { createLocalWorkspace } from './local-harness.js';`,
      'side-effect import': `import 'node:fs';`,
      'multi-line value import': `import {\n  a,\n  b,\n} from '../../src/adapters/local/store.js';`,
      'dynamic import with space': `const m = await import ('node:fs');`,
      'dynamic import without space': `const m = await import('node:fs');`,
      'require': `const fs = require('node:fs');`,
      're-export from the store': `export { LocalStore } from '../../src/adapters/local/store.js';`,
    };
    it('rejects every form that reaches a store or a builtin', () => {
      for (const [name, src] of Object.entries(rejected)) {
        expect(violations(src), name).not.toEqual([]);
      }
    });

    const accepted: Record<string, string> = {
      'adapter interface': `import type { WorkspaceAdapter } from '../../src/adapters/types.js';`,
      'errors value import': `import { OrbitMapAPIError } from '../../src/errors.js';`,
      'cases value import': `import {\n  CASE_ACTOR,\n  type Observed,\n} from './rules-cases.js';`,
      'identity as type': `import type { WorkspaceIdentity } from '../../src/adapters/local/identity.js';`,
      'store interface as type': `import type { WorkspaceStore } from '../../src/adapters/local/workspace-store.js';`,
      'entity types as type': `import type { EntityKind } from '../../src/adapters/local/types.js';`,
    };
    it('accepts the storage-neutral imports and type-only store imports', () => {
      for (const [name, src] of Object.entries(accepted)) {
        expect(violations(src), name).toEqual([]);
      }
    });
  });
});
