import { describe, expect, it } from 'vitest';

import {
  detectInstalledAgents,
  isPresent,
  printAgentPresenceNotice,
  printCodexMissingNotice,
  printNextSteps,
  resolveCodexHome,
  type AgentPresence,
  type SurfacePresence,
} from '../src/agent-presence.js';

const HOME = '/Users/x';
const NONE: SurfacePresence = { terminal: false, desktop: false, marker: false };

const detect = (present: string[], extra: Parameters<typeof detectInstalledAgents>[0] = {}): AgentPresence => {
  const set = new Set(present);
  return detectInstalledAgents({
    env: { PATH: '/usr/bin:/opt/bin' },
    homeDir: HOME,
    platform: 'darwin',
    exists: (p) => set.has(p),
    ...extra,
  });
};

const presence = (
  claude: Partial<SurfacePresence> = {},
  codex: Partial<SurfacePresence> = {},
  cursor: Partial<SurfacePresence> = {},
): AgentPresence => ({
  claude: { ...NONE, ...claude },
  codex: { ...NONE, ...codex },
  cursor: { ...NONE, ...cursor },
});

const capture = (fn: (log: (line: string) => void) => void): string[] => {
  const lines: string[] = [];
  fn((line) => lines.push(line));
  return lines;
};

describe('isPresent', () => {
  it('is true when any single surface is set', () => {
    expect(isPresent(NONE)).toBe(false);
    expect(isPresent({ ...NONE, terminal: true })).toBe(true);
    expect(isPresent({ ...NONE, desktop: true })).toBe(true);
    expect(isPresent({ ...NONE, marker: true })).toBe(true);
  });
});

describe('resolveCodexHome', () => {
  it('uses CODEX_HOME when it is set and absolute', () => {
    expect(resolveCodexHome({ CODEX_HOME: '/data/codex' }, HOME)).toBe('/data/codex');
  });

  it.each([
    ['unset', {}],
    ['empty', { CODEX_HOME: '' }],
    ['relative', { CODEX_HOME: 'codex-home' }],
  ])('falls back to ~/.codex when CODEX_HOME is %s', (_label, env) => {
    expect(resolveCodexHome(env, HOME)).toBe('/Users/x/.codex');
  });
});

