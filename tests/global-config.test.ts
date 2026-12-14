/**
 * The machine-wide `~/.orbitmap/config.json` and `~/.orbitmap/credentials.json` under
 * ADR 0002: the one-time migration, the merge-never-replace write rule, the agent-profile
 * credential store and its backward compatibility with the pre-ADR OAuth-only file.
 *
 * **Hermetic by construction.** `os.homedir()` is mocked to a tmpdir for every test here, so
 * "`~/.orbitmap`" *is* a tmpdir: the developer's real home is never read or written, and the
 * relocation cases (`ORBITMAP_CONFIG_HOME` / `XDG_CONFIG_HOME` with a legacy `~/.orbitmap`
 * still on disk) can be set up honestly instead of being approximated.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fakeHomedir = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => fakeHomedir.dir || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_API_URL,
  loadConfig,
  resetConfigMigrationForTests,
  resolveApiUrl,
  resolveAuth,
  saveGlobalConfig,
  saveProjectConfig,
} = await import('../src/config.js');
const { loadAgentProfile, saveAgentProfile } = await import('../src/credentials.js');
const { doctorCommand } = await import('../src/commands/doctor.js');
const { credentialsPath, globalConfigWritePath, ORBITMAP_DIR } = await import('../src/paths.js');

const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
] as const;

/** A key-shaped string is fine in a test *fixture* — it is not a real credential and never
 *  reaches a snapshot; assertions below prove it never reaches stdout either. */
const LEGACY_KEY = 'orbitmap_legacy_key_from_config_file';

let root: string;
let home: string;
let savedEnv: Record<string, string | undefined>;
let warnings: string[];

/** The pre-ADR `~/.orbitmap` — where a machine that never relocated its home has both
 *  files, and where the legacy copy still lives when it did. */
function legacyDir(): string {
  return join(home, ORBITMAP_DIR);
}

function writeJson(file: string, data: unknown): string {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  return file;
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
}

/** Write the legacy `~/.orbitmap/config.json`. */
function writeLegacyGlobalConfig(config: Record<string, unknown>): string {
  return writeJson(join(legacyDir(), 'config.json'), config);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-gcfg-')));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  fakeHomedir.dir = home;

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }

  warnings = [];
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });

  resetConfigMigrationForTests();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fakeHomedir.dir = '';
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  resetConfigMigrationForTests();
});

// ── Migration (ADR 0002 "Migration") ────────────────────────────────────────

