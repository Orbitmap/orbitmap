/** scripts/check-dco.sh on a real git history: which commits need a sign-off, and whose. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-dco.sh');

// A bash script: CI runs it on Linux; Windows has no bash to run it with.
describe.skipIf(process.platform === 'win32')('check-dco.sh', () => {
  let repo: string;
  let base: string;
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=Ada@example.test', ...args], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
  const commit = (message: string, ...args: string[]): string => git('commit', '-q', '--allow-empty', '-m', message, ...args);
  const check = () => spawnSync('bash', [script, base, 'HEAD'], { cwd: repo, encoding: 'utf8' });

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'orbitmap-dco-'));
    git('init', '-q');
    commit('root, before the branch');
    base = git('rev-parse', 'HEAD');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('passes when every commit is signed off, and ignores merge commits', () => {
    commit('signed', '-s');
    git('checkout', '-q', '-b', 'side', base);
    commit('signed on the side', '-s');
    git('checkout', '-q', '-');
    git('merge', '-q', '--no-ff', '-m', 'a merge without sign-off', 'side');
    expect(check()).toMatchObject({ status: 0 });
  });

  it('names the unsigned commit and says how to fix it', () => {
    commit('signed', '-s');
    commit('forgot it');
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`${git('rev-parse', '--short', 'HEAD')} forgot it`);
    expect(result.stdout).toContain('git rebase --signoff');
  });

  it("does not accept somebody else's sign-off", () => {
    commit('borrowed\n\nSigned-off-by: Bob <bob@example.test>');
    expect(check().status).toBe(1);
  });
});
