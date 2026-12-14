/**
 * `printError` for the server's 426 `CLI_UPGRADE_REQUIRED`:
 * text mode prints the error line plus ONE `Update:` line (the command for how this copy
 * was installed, the server's `update_command` as the fallback) and skips the generic
 * details dump; `--json` is the plain envelope, unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { installKindMock } = vi.hoisted(() => ({ installKindMock: vi.fn() }));

vi.mock('../src/version.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/version.js')>()),
  installKind: installKindMock,
}));

import { OrbitMapAPIError } from '../src/errors.js';
import { printError } from '../src/output.js';

const MESSAGE =
  'This OrbitMap CLI (0.18.0) is too old for this server; version 0.19.0 or newer is required.';
const DETAILS = {
  minimum_version: '0.19.0',
  current_version: '0.18.0',
  update_command: 'npx orbitmap@latest',
};

function upgradeError(details: Record<string, unknown> | undefined = DETAILS): OrbitMapAPIError {
  return OrbitMapAPIError.fromResponse({
    error: { code: 'CLI_UPGRADE_REQUIRED', message: MESSAGE, status: 426, details },
  });
}

describe('printError — CLI_UPGRADE_REQUIRED', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  const lines = () => errSpy.mock.calls.map((c) => String(c[0]));

  beforeEach(() => {
    installKindMock.mockReset();
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('text mode: exactly two lines, with the update command for this install kind', () => {
    installKindMock.mockReturnValue('global');
    printError(upgradeError(), false);

    expect(lines()).toEqual([
      `Error [CLI_UPGRADE_REQUIRED] (426): ${MESSAGE}`,
      'Update: npm i -g orbitmap@latest',
    ]);
  });

  it('text mode: an npx install gets the npx command', () => {
    installKindMock.mockReturnValue('npx');
    printError(upgradeError(), false);
    expect(lines()[1]).toBe('Update: npx orbitmap@latest');
  });

  it('text mode: a dev checkout falls back to the server-sent update_command', () => {
    installKindMock.mockReturnValue('dev');
    printError(upgradeError(), false);

    expect(lines()).toEqual([
      `Error [CLI_UPGRADE_REQUIRED] (426): ${MESSAGE}`,
      'Update: npx orbitmap@latest',
    ]);
  });

  it('text mode: a dev checkout with no server command prints no Update line, no details dump', () => {
    installKindMock.mockReturnValue('dev');
    printError(upgradeError({ minimum_version: '0.19.0' }), false);

    expect(lines()).toEqual([`Error [CLI_UPGRADE_REQUIRED] (426): ${MESSAGE}`]);
  });

  it('--json: the plain error envelope, no Update line, details untouched', () => {
    installKindMock.mockReturnValue('global');
    printError(upgradeError(), true);

    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(lines()[0]!)).toEqual({
      error: { code: 'CLI_UPGRADE_REQUIRED', message: MESSAGE, status: 426, details: DETAILS },
    });
    expect(lines()[0]).not.toContain('Update:');
  });

  it('other errors still get the generic details dump (branch is code-specific)', () => {
    installKindMock.mockReturnValue('global');
    printError(new OrbitMapAPIError('Nope.', 'SOME_ERROR', 400, { field: ['bad'] }), false);
    expect(lines()).toEqual(['Error [SOME_ERROR] (400): Nope.', '  field: bad']);
  });
});