describe('loadConfig migration: a legacy api_key moves into credentials.json', () => {
  it('moves the key to the "default" profile and deletes it from the config file', async () => {
    writeLegacyGlobalConfig({ api_key: LEGACY_KEY, area: 'my-app' });

    const config = await loadConfig();

    expect(config.api_key).toBeUndefined();
    expect(config.area).toBe('my-app');

    const onDisk = readJson(join(legacyDir(), 'config.json'));
    expect(onDisk['api_key']).toBeUndefined();
    expect(onDisk['area']).toBe('my-app');
    expect(onDisk['schema_version']).toBe(CURRENT_SCHEMA_VERSION);

    expect(await loadAgentProfile('default')).toEqual({ api_key: LEGACY_KEY });
    expect(warnings.join('\n')).toContain('Migrated the agent API key');
    // The warning names paths, never the secret.
    expect(warnings.join('\n')).not.toContain(LEGACY_KEY);
  });

  it('resolveAuth picks the migrated key up transparently, with no user action', async () => {
    writeLegacyGlobalConfig({ api_key: LEGACY_KEY });

    const config = await loadConfig();
    expect(await resolveAuth({ cwd: root, config })).toEqual({
      apiKey: LEGACY_KEY,
      apiUrl: DEFAULT_API_URL,
    });
  });

  it('unknown and future keys in the config file SURVIVE the migration write', async () => {
    writeLegacyGlobalConfig({
      api_key: LEGACY_KEY,
      api_url: 'https://stale.example.com/api/agent',
      project_id: 'legacy-project',
      a_note_from_the_user: 'do not delete me',
      future_field: { nested: true },
    });

    await loadConfig();

    const onDisk = readJson(join(legacyDir(), 'config.json'));
    expect(onDisk['api_key']).toBeUndefined();
    expect(onDisk).toMatchObject({
      api_url: 'https://stale.example.com/api/agent',
      project_id: 'legacy-project',
      a_note_from_the_user: 'do not delete me',
      future_field: { nested: true },
      schema_version: CURRENT_SCHEMA_VERSION,
    });
  });

  it('a stale api_url survives in the file but is ignored by every read path', async () => {
    writeLegacyGlobalConfig({ api_key: LEGACY_KEY, api_url: 'https://stale.example.com/api/agent' });

    const config = await loadConfig();
    expect((config as Record<string, unknown>)['api_url']).toBeUndefined();
    expect((await resolveAuth({ cwd: root, config })).apiUrl).toBe(DEFAULT_API_URL);
  });

  it('runs once per process and warns once', async () => {
    writeLegacyGlobalConfig({ api_key: LEGACY_KEY });

    await loadConfig();
    await loadConfig();
    await loadConfig();

    expect(warnings.filter((line) => line.includes('Migrated the agent API key'))).toHaveLength(1);
  });

  it('a file already stamped with the current schema_version is left completely alone', async () => {
    const file = writeLegacyGlobalConfig({
      schema_version: CURRENT_SCHEMA_VERSION,
      area: 'my-app',
      unknown_key: 1,
    });
    const before = readFileSync(file, 'utf-8');

    await loadConfig();

    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect(existsSync(credentialsPath())).toBe(false);
    expect(warnings).toEqual([]);
  });

  it('a config with no api_key is stamped but nothing is written to credentials.json', async () => {
    writeLegacyGlobalConfig({ area: 'my-app' });

    await loadConfig();

    expect(readJson(join(legacyDir(), 'config.json'))['schema_version']).toBe(
      CURRENT_SCHEMA_VERSION,
    );
    expect(existsSync(credentialsPath())).toBe(false);
    expect(warnings).toEqual([]);
  });

  it('a missing config file is not created by a read', async () => {
    expect(await loadConfig()).toEqual({});
    expect(existsSync(join(legacyDir(), 'config.json'))).toBe(false);
  });

  it('a malformed config file reads as empty and is not rewritten', async () => {
    const file = join(legacyDir(), 'config.json');
    mkdirSync(legacyDir(), { recursive: true });
    writeFileSync(file, '{ not json', 'utf-8');

    expect(await loadConfig()).toEqual({});
    expect(readFileSync(file, 'utf-8')).toBe('{ not json');
  });

  describe('when XDG_CONFIG_HOME relocated the home', () => {
    it('writes the clean copy to the new home AND strips the secret from the legacy file', async () => {
      writeLegacyGlobalConfig({ api_key: LEGACY_KEY, area: 'my-app', keep_me: true });
      // XDG (not an explicit ORBITMAP_CONFIG_HOME) is the relocation that migrates from legacy.
      const relocated = join(root, 'xdg', 'orbitmap');
      process.env['XDG_CONFIG_HOME'] = join(root, 'xdg');

      const config = await loadConfig();
      expect(config.area).toBe('my-app');

      // The key is in the *relocated* credentials file…
      expect(credentialsPath()).toBe(join(relocated, 'credentials.json'));
      expect(await loadAgentProfile('default')).toEqual({ api_key: LEGACY_KEY });

      // …the relocated config inherited the legacy file's other keys…
      const relocatedConfig = readJson(join(relocated, 'config.json'));
      expect(relocatedConfig).toMatchObject({
        area: 'my-app',
        keep_me: true,
        schema_version: CURRENT_SCHEMA_VERSION,
      });
      expect(relocatedConfig['api_key']).toBeUndefined();

      // …and, crucially, the plaintext secret is gone from the legacy file too.
      const legacyConfig = readJson(join(legacyDir(), 'config.json'));
      expect(legacyConfig['api_key']).toBeUndefined();
      expect(legacyConfig['keep_me']).toBe(true);

      const warned = warnings.join('\n');
      expect(warned).toContain(join(relocated, 'config.json'));
      expect(warned).toContain(join(legacyDir(), 'config.json'));
      expect(warned).not.toContain(LEGACY_KEY);
    });

    it('XDG_CONFIG_HOME relocates it to <xdg>/orbitmap the same way', async () => {
      writeLegacyGlobalConfig({ api_key: LEGACY_KEY });
      process.env['XDG_CONFIG_HOME'] = join(root, 'xdg');

      await loadConfig();

      expect(await loadAgentProfile('default')).toEqual({ api_key: LEGACY_KEY });
      expect(existsSync(join(root, 'xdg', 'orbitmap', 'config.json'))).toBe(true);
      expect(readJson(join(legacyDir(), 'config.json'))['api_key']).toBeUndefined();
    });
  });

  describe('when the migration write fails', () => {
    /** A directory where `credentials.json` should be — every write to it fails. */
    function blockCredentialsWrite(): void {
      mkdirSync(credentialsPath(), { recursive: true });
    }

    it('says so loudly and keeps the key usable for this run', async () => {
      writeLegacyGlobalConfig({ api_key: LEGACY_KEY, area: 'my-app' });
      blockCredentialsWrite();

      const config = await loadConfig();

      expect(config.api_key).toBe(LEGACY_KEY);
      expect(await resolveAuth({ cwd: root, config })).toMatchObject({ apiKey: LEGACY_KEY });

      const warned = warnings.join('\n');
      expect(warned).toContain('Could not migrate the agent API key');
      expect(warned).toContain('still in plain text');
      expect(warned).not.toContain(LEGACY_KEY);

      // The config file keeps the key (nothing was moved), so the next run retries.
      expect(readJson(join(legacyDir(), 'config.json'))['api_key']).toBe(LEGACY_KEY);
    });

    it('leaves the gate open so the next process tries again', async () => {
      writeLegacyGlobalConfig({ api_key: LEGACY_KEY });
      blockCredentialsWrite();
      await loadConfig();
      expect(readJson(join(legacyDir(), 'config.json'))['schema_version']).toBeUndefined();

      // Unblock and retry within the same process: the in-process latch was reopened.
      rmSync(credentialsPath(), { recursive: true, force: true });
      const config = await loadConfig();

      expect(config.api_key).toBeUndefined();
      expect(await loadAgentProfile('default')).toEqual({ api_key: LEGACY_KEY });
      expect(readJson(join(legacyDir(), 'config.json'))['api_key']).toBeUndefined();
    });
  });
});

