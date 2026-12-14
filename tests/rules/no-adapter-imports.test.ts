import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Boundary guard: the rules layer is storage-neutral, so it must never import from
// `src/adapters/` (local or cloud) — otherwise it stops being reusable by any adapter.
describe('rules layer boundary', () => {
  it('has no imports from src/adapters', () => {
    const dir = join(__dirname, '..', '..', 'src', 'rules');
    const offenders = readdirSync(dir)
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /from\s+['"][^'"]*adapters\//.test(readFileSync(join(dir, file), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
