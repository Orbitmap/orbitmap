/**
 * `src/version.ts` — version ordering, caller detection, install-shape detection and the
 * update command per install kind. Pure functions; every environment,
 * path and realpath is injected, so nothing here reads the real machine.
 */
import { describe, it, expect } from 'vitest';

import {
  CODEX_CALLER_ENV,
  compareVersions,
  defaultGlobalNodeModules,
  detectCaller,
  installKind,
  shouldSkipNetworkChecks,
  updateCommand,
} from '../src/version.js';

const sign = (n: number): number => Math.sign(n);

describe('compareVersions', () => {
  it('orders plain versions numerically per segment', () => {
    expect(sign(compareVersions('0.17.0', '0.18.0'))).toBe(-1);
    expect(sign(compareVersions('0.18.0', '0.17.0'))).toBe(1);
    expect(sign(compareVersions('0.9.0', '0.10.0'))).toBe(-1);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
  });

  it('treats missing segments as 0', () => {
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
    expect(sign(compareVersions('1.2', '1.2.1'))).toBe(-1);
  });

  it('sorts a prerelease before its release', () => {
    expect(sign(compareVersions('1.2.3-rc.1', '1.2.3'))).toBe(-1);
    expect(sign(compareVersions('1.2.3', '1.2.3-rc.1'))).toBe(1);
    expect(sign(compareVersions('1.2.3-rc.1', '1.2.2'))).toBe(1);
  });

  it('orders prereleases per semver', () => {
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ];
    for (let i = 0; i < ordered.length - 1; i += 1) {
      expect(sign(compareVersions(ordered[i]!, ordered[i + 1]!))).toBe(-1);
      expect(sign(compareVersions(ordered[i + 1]!, ordered[i]!))).toBe(1);
    }
    expect(compareVersions('1.0.0-rc.1', '1.0.0-rc.1')).toBe(0);
  });

  it('ignores build metadata', () => {
    expect(compareVersions('1.2.3+build.5', '1.2.3')).toBe(0);
    expect(sign(compareVersions('1.2.3-rc.1+b', '1.2.3'))).toBe(-1);
  });
});

describe('detectCaller', () => {
  it('returns claude when CLAUDECODE is 1', () => {
    expect(detectCaller({ CLAUDECODE: '1' })).toBe('claude');
  });

  it('returns codex when the Codex marker is set', () => {
    expect(detectCaller({ [CODEX_CALLER_ENV]: '1' })).toBe('codex');
  });

  it('prefers claude when both markers are present', () => {
    expect(detectCaller({ CLAUDECODE: '1', [CODEX_CALLER_ENV]: '1' })).toBe('claude');
  });

  it('returns unknown otherwise', () => {
    expect(detectCaller({})).toBe('unknown');
    expect(detectCaller({ CLAUDECODE: '0' })).toBe('unknown');
    expect(detectCaller({ [CODEX_CALLER_ENV]: '' })).toBe('unknown');
  });
});

describe('defaultGlobalNodeModules', () => {
  it('derives <prefix>/lib/node_modules from <prefix>/bin/node on POSIX', () => {
    expect(defaultGlobalNodeModules('/usr/local/bin/node', 'darwin')).toBe(
      '/usr/local/lib/node_modules',
    );
    expect(
      defaultGlobalNodeModules('/home/u/.nvm/versions/node/v24.1.0/bin/node', 'linux'),
    ).toBe('/home/u/.nvm/versions/node/v24.1.0/lib/node_modules');
  });

  it('derives <prefix>\\node_modules from <prefix>\\node.exe on win32', () => {
    expect(defaultGlobalNodeModules('C:\\Program Files\\nodejs\\node.exe', 'win32')).toBe(
      'C:\\Program Files\\nodejs\\node_modules',
    );
  });
});