// ── The deprecated global `area` warns from the rung, not from the load ─────

describe('the deprecated global `area` warns only when that rung is actually used', () => {
  /** A fresh module graph, so the once-per-process warning latch starts closed. */
  async function freshResolver(): Promise<typeof import('../src/workspace-resolve.js')> {
    vi.resetModules();
    return import('../src/workspace-resolve.js');
  }

  it('does not warn on load — only on use', async () => {
    writeLegacyGlobalConfig({ area: 'my-app' });
    const config = await loadConfig();
    expect(warnings).toEqual([]);

    const { resolveArea } = await freshResolver();
    expect(resolveArea({ cwd: root, config }).source).toBe('config');
    expect(warnings.join('\n')).toContain('is deprecated');
    expect(warnings.join('\n')).toContain(join(legacyDir(), 'config.json'));
  });

  it('stays quiet when a stronger rung already supplies the area', async () => {
    const { resolveArea } = await freshResolver();

    expect(resolveArea({ area: 'flag-area', cwd: root, config: { area: 'my-app' } }).area).toBe(
      'flag-area',
    );
    process.env['ORBITMAP_AREA'] = 'env-area';
    expect(resolveArea({ cwd: root, config: { area: 'my-app' } }).area).toBe('env-area');
    delete process.env['ORBITMAP_API_URL'];

    expect(warnings).toEqual([]);
  });

  it('warns at most once per process', async () => {
    const { resolveArea } = await freshResolver();
    for (let i = 0; i < 3; i += 1) resolveArea({ cwd: root, config: { area: 'my-app' } });
    expect(warnings.filter((line) => line.includes('is deprecated'))).toHaveLength(1);
  });
});