describe('detectInstalledAgents signals', () => {
  // Each signal must flip exactly one agent on exactly one surface.
  const cases: Array<[string, string[], AgentPresence, Partial<Parameters<typeof detectInstalledAgents>[0]>?]> = [
    ['claude on PATH', ['/opt/bin/claude'], presence({ terminal: true })],
    ['codex on PATH', ['/usr/bin/codex'], presence({}, { terminal: true })],
    ['Claude.app in /Applications', ['/Applications/Claude.app'], presence({ desktop: true })],
    ['Claude.app in ~/Applications', ['/Users/x/Applications/Claude.app'], presence({ desktop: true })],
    ['ChatGPT.app in /Applications', ['/Applications/ChatGPT.app'], presence({}, { desktop: true })],
    ['Codex.app in ~/Applications', ['/Users/x/Applications/Codex.app'], presence({}, { desktop: true })],
    ['~/.claude.json', ['/Users/x/.claude.json'], presence({ marker: true })],
    ['~/.codex/auth.json', ['/Users/x/.codex/auth.json'], presence({}, { marker: true })],
    ['~/.codex/config.toml', ['/Users/x/.codex/config.toml'], presence({}, { marker: true })],
    ['cursor on PATH', ['/usr/bin/cursor'], presence({}, {}, { terminal: true })],
    ['cursor-agent on PATH', ['/opt/bin/cursor-agent'], presence({}, {}, { terminal: true })],
    ['Cursor.app in /Applications', ['/Applications/Cursor.app'], presence({}, {}, { desktop: true })],
    [
      'Cursor app-data dir',
      ['/Users/x/Library/Application Support/Cursor'],
      presence({}, {}, { marker: true }),
    ],
  ];

  it.each(cases)('%s', (_label, present, expected) => {
    expect(detect(present)).toEqual(expected);
  });

  it('finds nothing on an empty machine', () => {
    expect(detect([])).toEqual(presence());
  });

  it('does not count the skill directories OrbitMap creates itself', () => {
    const result = detect([
      '/Users/x/.claude',
      '/Users/x/.claude/skills',
      '/Users/x/.claude/skills/orbitmap',
      '/Users/x/.codex',
      '/Users/x/.codex/skills',
      '/Users/x/.codex/skills/orbitmap',
    ]);
    expect(result).toEqual(presence());
    expect(isPresent(result.claude) || isPresent(result.codex)).toBe(false);
  });

  it('does not count ~/.cursor, which a user-scope OrbitMap install creates', () => {
    const result = detect([
      '/Users/x/.cursor',
      '/Users/x/.cursor/skills',
      '/Users/x/.cursor/skills/orbitmap',
      '/Users/x/.cursor/rules/orbitmap.mdc',
    ]);
    expect(isPresent(result.cursor)).toBe(false);
  });

  it('reads the Cursor app-data marker from ~/.config/Cursor on linux', () => {
    expect(detect(['/Users/x/.config/Cursor'], { platform: 'linux' }).cursor.marker).toBe(true);
  });

  it('follows an absolute XDG_CONFIG_HOME for the Cursor marker on linux', () => {
    const env = { PATH: '/usr/bin', XDG_CONFIG_HOME: '/data/config' };
    expect(detect(['/data/config/Cursor'], { platform: 'linux', env }).cursor.marker).toBe(true);
  });

  it('does not count skill directories under a custom CODEX_HOME either', () => {
    const result = detect(['/data/codex/skills', '/data/codex/skills/orbitmap'], {
      env: { PATH: '/usr/bin', CODEX_HOME: '/data/codex' },
    });
    expect(result).toEqual(presence());
  });

  it('only looks for desktop apps on darwin', () => {
    const result = detect(['/Applications/Claude.app', '/Applications/ChatGPT.app'], { platform: 'linux' });
    expect(result).toEqual(presence());
  });

  it('ignores PATH entries that are empty and tolerates a missing PATH', () => {
    expect(detect([], { env: {} })).toEqual(presence());
    expect(detect(['/claude'], { env: { PATH: ':' } })).toEqual(presence());
  });
});

describe('CODEX_HOME for the codex marker', () => {
  const env = { PATH: '/usr/bin', CODEX_HOME: '/data/codex' };

  it('reads auth.json and config.toml from CODEX_HOME', () => {
    expect(detect(['/data/codex/auth.json'], { env }).codex.marker).toBe(true);
    expect(detect(['/data/codex/config.toml'], { env }).codex.marker).toBe(true);
  });

  it('does not look at ~/.codex once CODEX_HOME is set', () => {
    expect(detect(['/Users/x/.codex/auth.json'], { env }).codex.marker).toBe(false);
  });

  it('ignores a relative CODEX_HOME and uses ~/.codex', () => {
    const relative = { PATH: '/usr/bin', CODEX_HOME: 'codex' };
    expect(detect(['/Users/x/.codex/auth.json'], { env: relative }).codex.marker).toBe(true);
    expect(detect(['codex/auth.json'], { env: relative }).codex.marker).toBe(false);
  });
});

