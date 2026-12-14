/**
 * `orbitmap idea add`: the DIRECTORY decides where the idea lands.
 *
 * An idea is a workspace-level object that may be attached to an area, so "which area"
 * has two right answers and the CLI must never guess between them: from an area directory
 * the idea belongs to that area, from the workspace root it belongs to the workspace and to
 * no area. `--area <slug>` and `--workspace` are the explicit overrides, and they
 * contradict each other.
 *
 * Three sections, all offline:
 *
 * - **local** — a REAL on-disk workspace driven through the REAL `createAdapter`, so what is
 *   exercised is the resolution a user actually gets (`.orbitmap/config.json` directory map
 *   included) and what ends up recorded in the idea's `areas` frontmatter.
 * - **cloud** — the REAL `CloudAdapter` over a spied `fetch` returning the vendored golden
 *   bodies (`idea-create`, `idea-create-workspace`, schema 10.6.0). What is pinned there is
 *   the REQUEST: `scope` must be in the body on every call, explicitly, never left to the
 *   server's default.
 * - **Commander wiring** — the built binary against a loopback stub, because `--workspace`
 *   collides with the program-level `--workspace [path]` and no in-process test can see it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ideaAddCommand } from '../src/commands/ideas.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { loadGolden } from './contract/fixtures.js';

const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_WORKSPACE_ID',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'ORBITMAP_NO_AREA_ECHO',
  'ORBITMAP_YES',
  'XDG_CONFIG_HOME',
] as const;

const CLI_AREA = 'my-cli';
const APP_AREA = 'my-app';

let root: string;
let originalCwd: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
let errors: string[];

interface IdeaCreateJson {
  data: {
    display_number: string;
    area_id: string | null;
    area: { id: string; slug: string; name: string } | null;
    workspace_id: string;
  };
}

function json(): IdeaCreateJson {
  return JSON.parse(logs.join('\n')) as IdeaCreateJson;
}

function stderr(): string {
  return errors.join('\n');
}

function captureConsole(): void {
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
}

beforeEach(() => {
  originalCwd = process.cwd();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-idea-scope-')));

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const configHome = join(root, 'home');
  mkdirSync(configHome, { recursive: true });
  writeFileSync(join(configHome, 'config.json'), '{}', 'utf-8');
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;

  process.exitCode = undefined;
  captureConsole();
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

// ── Local mode: a real workspace on disk ────────────────────────────────────

describe('idea add — local mode, the directory decides', () => {
  let repo: string;
  let cliDir: string;

  beforeEach(async () => {
    repo = join(root, 'repo');
    cliDir = join(repo, 'packages', 'cli');
    mkdirSync(cliDir, { recursive: true });

    const store = new LocalStore(join(repo, '.orbitmap'));
    await store.scaffold({
      name: 'My Orbit',
      slug: 'my-orbit',
      area: { name: 'Alpha CLI', slug: CLI_AREA },
    });
    await store.scaffoldArea({ name: 'Beta App', slug: APP_AREA });

    // No `default_area`: two areas and nothing pinning one, so only the directory (or a
    // flag) can decide — the situation the workspace root has to answer for.
    const workspace = await store.readWorkspace();
    delete workspace.default_area;
    await store.writeWorkspace(workspace);

    writeFileSync(
      join(repo, '.orbitmap', 'config.json'),
      JSON.stringify({
        workspace: 'my-orbit',
        areas: { 'packages/cli': CLI_AREA },
      }),
      'utf-8',
    );
  });

  it('files a workspace-level idea from the workspace root', async () => {
    process.chdir(repo);

    await ideaAddCommand({ json: true, content: 'Ship it from the root.' });

    expect(process.exitCode).toBeUndefined();
    const payload = json();
    expect(payload.data.area).toBeNull();
    expect(payload.data.area_id).toBeNull();
    expect(payload.data.workspace_id).toEqual(expect.any(String));
    // The write-target echo must name the workspace, never an area it did not set.
    expect(stderr()).toContain('add idea → creates in workspace my-orbit');
    expect(stderr()).not.toContain('creates in area');
  });

  it('files into the area the current directory maps to', async () => {
    process.chdir(cliDir);

    await ideaAddCommand({ json: true, content: 'Ship it from the area.' });

    expect(process.exitCode).toBeUndefined();
    expect(json().data.area?.slug).toBe(CLI_AREA);
    expect(stderr()).toContain(`add idea → creates in area ${CLI_AREA}`);
  });

  it('--workspace overrides the area directory and records no area', async () => {
    process.chdir(cliDir);

    await ideaAddCommand({ json: true, content: 'Belongs to everyone.', workspace: true });

    expect(process.exitCode).toBeUndefined();
    expect(json().data.area).toBeNull();
    expect(json().data.area_id).toBeNull();
    expect(stderr()).toContain('add idea → creates in workspace my-orbit');
    expect(stderr()).not.toContain(`creates in area ${CLI_AREA}`);
  });

  it('--area files into the named area from the workspace root', async () => {
    process.chdir(repo);

    await ideaAddCommand({ json: true, content: 'For the app.', area: APP_AREA });

    expect(process.exitCode).toBeUndefined();
    expect(json().data.area?.slug).toBe(APP_AREA);
    expect(stderr()).toContain(`add idea → creates in area ${APP_AREA}`);
  });

  it('rejects --workspace together with --area and writes nothing', async () => {
    process.chdir(cliDir);

    await ideaAddCommand({
      json: false,
      content: 'Contradiction.',
      workspace: true,
      area: APP_AREA,
    });

    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain('VALIDATION_ERROR');
    expect(stderr()).toContain('--workspace and --area contradict each other');
    // Nothing was announced and nothing was created — the guard runs before any write.
    expect(stderr()).not.toContain('add idea →');
    const store = new LocalStore(join(repo, '.orbitmap'));
    expect(await store.listEntities('idea')).toEqual([]);
  });
});

// ── Cloud mode: the request, against the golden bodies ──────────────────────

describe('idea add — cloud mode sends scope explicitly (goldens 10.6.0)', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  /** The last request `fetch` received, as method + parsed body + headers. */
  function lastRequest(): { body: Record<string, unknown>; headers: Record<string, string> } {
    const calls = fetchSpy.mock.calls;
    expect(calls.length, 'no request was sent').toBeGreaterThan(0);
    const init = calls[calls.length - 1]![1] as RequestInit;
    return {
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
      headers: (init.headers ?? {}) as Record<string, string>,
    };
  }

  function respondWith(golden: string): void {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(loadGolden(golden)), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as never;
  }

  beforeEach(() => {
    // A plain directory: cloud mode, no workspace marker, no project config.
    const plain = join(root, 'plain');
    mkdirSync(plain, { recursive: true });
    process.chdir(plain);
    process.env['ORBITMAP_API_KEY'] = 'test-key';
    process.env['ORBITMAP_API_URL'] = 'https://test.orbitmap.ai/api/agent';
  });

  it('sends scope=area when an area resolves, and names it on the success line', async () => {
    respondWith('idea-create');

    await ideaAddCommand({ json: false, content: 'Area idea.', area: 'golden-area' });

    expect(process.exitCode).toBeUndefined();
    const { body, headers } = lastRequest();
    expect(body['scope']).toBe('area');
    expect(body['content']).toBe('Area idea.');
    expect(headers['X-Orbitmap-Area']).toBe('golden-area');
    expect(logs.join('\n')).toContain('in area');
  });

  it('sends scope=workspace when nothing names an area', async () => {
    respondWith('idea-create-workspace');

    await ideaAddCommand({ json: false, content: 'Root idea.' });

    expect(process.exitCode).toBeUndefined();
    const { body, headers } = lastRequest();
    expect(body['scope']).toBe('workspace');
    expect(headers['X-Orbitmap-Area']).toBeUndefined();
    expect(logs.join('\n')).toContain('at workspace level');
    expect(stderr()).toContain('add idea → creates at workspace level (no area)');
  });

  it('--workspace beats the ambient area WITHOUT stripping the area header', async () => {
    // The header is not just the write target: it is also how the server resolves WHICH
    // workspace when no `X-Orbitmap-Workspace` is set. `scope: "workspace"` sits above it in
    // the server's ladder, so the destination is unambiguous while the context survives.
    process.env['ORBITMAP_AREA'] = 'ambient-area';
    respondWith('idea-create-workspace');

    await ideaAddCommand({ json: false, content: 'Workspace idea.', workspace: true });

    expect(process.exitCode).toBeUndefined();
    const { body, headers } = lastRequest();
    expect(body['scope']).toBe('workspace');
    expect(body['area_id']).toBeUndefined(); // scope=workspace + area_id is a 422
    expect(headers['X-Orbitmap-Area']).toBe('ambient-area');
    expect(logs.join('\n')).toContain('at workspace level');
  });

  it('rejects --workspace together with --area before any request', async () => {
    respondWith('idea-create');

    await ideaAddCommand({
      json: true,
      content: 'Contradiction.',
      workspace: true,
      area: 'golden-area',
    });

    expect(process.exitCode).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(stderr()).toContain('VALIDATION_ERROR');
  });
});