// ── Saving: merge, never replace; and never a secret ────────────────────────

describe('saveGlobalConfig', () => {
  it('creates the file, stamps the schema version and returns the path it wrote', async () => {
    const file = await saveGlobalConfig({ mode: 'cloud', agent: 'bot', area: 'my-app' });

    expect(file).toBe(globalConfigWritePath());
    expect(readJson(file)).toEqual({
      mode: 'cloud',
      agent: 'bot',
      area: 'my-app',
      schema_version: CURRENT_SCHEMA_VERSION,
    });
  });

  it('merges into what is already on disk instead of replacing it', async () => {
    writeLegacyGlobalConfig({
      schema_version: CURRENT_SCHEMA_VERSION,
      mode: 'local',
      workspace_path: 'D:/orbits/personal',
      hand_written_note: 'keep me',
    });

    await saveGlobalConfig({ agent: 'bot', area: 'my-app' });

    expect(readJson(join(legacyDir(), 'config.json'))).toEqual({
      schema_version: CURRENT_SCHEMA_VERSION,
      mode: 'local',
      workspace_path: 'D:/orbits/personal',
      hand_written_note: 'keep me',
      agent: 'bot',
      area: 'my-app',
    });
  });

  it('never writes an api_key, even when handed one', async () => {
    const file = await saveGlobalConfig({ agent: 'bot', api_key: LEGACY_KEY });
    expect(readFileSync(file, 'utf-8')).not.toContain(LEGACY_KEY);
    expect(readJson(file)['api_key']).toBeUndefined();
  });

  it('drops an api_key that was already in the file', async () => {
    writeLegacyGlobalConfig({ schema_version: CURRENT_SCHEMA_VERSION, api_key: LEGACY_KEY });
    await saveGlobalConfig({ area: 'my-app' });
    expect(readJson(join(legacyDir(), 'config.json'))['api_key']).toBeUndefined();
  });

  it('a relocated home inherits the legacy file’s unknown keys on first write', async () => {
    writeLegacyGlobalConfig({ schema_version: CURRENT_SCHEMA_VERSION, hand_written_note: 'keep me' });
    process.env['XDG_CONFIG_HOME'] = join(root, 'xdg');

    const file = await saveGlobalConfig({ area: 'my-app' });

    expect(file).toBe(join(root, 'xdg', 'orbitmap', 'config.json'));
    expect(readJson(file)).toMatchObject({ hand_written_note: 'keep me', area: 'my-app' });
  });

  it('leaves no .tmp litter behind (writes are temp-file-plus-rename)', async () => {
    await saveGlobalConfig({ area: 'my-app' });
    const entries = readFileSync(globalConfigWritePath(), 'utf-8');
    expect(entries).toContain('my-app');
    expect(existsSync(`${globalConfigWritePath()}.${process.pid}.tmp`)).toBe(false);
  });
});