describe('Windows', () => {
  const win = (present: string[], env: NodeJS.ProcessEnv = {}) =>
    detect(present, {
      platform: 'win32',
      homeDir: 'C:\\Users\\x',
      env: { PATH: 'C:\\bin;C:\\tools', ...env },
    });

  it('tries the default PATHEXT extensions for the executable', () => {
    expect(win(['C:\\bin\\claude.EXE']).claude.terminal).toBe(true);
    expect(win(['C:\\tools\\codex.CMD']).codex.terminal).toBe(true);
    expect(win(['C:\\tools\\codex.BAT']).codex.terminal).toBe(true);
  });

  it('does not match a bare name without an extension', () => {
    expect(win(['C:\\bin\\claude']).claude.terminal).toBe(false);
  });

  it('honours a custom PATHEXT', () => {
    expect(win(['C:\\bin\\claude.PS1'], { PATHEXT: '.PS1' }).claude.terminal).toBe(true);
    expect(win(['C:\\bin\\claude.EXE'], { PATHEXT: '.PS1' }).claude.terminal).toBe(false);
  });

  it('reads PATH from the Path casing Windows shells use', () => {
    const result = detectInstalledAgents({
      env: { Path: 'C:\\bin' },
      homeDir: 'C:\\Users\\x',
      platform: 'win32',
      exists: (p) => p === 'C:\\bin\\claude.EXE',
    });
    expect(result.claude.terminal).toBe(true);
  });

  it('finds the Claude desktop app under LOCALAPPDATA or APPDATA', () => {
    expect(win(['C:\\L\\AnthropicClaude'], { LOCALAPPDATA: 'C:\\L' }).claude.desktop).toBe(true);
    expect(win(['C:\\R\\Claude'], { APPDATA: 'C:\\R' }).claude.desktop).toBe(true);
    expect(win(['C:\\L\\AnthropicClaude']).claude.desktop).toBe(false);
  });

  it('has no desktop probe for Codex and puts the markers under the home directory', () => {
    expect(win(['C:\\Users\\x\\.claude.json']).claude.marker).toBe(true);
    expect(win(['C:\\Users\\x\\.codex\\auth.json']).codex).toEqual({ ...NONE, marker: true });
  });

  it('finds Cursor under LOCALAPPDATA\\Programs (desktop) and APPDATA (marker)', () => {
    const env = { LOCALAPPDATA: 'C:\\L', APPDATA: 'C:\\R' };
    expect(win(['C:\\L\\Programs\\cursor'], env).cursor).toEqual({ ...NONE, desktop: true });
    expect(win(['C:\\R\\Cursor'], env).cursor).toEqual({ ...NONE, marker: true });
  });

  it('respects an absolute Windows CODEX_HOME', () => {
    const result = win(['D:\\codex\\config.toml'], { CODEX_HOME: 'D:\\codex' });
    expect(result.codex.marker).toBe(true);
  });
});

describe('printAgentPresenceNotice', () => {
  it('prints the locked install notice when neither agent is present', () => {
    expect(capture((log) => printAgentPresenceNotice(presence(), log))).toEqual([
      'No Claude Code or Codex found on this machine. OrbitMap works through one of them —',
      'install either and it picks up the OrbitMap skills installed just now:',
      '  Claude (desktop app with the Code tab): https://claude.com/download',
      '  Codex (in the ChatGPT desktop app):     https://chatgpt.com/codex',
    ]);
  });

  it.each([
    ['claude terminal', presence({ terminal: true })],
    ['claude desktop', presence({ desktop: true })],
    ['claude marker', presence({ marker: true })],
    ['codex terminal', presence({}, { terminal: true })],
    ['codex desktop', presence({}, { desktop: true })],
    ['codex marker', presence({}, { marker: true })],
    ['only cursor', presence({}, {}, { desktop: true })],
  ])('stays silent when %s is present', (_label, p) => {
    expect(capture((log) => printAgentPresenceNotice(p, log))).toEqual([]);
  });
});

describe('printCodexMissingNotice', () => {
  const LOCKED = [
    'Codex not found (looked for `codex` on PATH, ~/.codex, Codex.app and ChatGPT.app).',
    'If you use Codex, its skills are installed anyway — run /hooks inside Codex and trust `orbitmap emit-instructions`.',
  ];
  const opts = { env: {}, homeDir: HOME, platform: 'darwin' as const };

  it.each([
    ['terminal', { terminal: true }],
    ['desktop', { desktop: true }],
    ['marker', { marker: true }],
  ])('prints the locked two lines when only Claude is present (claude %s)', (_label, claude) => {
    expect(capture((log) => printCodexMissingNotice(presence(claude), log, opts))).toEqual(LOCKED);
  });

  it('renders the resolved Codex home when CODEX_HOME relocates it', () => {
    const lines = capture((log) =>
      printCodexMissingNotice(presence({ terminal: true }), log, {
        ...opts,
        env: { CODEX_HOME: '/data/codex' },
      }),
    );
    expect(lines).toEqual([
      'Codex not found (looked for `codex` on PATH, /data/codex, Codex.app and ChatGPT.app).',
      LOCKED[1],
    ]);
  });

  it('keeps ~/.codex when CODEX_HOME is relative (ignored)', () => {
    const lines = capture((log) =>
      printCodexMissingNotice(presence({ terminal: true }), log, {
        ...opts,
        env: { CODEX_HOME: 'codex-home' },
      }),
    );
    expect(lines).toEqual(LOCKED);
  });

  it.each([
    ['both present', presence({ terminal: true }, { desktop: true })],
    ['neither present', presence()],
    ['only codex present', presence({}, { marker: true })],
  ])('stays silent when %s', (_label, p) => {
    expect(capture((log) => printCodexMissingNotice(p, log, opts))).toEqual([]);
  });

  it('writes to stderr by default', () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: string) => void lines.push(line);
    try {
      printCodexMissingNotice(presence({ terminal: true }), undefined, opts);
    } finally {
      console.error = original;
    }
    expect(lines).toEqual(LOCKED);
  });
});

