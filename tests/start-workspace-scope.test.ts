/**
 * Cloud mode at the workspace root: a project directory that resolves a *workspace* and no
 * area (workspace `mcp-test`, one area `website`, command run from the root), against a
 * mocked `fetch`. The ladder `planWork` climbs is in `start-pick.test.ts`.
 *
 * 1. `orbitmap start` with nothing startable must not fall back to the area-scoped
 *    `POST /tasks/start`, which can only answer 400 when no area was resolved.
 * 2. An `AREA_CONTEXT_REQUIRED` raised by the *server* must be re-worded with the same
 *    workspace-aware advice the CLI attaches to the one it raises itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startCommand } from '../src/commands/start.js';
import { tasksCommand } from '../src/commands/tasks.js';

const ENV_KEYS = [
  'ORBITMAP_MODE',
  'ORBITMAP_WORKSPACE',
  'ORBITMAP_WORKSPACE_ID',
  'ORBITMAP_AREA',
  'ORBITMAP_AGENT',
  'ORBITMAP_API_KEY',
  'ORBITMAP_API_URL',
  'ORBITMAP_CONFIG_HOME',
  'XDG_CONFIG_HOME',
  'ORBITMAP_YES',
] as const;

const AREA = 'website';
const WORKSPACE = 'mcp-test';
const API = 'https://app.invalid/api/agent';

let root: string;
let repo: string;
let savedEnv: Record<string, string | undefined>;
let originalCwd: string;
let logs: string[];
let errors: string[];
let requests: string[];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The server's own AREA_CONTEXT_REQUIRED, copied from a live response. */
const SERVER_AREA_ERROR = {
  error: {
    code: 'AREA_CONTEXT_REQUIRED',
    message:
      'Area context is ambiguous. Agent belongs to multiple areas. Pass area_id parameter ' +
      'or set the X-Orbitmap-Area header. Call GET /api/agent/areas to list available areas.',
    status: 400,
  },
};

beforeEach(() => {
  originalCwd = process.cwd();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbitmap-start-')));
  repo = join(root, 'repo');
  mkdirSync(join(repo, 'site'), { recursive: true });

  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const configHome = join(root, 'home');
  mkdirSync(configHome, { recursive: true });
  writeFileSync(join(configHome, 'config.json'), '{}', 'utf-8');
  process.env['ORBITMAP_CONFIG_HOME'] = configHome;
  process.env['ORBITMAP_API_KEY'] = 'test-key';
  process.env['ORBITMAP_API_URL'] = API;

  // Cloud project: a workspace identity plus the directory map, no `area` anywhere — so the
  // repo root resolves a workspace and no area, while `site/` would resolve `website`.
  mkdirSync(join(repo, '.orbitmap'), { recursive: true });
  writeFileSync(
    join(repo, '.orbitmap', 'config.json'),
    JSON.stringify({ mode: 'cloud', workspace: WORKSPACE, areas: { site: AREA } }),
    'utf-8',
  );

  logs = [];
  errors = [];
  requests = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });
  process.exitCode = undefined;
  process.chdir(repo);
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

describe('orbitmap start at the workspace root with nothing to start', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        requests.push(`${init?.method ?? 'GET'} ${url.replace(API, '')}`);

        if (url.includes('/tasks?') || url.endsWith('/tasks')) {
          // The live workspace-scoped listing: legitimately empty (its tasks are subtasks,
          // which `GET /agent/tasks` filters out).
          return json({
            data: [],
            meta: { count: 0, scope: 'workspace', workspace: { slug: WORKSPACE } },
          });
        }
        if (url.includes('/context')) {
          return json({
            data: {
              agent: { id: 'a-1', name: 'Agent', slug: 'agent' },
              area: null,
              areas: [{ id: 'ar-1', slug: AREA, name: 'Website', role: 'member' }],
              missions: [],
              intents: [],
              tasks: [],
              documents: [],
            },
          });
        }
        return json(SERVER_AREA_ERROR, 400);
      },
    );
  });

  it('says where it looked instead of firing an area-scoped start', async () => {
    await startCommand(undefined, { json: false });

    expect(errors.filter((line) => line.startsWith('Error'))).toEqual([]);
    expect(process.exitCode).toBeUndefined();

    const rendered = logs.join('\n');
    expect(rendered).toContain(`No startable work in workspace \`${WORKSPACE}\``);
    expect(rendered).toContain(`Areas searched: ${AREA}`);
    expect(rendered).toContain('orbitmap tasks');

    // Never the area-scoped auto-pick, which can only answer 400 here.
    expect(requests.some((request) => request.startsWith('POST'))).toBe(false);
    expect(requests.some((request) => request.includes('/tasks/start'))).toBe(false);
  });

  it('--json reports the same thing machine-readably', async () => {
    await startCommand(undefined, { json: true });

    const payload = JSON.parse(logs.join('\n')) as {
      data: null;
      meta: { message: string; scope: string; workspace: string; areas_searched: string[] };
    };
    expect(payload.data).toBeNull();
    expect(payload.meta.scope).toBe('workspace');
    expect(payload.meta.workspace).toBe(WORKSPACE);
    expect(payload.meta.areas_searched).toEqual([AREA]);
    expect(requests.some((request) => request.startsWith('POST'))).toBe(false);
  });
});

describe('a server-sent AREA_CONTEXT_REQUIRED', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(SERVER_AREA_ERROR, 400));
  });

  it('is re-worded with the areas of the current workspace, keeping the API text', async () => {
    await tasksCommand({ json: false });

    const rendered = errors.join('\n');
    expect(rendered).toContain('AREA_CONTEXT_REQUIRED');
    expect(rendered).toContain(`Areas of this workspace: ${AREA}`);
    expect(rendered).toContain('--area <slug>');
    expect(rendered).toContain('`orbitmap tasks` with no area');
    // The server's own sentence survives, marked as such rather than passed off as ours.
    expect(rendered).toContain('The API added: Area context is ambiguous.');
    // …and the directory to cd into is listed.
    expect(rendered).toContain(join(repo, 'site'));
    expect(process.exitCode).toBe(1);
  });

  it('keeps the machine-readable details in --json mode', async () => {
    await tasksCommand({ json: true });

    const body = JSON.parse(errors.join('\n')) as {
      error: {
        code: string;
        message: string;
        details?: {
          mapped_directories?: Array<{ area: string; dir: string }>;
          sent_context?: Record<string, string>;
        };
      };
    };
    expect(body.error.code).toBe('AREA_CONTEXT_REQUIRED');
    expect(body.error.message).toContain(`Areas of this workspace: ${AREA}`);
    expect(body.error.details?.mapped_directories).toEqual([
      { area: AREA, dir: join(repo, 'site') },
    ]);
    expect(body.error.details?.sent_context).toEqual({ 'X-Orbitmap-Workspace': WORKSPACE });
  });
});