describe('saveProjectConfig', () => {
  it('writes <dir>/.orbitmap/config.json and returns its absolute path', async () => {
    const project = join(root, 'repo');
    mkdirSync(project, { recursive: true });

    const file = await saveProjectConfig({ mode: 'cloud', agent: 'bot', area: 'my-app' }, project);

    expect(file).toBe(join(project, ORBITMAP_DIR, 'config.json'));
    expect(readJson(file)).toEqual({
      schema_version: CURRENT_SCHEMA_VERSION,
      mode: 'cloud',
      agent: 'bot',
      area: 'my-app',
    });
  });

  it('merges rather than replaces — a committed field the CLI did not set survives', async () => {
    const project = join(root, 'repo');
    writeJson(join(project, ORBITMAP_DIR, 'config.json'), {
      schema_version: CURRENT_SCHEMA_VERSION,
      mode: 'local',
      team_convention: 'documented in CONTRIBUTING.md',
    });

    await saveProjectConfig({ agent: 'bot', area: 'my-app' }, project);

    expect(readJson(join(project, ORBITMAP_DIR, 'config.json'))).toEqual({
      schema_version: CURRENT_SCHEMA_VERSION,
      mode: 'local',
      team_convention: 'documented in CONTRIBUTING.md',
      agent: 'bot',
      area: 'my-app',
    });
  });

  it('never writes an api_key into a committable file', async () => {
    const project = join(root, 'repo');
    mkdirSync(project, { recursive: true });
    const file = await saveProjectConfig({ agent: 'bot', api_key: LEGACY_KEY }, project);
    expect(readFileSync(file, 'utf-8')).not.toContain(LEGACY_KEY);
  });

  it('does not touch the global config', async () => {
    const project = join(root, 'repo');
    mkdirSync(project, { recursive: true });
    await saveProjectConfig({ mode: 'cloud', agent: 'bot', area: 'my-app' }, project);
    expect(existsSync(globalConfigWritePath())).toBe(false);
  });
});

// ── resolveAuth: the agent ladder ───────────────────────────────────────────

/**
 * credentials.json is an API key at rest. Written with the umask's default mode it would be
 * 644 on a default macOS or Linux box: readable by every account on the machine.
 */
describe('the credential store is owner-only', () => {
  const mode = (path: string): number => statSync(path).mode & 0o777;

  it.runIf(process.platform !== 'win32')('writes a new credentials.json 600', async () => {
    await saveAgentProfile('default', { api_key: 'key-default' });

    expect(mode(join(home, '.orbitmap', 'credentials.json'))).toBe(0o600);
  });

  it.runIf(process.platform !== 'win32')('creates ~/.orbitmap 700', async () => {
    await saveAgentProfile('default', { api_key: 'key-default' });

    expect(mode(join(home, '.orbitmap'))).toBe(0o700);
  });

  it.runIf(process.platform !== 'win32')('tightens a file that is already on disk and open', async () => {
    await saveAgentProfile('default', { api_key: 'key-default' });

    // The state every machine that ran 0.12.0 or 0.13.0 is in. `writeFile`'s own `mode`
    // applies to creation only, so without an explicit chmod these keys stay readable
    // for as long as the file lives.
    const path = join(home, '.orbitmap', 'credentials.json');
    chmodSync(path, 0o644);
    expect(mode(path)).toBe(0o644);

    await saveAgentProfile('another', { api_key: 'key-another' });

    expect(mode(path)).toBe(0o600);
  });

  it('keeps the contents intact while tightening', async () => {
    await saveAgentProfile('default', { api_key: 'key-default' });
    await saveAgentProfile('second', { api_key: 'key-second' });

    const file = JSON.parse(readFileSync(join(home, '.orbitmap', 'credentials.json'), 'utf-8'));

    expect(file.agents.default.api_key).toBe('key-default');
    expect(file.agents.second.api_key).toBe('key-second');
  });
});

