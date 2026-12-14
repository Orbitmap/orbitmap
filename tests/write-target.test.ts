/**
 * A write must never land in an area silently.
 *
 * Covers the two rules in `src/write-target.ts` — every write echoes its destination, and
 * only a *weak* rung (the machine-wide global `area`) is allowed to be noisy/interactive —
 * plus the hard constraint that a scripted, non-TTY run is never blocked and never waits
 * on input.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, loadConfig: vi.fn() };
});

vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

const readlineQuestion = vi.fn();
const fakeInterface = () => ({
  question: (q: string, cb: (answer: string) => void) => {
    cb(readlineQuestion(q) as string);
  },
  close: () => {},
});
vi.mock('node:readline', () => ({
  createInterface: fakeInterface,
  default: { createInterface: fakeInterface },
}));

import { confirmWriteTarget, isStrongAreaSource, WRITE_TARGET_DECLINED } from '../src/write-target.js';
import { loadConfig } from '../src/config.js';
import { createAdapter } from '../src/adapters/factory.js';
import { OrbitMapAPIError } from '../src/errors.js';

const mockLoadConfig = vi.mocked(loadConfig);
const mockCreateAdapter = vi.mocked(createAdapter);

/** A temp directory with nothing OrbitMap-ish above it, so only what we plant resolves. */
function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'orbitmap-write-target-'));
}

const created: string[] = [];
function tempWorkspace(areas: Record<string, string>): string {
  const root = tempDir();
  created.push(root);
  mkdirSync(join(root, '.orbitmap'), { recursive: true });
  writeFileSync(
    join(root, '.orbitmap', 'config.json'),
    JSON.stringify({ schema_version: 2, workspace: 'ws', areas }),
  );
  for (const dir of Object.keys(areas)) {
    if (dir !== '.') mkdirSync(join(root, dir), { recursive: true });
  }
  return root;
}

