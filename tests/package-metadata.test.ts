/** What the published package says about its licence and its home. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string): string => readFileSync(join(root, file), 'utf8');
const pkg = JSON.parse(read('package.json'));

describe('package metadata', () => {
  it('is licensed under Apache-2.0 and ships the licence text and the notice', () => {
    expect(pkg.license).toBe('Apache-2.0');
    expect(pkg.files).toEqual(expect.arrayContaining(['LICENSE', 'NOTICE', 'TRADEMARKS.md']));
    expect(read('LICENSE').trimStart()).toMatch(/^Apache License\s+Version 2\.0, January 2004/);
    expect(read('NOTICE')).toContain('Copyright 2025-2026 Orbitmap Sp. z o.o.');
  });

  it('points at the public repository (npm provenance checks it against the publishing one)', () => {
    expect(pkg.repository.url).toBe('git+https://github.com/Orbitmap/orbitmap.git');
  });
});