describe('resolveAuth agent ladder', () => {
  const project = (): string => {
    const dir = join(root, 'repo');
    mkdirSync(join(dir, ORBITMAP_DIR), { recursive: true });
    return dir;
  };

  function writeProjectAgent(dir: string, agent: string): void {
    writeJson(join(dir, ORBITMAP_DIR, 'config.json'), { schema_version: 1, agent });
  }

  beforeEach(async () => {
    await saveAgentProfile('default', { api_key: 'key-default' });
    await saveAgentProfile('project-bot', { api_key: 'key-project' });
    await saveAgentProfile('global-bot', { api_key: 'key-global' });
    await saveAgentProfile('env-bot', { api_key: 'key-env' });
  });

  it('falls back to the "default" profile when nothing names an agent', async () => {
    expect(await resolveAuth({ cwd: project(), config: {} })).toMatchObject({
      apiKey: 'key-default',
    });
  });

  it('uses the global config agent over "default"', async () => {
    expect(await resolveAuth({ cwd: project(), config: { agent: 'global-bot' } })).toMatchObject({
      apiKey: 'key-global',
    });
  });

  it('uses the nearest project config agent over the global one', async () => {
    const dir = project();
    writeProjectAgent(dir, 'project-bot');
    expect(await resolveAuth({ cwd: dir, config: { agent: 'global-bot' } })).toMatchObject({
      apiKey: 'key-project',
    });
  });

  it('ORBITMAP_AGENT beats both', async () => {
    const dir = project();
    writeProjectAgent(dir, 'project-bot');
    process.env['ORBITMAP_AGENT'] = 'env-bot';
    expect(await resolveAuth({ cwd: dir, config: { agent: 'global-bot' } })).toMatchObject({
      apiKey: 'key-env',
    });
  });

  it('ORBITMAP_API_KEY skips the profile lookup entirely', async () => {
    process.env['ORBITMAP_API_KEY'] = 'key-from-env';
    expect(await resolveAuth({ cwd: project(), config: { agent: 'global-bot' } })).toMatchObject({
      apiKey: 'key-from-env',
    });
  });

  it('reports a missing key instead of silently using another agent’s', async () => {
    await expect(
      resolveAuth({ cwd: project(), config: { agent: 'no-such-bot' } }),
    ).rejects.toThrow(/Missing API key/);
  });

  // `init` validates a key against resolveApiUrl() too, so a setup pointed at another
  // environment through ORBITMAP_API_URL talks to that environment.
  it('uses DEFAULT_API_URL unless ORBITMAP_API_URL is set', async () => {
    expect(resolveApiUrl()).toBe(DEFAULT_API_URL);
    expect((await resolveAuth({ cwd: project(), config: {} })).apiUrl).toBe(DEFAULT_API_URL);
    process.env['ORBITMAP_API_URL'] = 'https://staging.example.com/api/agent';
    expect(resolveApiUrl()).toBe('https://staging.example.com/api/agent');
    expect((await resolveAuth({ cwd: project(), config: {} })).apiUrl).toBe(
      'https://staging.example.com/api/agent',
    );
  });
});

// ── credentials.json: the additive `agents` section ─────────────────────────

// The cloud is only the mode ladder's fallback: with nothing set up anywhere, a missing key means no setup.
describe('a folder where OrbitMap was never set up', () => {
  const bare = (): string => {
    const dir = join(root, 'plain');
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  it('a command says there is no workspace and points at init, not at an API key', async () => {
    const error = await resolveAuth({ cwd: bare(), config: {} }).catch((err: Error) => err);
    expect(String(error)).toContain('orbitmap init');
    expect(String(error)).not.toMatch(/API key/);
  });

  it('a cloud setting without a key still gets the missing-key message', async () => {
    process.env['ORBITMAP_API_URL'] = 'https://app.example.test/api/agent';
    try {
      const error = await resolveAuth({ cwd: bare(), config: {} }).catch((err: Error) => err);
      expect(String(error)).toMatch(/Missing API key/);
    } finally {
      delete process.env['ORBITMAP_AREA'];
    }
  });

  it('doctor reports it as not set up instead of a cloud mode', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')));
    const cwd = process.cwd();
    process.chdir(bare());
    try {
      await doctorCommand({ json: true });
    } finally {
      process.chdir(cwd);
    }
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ mode: null });
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });
});