describe('installKind', () => {
  const identity = (p: string): string => p;
  const posix = {
    globalNodeModules: '/home/u/.nvm/versions/node/v24.1.0/lib/node_modules',
    platform: 'linux' as const,
    realpath: identity,
  };

  it('detects npx from the _npx cache', () => {
    expect(
      installKind('/home/u/.npm/_npx/abc123/node_modules/orbitmap/dist/index.js', posix),
    ).toBe('npx');
  });

  it('detects npx on win32 with backslashes', () => {
    expect(
      installKind(
        'C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\orbitmap\\dist\\index.js',
        { globalNodeModules: 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules', platform: 'win32', realpath: identity },
      ),
    ).toBe('npx');
  });

  it('detects a global install under the global node_modules', () => {
    expect(
      installKind(
        '/home/u/.nvm/versions/node/v24.1.0/lib/node_modules/orbitmap/dist/index.js',
        posix,
      ),
    ).toBe('global');
  });

  it('detects a global install on win32, case-insensitively', () => {
    expect(
      installKind('c:\\users\\u\\appdata\\roaming\\npm\\node_modules\\orbitmap\\dist\\index.js', {
        globalNodeModules: 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules',
        platform: 'win32',
        realpath: identity,
      }),
    ).toBe('global');
  });

  it('treats npm\'s POSIX global layout as global even when the derived prefix differs', () => {
    // Homebrew: process.execPath is the Cellar realpath, npm's prefix is /opt/homebrew.
    expect(
      installKind('/opt/homebrew/lib/node_modules/orbitmap/dist/index.js', {
        globalNodeModules: '/opt/homebrew/Cellar/node/24.1.0/lib/node_modules',
        platform: 'darwin',
        realpath: identity,
      }),
    ).toBe('global');
  });

  it('detects a local install in a project node_modules', () => {
    expect(installKind('/home/u/proj/node_modules/orbitmap/dist/index.js', posix)).toBe('local');
    expect(
      installKind('/home/u/proj/node_modules/.bin/orbitmap', {
        ...posix,
        realpath: () => '/home/u/proj/node_modules/orbitmap/dist/index.js',
      }),
    ).toBe('local');
  });

  it('realpaths first: a global symlink to a source checkout is dev', () => {
    expect(
      installKind('/home/u/.nvm/versions/node/v24.1.0/bin/orbitmap', {
        ...posix,
        realpath: () => '/home/u/src/orbitmap-cli/dist/index.js',
      }),
    ).toBe('dev');
  });

  it('is dev for a checkout or no path', () => {
    expect(installKind('/home/u/src/orbitmap-cli/dist/index.js', posix)).toBe('dev');
    expect(installKind('', posix)).toBe('dev');
  });

  it('classifies the raw path when realpath throws', () => {
    expect(
      installKind('/gone/node_modules/orbitmap/dist/index.js', {
        ...posix,
        realpath: () => {
          throw new Error('ENOENT');
        },
      }),
    ).toBe('local');
  });
});

describe('updateCommand', () => {
  it('re-runs the command through npx@latest', () => {
    expect(updateCommand('npx', 'setup-agent --agent claude')).toBe(
      'npx orbitmap@latest setup-agent --agent claude',
    );
    expect(updateCommand('npx')).toBe('npx orbitmap@latest');
  });

  it('installs globally / locally per kind, and nothing for dev', () => {
    expect(updateCommand('global')).toBe('npm i -g orbitmap@latest');
    expect(updateCommand('local')).toBe('npm i orbitmap@latest');
    expect(updateCommand('dev')).toBeNull();
  });
});

describe('shouldSkipNetworkChecks', () => {
  it('skips in CI for any non-empty value', () => {
    expect(shouldSkipNetworkChecks({ CI: 'true' })).toBe(true);
    expect(shouldSkipNetworkChecks({ CI: '1' })).toBe(true);
    expect(shouldSkipNetworkChecks({ CI: 'woodpecker' })).toBe(true);
  });

  it('skips when ORBITMAP_NO_UPDATE_NOTIFIER is an affirmative flag', () => {
    expect(shouldSkipNetworkChecks({ ORBITMAP_NO_UPDATE_NOTIFIER: '1' })).toBe(true);
    expect(shouldSkipNetworkChecks({ ORBITMAP_NO_UPDATE_NOTIFIER: 'TRUE' })).toBe(true);
    expect(shouldSkipNetworkChecks({ ORBITMAP_NO_UPDATE_NOTIFIER: 'yes' })).toBe(true);
  });

  it('does not skip otherwise', () => {
    expect(shouldSkipNetworkChecks({})).toBe(false);
    expect(shouldSkipNetworkChecks({ CI: '' })).toBe(false);
    expect(shouldSkipNetworkChecks({ ORBITMAP_NO_UPDATE_NOTIFIER: '0' })).toBe(false);
  });
});