describe('printNextSteps', () => {
  const CWD = '/Users/x/shop';
  const Q = '"what should we build first?"';
  const HEAD = 'Next: ask your agent what to build first.';
  const next = (p: AgentPresence, cwd = CWD, platform: NodeJS.Platform = 'darwin') =>
    capture((log) => printNextSteps(cwd, p, log, platform));

  it('prints nothing when neither agent is present', () => {
    expect(next(presence())).toEqual([]);
  });

  it('claude terminal only: one quoted cd line, no codex alternative', () => {
    expect(next(presence({ terminal: true }))).toEqual([
      HEAD,
      `  Terminal:  cd "/Users/x/shop" && claude ${Q}`,
    ]);
  });

  it('claude desktop only: only the Claude app, folder named by basename', () => {
    expect(next(presence({ desktop: true }))).toEqual([
      HEAD,
      `  Desktop:   Claude app → Code tab: open the folder "shop" and ask ${Q}`,
    ]);
  });

  it('codex terminal only: the codex command first, no claude', () => {
    expect(next(presence({}, { terminal: true }))).toEqual([
      HEAD,
      `  Terminal:  cd "/Users/x/shop" && codex ${Q}`,
    ]);
  });

  it('codex desktop only: only the ChatGPT app', () => {
    expect(next(presence({}, { desktop: true }))).toEqual([
      HEAD,
      `  Desktop:   ChatGPT app → Codex: open the folder "shop" and ask ${Q}`,
    ]);
  });

  it('codex marker only: offers both codex surfaces', () => {
    expect(next(presence({}, { marker: true }))).toEqual([
      HEAD,
      `  Terminal:  cd "/Users/x/shop" && codex ${Q}`,
      `  Desktop:   ChatGPT app → Codex: open the folder "shop" and ask ${Q}`,
    ]);
  });

  it('claude marker only: offers both claude surfaces', () => {
    expect(next(presence({ marker: true }))).toEqual([
      HEAD,
      `  Terminal:  cd "/Users/x/shop" && claude ${Q}`,
      `  Desktop:   Claude app → Code tab: open the folder "shop" and ask ${Q}`,
    ]);
  });

  it('only Cursor present: the block still prints, with the Cursor line', () => {
    expect(next(presence({}, {}, { marker: true }))).toEqual([
      HEAD,
      `  Cursor:    open the folder "shop" and ask ${Q}`,
    ]);
  });

  it('Cursor next to another agent: one extra Cursor line after the others', () => {
    expect(next(presence({ terminal: true }, {}, { desktop: true }))).toEqual([
      HEAD,
      `  Terminal:  cd "/Users/x/shop" && claude ${Q}`,
      `  Cursor:    open the folder "shop" and ask ${Q}`,
    ]);
  });

  it('a marker does not add surfaces once the agent has a concrete one', () => {
    expect(next(presence({ terminal: true, marker: true }))).toEqual(next(presence({ terminal: true })));
  });

  it('claude on PATH + ChatGPT app: one line per surface', () => {
    expect(next(presence({ terminal: true }, { desktop: true }))).toEqual([
      HEAD,
      `  Terminal:  cd "/Users/x/shop" && claude ${Q}`,
      `  Desktop:   ChatGPT app → Codex: open the folder "shop" and ask ${Q}`,
    ]);
  });

  it('both agents on PATH: claude line plus an "(or: codex …)" continuation', () => {
    expect(next(presence({ terminal: true }, { terminal: true }))).toEqual([
      HEAD,
      `  Terminal:  cd "/Users/x/shop" && claude ${Q}`,
      `             (or: codex ${Q})`,
    ]);
  });

  it('both desktop apps: one desktop line joined with ", or "', () => {
    expect(next(presence({ desktop: true }, { desktop: true }))).toEqual([
      HEAD,
      `  Desktop:   Claude app → Code tab, or ChatGPT app → Codex: open the folder "shop" and ask ${Q}`,
    ]);
  });

  it('both agents on both surfaces: every command, the quoted path with a space, in order', () => {
    const lines = next(
      presence({ terminal: true, desktop: true }, { terminal: true, desktop: true }),
      '/Users/ada/projects/test on',
    );
    expect(lines[0]).toBe(HEAD);
    const text = lines.join('\n');
    let previous = -1;
    for (const needle of [
      'cd "/Users/ada/projects/test on"',
      `claude ${Q}`,
      `codex ${Q}`,
      'Claude app',
      'ChatGPT app',
      'open the folder "test on"',
    ]) {
      const index = text.indexOf(needle, previous + 1);
      expect(index, `${needle} missing or out of order`).toBeGreaterThan(previous);
      previous = index;
    }
  });

  it('escapes a double quote in the path (posix and win32 alike)', () => {
    const both = presence({ terminal: true }, { terminal: true });
    expect(next(both, '/Users/x/my "shop"')[1]).toBe(`  Terminal:  cd "/Users/x/my \\"shop\\"" && claude ${Q}`);
    expect(next(both, 'C:\\Users\\x\\my "shop"', 'win32')[1]).toBe('  Terminal:  cd "C:\\Users\\x\\my \\"shop\\""');
  });

  it('escapes shell-live characters inside the double quotes on posix', () => {
    expect(next(presence({ terminal: true }), '/Users/x/$HOME`id`')[1]).toBe(
      '  Terminal:  cd "/Users/x/\\$HOME\\`id\\`" && claude ' + Q,
    );
  });

  it('win32: same quoting, folder named by its last path segment; cd and agent on separate lines', () => {
    expect(next(presence({ terminal: true, desktop: true }), 'C:\\Users\\x\\test on', 'win32')).toEqual([
      HEAD,
      '  Terminal:  cd "C:\\Users\\x\\test on"',
      `             claude ${Q}`,
      `  Desktop:   Claude app → Code tab: open the folder "test on" and ask ${Q}`,
    ]);
  });

  describe('win32 Terminal step: two lines, never `&&` (PowerShell 5.1)', () => {
    const WIN = 'C:\\Users\\you\\projects\\test on';
    const CD = '  Terminal:  cd "C:\\Users\\you\\projects\\test on"';
    const winNext = (p: AgentPresence) => next(p, WIN, 'win32');

    it('both agents: cd, then claude, then the codex alternative', () => {
      const out = winNext(presence({ terminal: true }, { terminal: true }));
      expect(out).toEqual([HEAD, CD, `             claude ${Q}`, `             (or: codex ${Q})`]);
      expect(out.join('\n')).not.toContain('&&');
    });

    it('claude only', () => {
      const out = winNext(presence({ terminal: true }));
      expect(out).toEqual([HEAD, CD, `             claude ${Q}`]);
      expect(out.join('\n')).not.toContain('&&');
    });

    it('codex only: the codex command on the second line', () => {
      const out = winNext(presence({}, { terminal: true }));
      expect(out).toEqual([HEAD, CD, `             codex ${Q}`]);
      expect(out.join('\n')).not.toContain('&&');
    });

    it('a quote in the path is still escaped', () => {
      expect(next(presence({ terminal: true }), 'C:\\Users\\x\\my "shop"', 'win32').slice(1)).toEqual([
        '  Terminal:  cd "C:\\Users\\x\\my \\"shop\\""',
        `             claude ${Q}`,
      ]);
    });
  });

  it.each(['darwin', 'linux'] as const)('%s: unchanged, one line joined with &&', (platform) => {
    expect(next(presence({ terminal: true }, { terminal: true }), '/Users/x/shop', platform)).toEqual([
      HEAD,
      `  Terminal:  cd "/Users/x/shop" && claude ${Q}`,
      `             (or: codex ${Q})`,
    ]);
    expect(next(presence({}, { terminal: true }), '/Users/x/shop', platform)[1]).toBe(
      `  Terminal:  cd "/Users/x/shop" && codex ${Q}`,
    );
  });
});