describe('credentials.json back-compat (ADR 0002 §1)', () => {
  // A file written by an older CLI may still carry a top-level OAuth session.
  const session = {
    access_token: 'access-token-value',
    refresh_token: 'refresh-token-value',
    expires_at: Date.now() + 3_600_000,
    scope: 'mcp:full',
    profile: 'full',
  };

  it('a leftover OAuth session is ignored on read: the agent profiles beside it load', async () => {
    writeJson(credentialsPath(), { ...session, agents: { 'alpha-bot': { api_key: 'orbitmap_alpha' } } });
    expect(await loadAgentProfile('alpha-bot')).toEqual({ api_key: 'orbitmap_alpha' });
    expect(await loadAgentProfile('default')).toBeUndefined();
  });

  it('saving an agent profile leaves a leftover OAuth session in the file untouched', async () => {
    writeJson(credentialsPath(), session);

    await saveAgentProfile('alpha-bot', { api_key: 'orbitmap_alpha' });

    expect(readJson(credentialsPath())).toMatchObject(session);
    expect(await loadAgentProfile('alpha-bot')).toEqual({ api_key: 'orbitmap_alpha' });
  });

  it('several agents coexist and a later save does not clobber an earlier one', async () => {
    await saveAgentProfile('alpha-bot', { api_key: 'orbitmap_alpha' });
    await saveAgentProfile('beta-bot', { api_key: 'orbitmap_beta' });
    await saveAgentProfile('alpha-bot', { api_key: 'orbitmap_alpha_rotated' });

    expect(await loadAgentProfile('alpha-bot')).toEqual({ api_key: 'orbitmap_alpha_rotated' });
    expect(await loadAgentProfile('beta-bot')).toEqual({ api_key: 'orbitmap_beta' });
  });

  it('a malformed credentials file is a hard error naming the file, and is never overwritten', async () => {
    mkdirSync(join(credentialsPath(), '..'), { recursive: true });
    writeFileSync(credentialsPath(), '{ not json', 'utf-8');
    await expect(loadAgentProfile('default')).rejects.toThrow(credentialsPath());
    await expect(loadAgentProfile('default')).rejects.toMatchObject({ code: 'CREDENTIALS_FILE_CORRUPT' });
    await expect(saveAgentProfile('x', { api_key: 'k' })).rejects.toMatchObject({ code: 'CREDENTIALS_FILE_CORRUPT' });
    expect(readFileSync(credentialsPath(), 'utf-8')).toBe('{ not json');
  });

  it('lives in the relocated home when one is configured', async () => {
    process.env['ORBITMAP_CONFIG_HOME'] = join(root, 'relocated');
    await saveAgentProfile('alpha-bot', { api_key: 'orbitmap_alpha' });

    expect(existsSync(join(root, 'relocated', 'credentials.json'))).toBe(true);
    expect(existsSync(join(legacyDir(), 'credentials.json'))).toBe(false);
    expect(await loadAgentProfile('alpha-bot')).toEqual({ api_key: 'orbitmap_alpha' });
  });

  it('reads the legacy ~/.orbitmap/credentials.json when the relocated home has none yet', async () => {
    writeJson(join(legacyDir(), 'credentials.json'), {
      agents: { 'alpha-bot': { api_key: 'orbitmap_alpha' } },
    });
    process.env['XDG_CONFIG_HOME'] = join(root, 'xdg');

    expect(await loadAgentProfile('alpha-bot')).toEqual({ api_key: 'orbitmap_alpha' });
  });

  it('an explicit ORBITMAP_CONFIG_HOME does NOT read the legacy credentials', async () => {
    writeJson(join(legacyDir(), 'credentials.json'), {
      agents: { 'alpha-bot': { api_key: 'orbitmap_alpha' } },
    });
    process.env['ORBITMAP_CONFIG_HOME'] = join(root, 'relocated');

    expect(await loadAgentProfile('alpha-bot')).toBeUndefined();
  });
});