// ── Commander wiring: `--workspace` through the REAL binary ─────────────────

/**
 * `--workspace` is the one part of this feature that direct calls to `ideaAddCommand`
 * cannot prove. Commander gives a PARENT's option precedence anywhere in argv, so the
 * program-level `--workspace [path]` — not the flag declared on `idea add` — is what
 * actually parses the token. Were that argument required, `orbitmap idea add "x"
 * --workspace` would die with `option '--workspace <path>' argument missing`, and every
 * in-process test would still pass.
 *
 * So this section spawns `dist/index.js` against a loopback stub, and pins both halves:
 * the bare flag means "workspace level" (and must NOT flip the CLI into local mode), while
 * `--workspace <path>` keeps meaning "local workspace directory".
 *
 * Requires a build (`npm run build`, or `npm run verify`) — same precondition as
 * `work-log.test.ts` and `e2e-local-lifecycle.test.ts`.
 */
describe('idea add — Commander wiring (spawned binary)', () => {
  const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist', 'index.js');

  let server: Server;
  let baseUrl: string;
  let received: Array<{ method: string; path: string; body: Record<string, unknown> }>;

  beforeEach(async () => {
    received = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => void chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
        received.push({ method: req.method ?? '', path: req.url ?? '', body });
        res.writeHead(201, { 'content-type': 'application/json' });
        // Answer with the golden the request asked for, so the rendered success line is
        // driven by a real provider body rather than an invented one.
        res.end(
          JSON.stringify(
            loadGolden(body['scope'] === 'workspace' ? 'idea-create-workspace' : 'idea-create'),
          ),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api/agent`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function run(
    args: string[],
    extraEnv: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('ORBITMAP_')) delete env[key];
    }
    env['ORBITMAP_MODE'] = 'cloud';
    env['ORBITMAP_API_KEY'] = 'test-key';
    env['ORBITMAP_API_URL'] = baseUrl;
    env['ORBITMAP_AREA'] = 'orbitmap-cli';
    env['ORBITMAP_YES'] = '1';
    Object.assign(env, extraEnv);

    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        cwd: root,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => void (stdout += String(chunk)));
      child.stderr.on('data', (chunk) => void (stderr += String(chunk)));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
  }

  it('a bare --workspace reaches the command as workspace scope, in cloud mode', async () => {
    const result = await run(['idea', 'add', 'Ship it', '--workspace']);

    expect(result.stderr).not.toContain('argument missing');
    expect(result.code).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: 'POST', path: '/api/agent/ideas' });
    expect(received[0]?.body['scope']).toBe('workspace');
    expect(result.stdout).toContain('at workspace level');
  });

  it('without the flag the ambient area still decides', async () => {
    const result = await run(['idea', 'add', 'Ship it']);

    expect(result.code).toBe(0);
    expect(received[0]?.body['scope']).toBe('area');
  });

  it('--workspace with --area is refused before the request', async () => {
    const result = await run(['idea', 'add', 'Ship it', '--workspace', '--area', 'foo']);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('VALIDATION_ERROR');
    expect(received).toHaveLength(0);
  });

  it('--workspace <path> still means "local workspace directory"', async () => {
    const ws = join(root, 'spawned-ws');
    const store = new LocalStore(join(ws, '.orbitmap'));
    await store.scaffold({
      name: 'Spawned',
      slug: 'spawned',
      area: { name: 'Only Area', slug: 'only-area' },
    });

    const result = await run([
      '--workspace',
      join(ws, '.orbitmap'),
      'idea',
      'add',
      'Local one',
    ]);

    expect(result.code).toBe(0);
    // Local mode: nothing reached the HTTP stub, and the idea is on disk.
    expect(received).toHaveLength(0);
    expect((await store.listEntities('idea')).length).toBe(1);
  });
});
