/**
 * Docs rot silently, so the README and the user guide are pinned to the source where that is
 * cheap: every `orbitmap db|team <sub>` they show is a registered command, and every
 * Postgres-related error code they name exists in `src/`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf-8');

const docs = [read('README.md'), read('docs/user-guide.md')];
const index = read('src/index.ts');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}
const allSource = sourceFiles(join(root, 'src')).map((file) => readFileSync(file, 'utf-8')).join('\n');

/** The `.command('<name>' …` calls registered on the Commander object whose variable is `group`. */
function subcommandsOf(group: 'db' | 'team'): string[] {
  const pattern = new RegExp(`^${group}\\s*\\n?\\s*\\.command\\('([a-z-]+)`, 'gm');
  return [...index.matchAll(pattern)].map((match) => match[1]!);
}

describe('docs agree with the source', () => {
  it('every `orbitmap db|team <sub>` in the README and the user guide is registered', () => {
    for (const group of ['db', 'team'] as const) {
      const registered = subcommandsOf(group);
      const used = new Set<string>();
      for (const text of docs) {
        for (const match of text.matchAll(new RegExp(`orbitmap ${group} ([a-z-]+)`, 'g'))) used.add(match[1]!);
      }
      expect(used.size).toBeGreaterThan(0);
      for (const sub of used) expect(registered, `orbitmap ${group} ${sub}`).toContain(sub);
    }
  });

  it('every error code the docs name exists in the source', () => {
    const pattern =
      /\b((?:POSTGRES|DATABASE|INVALID_DATABASE|INIT_REFUSED|REASSIGN|TASK_NOT|UNSUPPORTED|NOT_SUPPORTED)[A-Z_]*|LOCK_TIMEOUT|LAST_AREA_DETACH|VERSION_CONFLICT)\b/g;
    const codes = new Set(docs.flatMap((text) => [...text.matchAll(pattern)].map((m) => m[1]!)));
    expect(codes.size).toBeGreaterThan(8);
    for (const code of codes) expect(allSource, code).toContain(code);
  });
});