describe('confirmWriteTarget', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let stdinTTY: unknown;
  let stdoutTTY: unknown;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    stdinTTY = process.stdin.isTTY;
    stdoutTTY = process.stdout.isTTY;
    delete process.env['ORBITMAP_AREA'];
    delete process.env['ORBITMAP_MODE'];
    delete process.env['ORBITMAP_WORKSPACE'];
    delete process.env['ORBITMAP_YES'];
    delete process.env['ORBITMAP_NO_AREA_ECHO'];
    mockLoadConfig.mockResolvedValue({} as never);
  });

  afterEach(() => {
    (process.stdin as { isTTY?: unknown }).isTTY = stdinTTY;
    (process.stdout as { isTTY?: unknown }).isTTY = stdoutTTY;
    process.env = { ...savedEnv };
    errorSpy.mockRestore();
    while (created.length) rmSync(created.pop()!, { recursive: true, force: true });
  });

  const stderr = () => errorSpy.mock.calls.map((c) => String(c[0])).join('\n');

  function setTTY(value: boolean): void {
    (process.stdin as { isTTY?: unknown }).isTTY = value;
    (process.stdout as { isTTY?: unknown }).isTTY = value;
  }

  // ── rung classification ──────────────────────────────────────────────────────

  it('classifies every rung a human or the project chose as strong, and only the global one as weak', () => {
    for (const source of ['flag', 'env', 'link', 'project-config', 'cwd-map'] as const) {
      expect(isStrongAreaSource(source)).toBe(true);
    }
    expect(isStrongAreaSource('config')).toBe(false);
    expect(isStrongAreaSource(undefined)).toBe(false);
  });

  // ── rule 1: every write echoes its destination ───────────────────────────────

  it('echoes the target area and its rung for an explicit --area', async () => {
    const cwd = tempDir();
    created.push(cwd);

    const result = await confirmWriteTarget('create task', { area: 'acme-app', cwd });

    expect(result).toMatchObject({ area: 'acme-app', source: 'flag', decision: 'echoed' });
    expect(stderr()).toContain('create task → creates in area acme-app');
    expect(stderr()).toContain('--area flag');
  });

  it('echoes a cwd-mapped area but stays quiet — no warning, no network, no prompt', async () => {
    const root = tempWorkspace({ 'orbitmap-cli': 'orbitmap-cli', 'app': 'acme-app' });
    setTTY(true);

    const result = await confirmWriteTarget('create task', { cwd: join(root, 'app') });

    expect(result).toMatchObject({ area: 'acme-app', source: 'cwd-map', decision: 'echoed' });
    expect(stderr()).toContain('create task → creates in area acme-app');
    expect(stderr()).not.toContain('WARNING');
    expect(mockCreateAdapter).not.toHaveBeenCalled();
    expect(readlineQuestion).not.toHaveBeenCalled();
  });

  it('says nothing when no area resolved at all — requireArea owns that error', async () => {
    const cwd = tempDir();
    created.push(cwd);

    const result = await confirmWriteTarget('create task', { cwd });

    expect(result).toEqual({ decision: 'no-area' });
    expect(stderr()).not.toContain('→ area');
  });

  it('honours ORBITMAP_NO_AREA_ECHO for callers that cannot tolerate the extra line', async () => {
    const cwd = tempDir();
    created.push(cwd);
    process.env['ORBITMAP_NO_AREA_ECHO'] = '1';

    await confirmWriteTarget('create task', { area: 'acme-app', cwd });

    expect(stderr()).not.toContain('→ area');
  });


  // ── kind: 'existing' — the id-targeted shape ─────────────────────────────────

  it("says 'scoped to area' for an id-targeted write, never 'creates in'", async () => {
    const cwd = tempDir();
    created.push(cwd);

    const result = await confirmWriteTarget(
      'start task',
      { area: 'acme-app', cwd },
      'existing',
    );

    expect(result).toMatchObject({ area: 'acme-app', decision: 'echoed' });
    expect(stderr()).toContain('start task → scoped to area acme-app');
    expect(stderr()).not.toContain('creates in area');
  });

  it('never prompts for an id-targeted write — a wrong area 404s, it cannot misplace it', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);
    mockCreateAdapter.mockResolvedValue({
      getAreas: vi.fn().mockResolvedValue({ data: [{ slug: 'demo' }, { slug: 'other' }] }),
    } as never);
    readlineQuestion.mockReturnValue('n');

    const result = await confirmWriteTarget('start task', { cwd }, 'existing');

    expect(result.decision).toBe('warned');
    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(mockCreateAdapter).not.toHaveBeenCalled();
    expect(stderr()).toContain('is looking the object up in area "demo"');
    expect(stderr()).not.toContain('is writing to area');
  });

  // ── rule 2: a weak-rung write is not silent ──────────────────────────────────

  it('warns, but does NOT block or prompt, when the area came from the global config in a non-TTY run', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(false);
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);

    const result = await confirmWriteTarget('create task', { cwd });

    expect(result).toMatchObject({ area: 'demo', source: 'config', decision: 'warned' });
    expect(stderr()).toContain('WARNING');
    expect(stderr()).toContain('machine-wide');
    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(mockCreateAdapter).not.toHaveBeenCalled();
  });

  it('never prompts in --json mode even on a TTY', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);

    const result = await confirmWriteTarget('create task', { cwd, json: true });

    expect(result.decision).toBe('warned');
    expect(readlineQuestion).not.toHaveBeenCalled();
  });

  it('prompts on a TTY when more than one area is reachable, and proceeds on "y"', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);
    mockCreateAdapter.mockResolvedValue({
      getAreas: vi.fn().mockResolvedValue({ data: [{ slug: 'demo' }, { slug: 'acme-app' }] }),
    } as never);
    readlineQuestion.mockReturnValue('y');

    const result = await confirmWriteTarget('create task', { cwd });

    expect(readlineQuestion).toHaveBeenCalledWith(expect.stringContaining('Write to area "demo"?'));
    expect(result.decision).toBe('confirmed');
  });

  it('asks in Postgres mode exactly like cloud: a team database has several areas', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    process.env['ORBITMAP_MODE'] = 'postgres';
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);
    mockCreateAdapter.mockResolvedValue({
      getAreas: vi.fn().mockResolvedValue({ data: [{ slug: 'demo' }, { slug: 'acme-app' }] }),
    } as never);
    readlineQuestion.mockReturnValue('n');

    await expect(confirmWriteTarget('create task', { cwd })).rejects.toMatchObject({
      code: WRITE_TARGET_DECLINED,
    });
    expect(readlineQuestion).toHaveBeenCalledWith(expect.stringContaining('Write to area "demo"?'));

    // a strong rung is still just echoed
    readlineQuestion.mockClear();
    const strong = await confirmWriteTarget('create task', { cwd, area: 'demo' });
    expect(strong.decision).toBe('echoed');
    expect(readlineQuestion).not.toHaveBeenCalled();
  });

  it('aborts with WRITE_TARGET_DECLINED when the confirmation is refused', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);
    mockCreateAdapter.mockResolvedValue({
      getAreas: vi.fn().mockResolvedValue({ data: [{ slug: 'demo' }, { slug: 'acme-app' }] }),
    } as never);
    readlineQuestion.mockReturnValue('n');

    await expect(confirmWriteTarget('create task', { cwd })).rejects.toMatchObject({
      code: WRITE_TARGET_DECLINED,
    });
  });

  it('--yes satisfies the confirmation without asking', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);

    const result = await confirmWriteTarget('create task', { cwd, yes: true });

    expect(result.decision).toBe('warned');
    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(mockCreateAdapter).not.toHaveBeenCalled();
  });

  it('ORBITMAP_YES satisfies the confirmation too', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    process.env['ORBITMAP_YES'] = '1';
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);

    await confirmWriteTarget('create task', { cwd });

    expect(readlineQuestion).not.toHaveBeenCalled();
  });

  it('does not prompt when only one area is reachable — there is nothing to get wrong', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);
    mockCreateAdapter.mockResolvedValue({
      getAreas: vi.fn().mockResolvedValue({ data: [{ slug: 'demo' }] }),
    } as never);

    const result = await confirmWriteTarget('create task', { cwd });

    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(result.decision).toBe('warned');
  });

  it('does not prompt when the area list cannot be fetched (offline / unauthenticated)', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);
    mockCreateAdapter.mockRejectedValue(new OrbitMapAPIError('nope', 'UNAUTHENTICATED', 401));

    const result = await confirmWriteTarget('create task', { cwd });

    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(result.decision).toBe('warned');
  });

  it('does not gate in local mode, where the workspace default may still override the ladder', async () => {
    const cwd = tempDir();
    created.push(cwd);
    setTTY(true);
    process.env['ORBITMAP_MODE'] = 'local';
    process.env['ORBITMAP_WORKSPACE'] = cwd;
    mockLoadConfig.mockResolvedValue({ area: 'demo' } as never);

    const result = await confirmWriteTarget('create task', { cwd });

    expect(result.decision).toBe('echoed');
    expect(stderr()).not.toContain('WARNING');
    expect(readlineQuestion).not.toHaveBeenCalled();
  });
});
