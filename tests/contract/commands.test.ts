/**
 * Behavioural consumer contract, run against BOTH adapters.
 *
 * Each case is declared once and executed twice:
 *
 * - **cloud** — exactly as before: `globalThis.fetch` is mocked to return one golden
 *   body and the REAL command function parses it end to end (createAdapter → request →
 *   render), with no network and no credentials. `--json` still asserts byte equality
 *   with the golden envelope.
 * - **local** — the same command function runs against a `LocalAdapter` on a throwaway
 *   tmpdir workspace seeded (through the adapter's own write surface) with that
 *   golden's domain values. `fetch` is stubbed to throw, so a mis-resolved adapter can
 *   never reach the network. `--json` compares the two envelopes through the value
 *   normaliser in `normalise.ts`: key sets, nesting, enums, nullability, counts and
 *   `display_number` prefixes must match; uuids, timestamps, entity numbers and
 *   identity strings are collapsed to tokens on both sides. The local envelope must
 *   also satisfy every `FIELD_CONTRACTS` path pinned for that fixture.
 *
 * Cases that local mode does not implement (orbits, document
 * sharing / visibility, presigned uploads) are NOT skipped — they are asserted to fail
 * with `NOT_SUPPORTED_IN_LOCAL_MODE` through the normal error printer.
 *
 * Fixtures are never edited; every local-vs-cloud difference is declared as a
 * `Divergence` with a reason.
 */
import { describe, it, expect, vi, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fieldContractsFor } from './field-contracts.js';
import { loadGolden, resolvePath } from './fixtures.js';
import {
  applyLocalEnv,
  clearLocalEnv,
  createLocalWorkspace,
  destroyLocalWorkspace,
  seedAreasList,
  seedContext,
  seedDocumentShow,
  seedDocumentsList,
  seedIdeasList,
  seedIntentShow,
  seedIntentSlim,
  seedIntentsList,
  seedIssuesList,
  seedMissionShow,
  seedMissionsList,
  seedTaskShow,
  seedTasksList,
  seedVibeShow,
  seedVibesList,
  type LocalWorkspace,
  type SeedRefs,
  type Seeder,
} from './local-harness.js';
import { contractShape, type Divergence } from './normalise.js';
import { contextCommand } from '../../src/commands/context.js';
import { tasksCommand } from '../../src/commands/tasks.js';
import { taskCommand } from '../../src/commands/task.js';
import { docsCommand } from '../../src/commands/docs.js';
import { docCommand } from '../../src/commands/doc.js';
import { issueListCommand } from '../../src/commands/issues.js';
import { ideaListCommand } from '../../src/commands/ideas.js';
import { vibeListCommand, vibeShowCommand } from '../../src/commands/vibes.js';
import { areasCommand } from '../../src/commands/areas.js';
import {
  intentListCommand,
  intentShowCommand,
} from '../../src/commands/intent.js';
import {
  missionListCommand,
  missionShowCommand,
} from '../../src/commands/mission.js';
import {
  orbitListCommand,
  orbitShowCommand,
  orbitItemsCommand,
} from '../../src/commands/orbit.js';
import { LOCAL_AGENT_NAME } from '../../src/adapters/local/identity.js';

type AdapterKind = 'cloud' | 'local';

let out: string[];
let err: string[];

/** Throwaway `~/.orbitmap` for the whole file — nothing is written into it, but pointing
 *  at it guarantees the real one is neither read nor migrated. */
const configHome = mkdtempSync(join(tmpdir(), 'orbitmap-contract-home-'));
const savedConfigHome = process.env.ORBITMAP_CONFIG_HOME;
const savedXdg = process.env.XDG_CONFIG_HOME;

afterAll(() => {
  if (savedConfigHome === undefined) delete process.env.ORBITMAP_CONFIG_HOME;
  else process.env.ORBITMAP_CONFIG_HOME = savedConfigHome;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  rmSync(configHome, { recursive: true, force: true });
});

beforeEach(() => {
  // The REAL `createAdapter` runs here, so the REAL `loadConfig()` does too. Point the
  // OrbitMap home at a throwaway directory first: without it this suite reads (and, for a
  // pre-ADR-0002 file, rewrites) the developer's own `~/.orbitmap/config.json`, and a
  // global `mode: "local"` sitting there would silently reroute every cloud case.
  process.env.ORBITMAP_CONFIG_HOME = configHome;
  delete process.env.XDG_CONFIG_HOME;

  // Drive the REAL auth layer offline via env vars (resolveAuth prefers them
  // over the config file). No network — fetch is mocked per test. Mirrors how
  // the commands resolve credentials in CI.
  process.env.ORBITMAP_API_KEY = 'test-key';
  process.env.ORBITMAP_API_URL = 'https://test.orbitmap.ai/api/agent';
  process.env.ORBITMAP_AREA = 'test-area';
  clearLocalEnv();
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  clearLocalEnv();
  process.exitCode = undefined;
});

function respondWith(golden: string): void {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(loadGolden(golden)), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
}

/** Local mode must never touch the network — any call is a hard failure. */
function forbidNetwork(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('network access attempted while running in local mode');
  });
}

/** A command parsed the response if it produced output and never hit the error path. */
function assertClean(): void {
  expect(err, `command routed to error path: ${err.join(' | ')}`).toEqual([]);
  expect(process.exitCode ?? 0).toBe(0);
  expect(out.length).toBeGreaterThan(0);
}

/** An unsupported local surface must fail loudly with the documented code. */
function assertNotSupported(): void {
  expect(err.join('\n')).toContain('NOT_SUPPORTED_IN_LOCAL_MODE');
  expect(process.exitCode).toBe(1);
}

// ---------------------------------------------------------------------------
// Case table
// ---------------------------------------------------------------------------

interface ContractCase {
  name: string;
  fixture: string;
  /** Seeds the local workspace with the fixture's domain values. */
  seed?: Seeder;
  /** Runs the real command. `refs` carries ids produced by the seeder (local only). */
  run: (json: boolean, refs: SeedRefs) => Promise<void>;
  /** Substrings both adapters must render in table mode. */
  text?: string[];
  /** Substrings only the cloud golden can produce (server-side identity). */
  cloudText?: string[];
  /** Substrings only local mode can produce (the implicit local agent). */
  localText?: string[];
  /** Local mode does not implement this surface (docs/files-format.md, "Not in files mode"). */
  unsupportedLocally?: boolean;
  /** Declared local-vs-cloud field differences — dropped from both sides. */
  divergences?: Divergence[];
  /** List paths compared order-insensitively (equal timestamps make order arbitrary). */
  unordered?: string[];
  /**
   * Top-level `--json` keys the *command layer* adds on top of the adapter envelope
   * (locally resolved context, not server data). Dropped before both the cloud
   * byte-equality check and the local shape comparison — the golden describes the API
   * response, and these fields never come from it.
   */
  cliFields?: string[];
}

/** Remove {@link ContractCase.cliFields} from a parsed `--json` payload. */
function stripCliFields(value: unknown, fields?: string[]): unknown {
  if (!fields || fields.length === 0) return value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const out = { ...(value as Record<string, unknown>) };
  for (const field of fields) delete out[field];
  return out;
}

const CASES: ContractCase[] = [
  {
    name: 'context renders the agent + area',
    fixture: 'context',
    seed: seedContext,
    run: (json) => contextCommand({ json }),
    // The identity blocks, a document with its `when_to_use`, and the closing
    // `meta.more` pointer line (API 10.0.0).
    text: ['Golden Test Area', 'Architecture Overview', 'intent show IN-x'],
    cloudText: ['GoldenAgent'],
    localText: [LOCAL_AGENT_NAME],
    // Locally resolved context — never part of the API envelope.
    cliFields: ['workspace', 'areas_map', 'resolved_area', 'area_source', 'mode', 'cwd'],
    divergences: [
      {
        path: 'instructions',
        reason:
          'the server composes the `first_intent` nudge for a workspace with no missions ' +
          'and no intents; the local adapter never does (cloud-only business logic).',
      },
      {
        path: 'data.documents[].scope',
        reason:
          'local documents are always workspace-scoped so `scope` is ' +
          '`workspace`, where the cloud golden carries a document shared to one area ' +
          '(`area`).',
      },
    ],
  },
  {
    name: 'tasks renders the list + count',
    fixture: 'tasks-list',
    seed: seedTasksList,
    run: (json) => tasksCommand({ json }),
    text: ['Tasks (2)', 'Alpha Task'],
    unordered: ['data'],
  },
  {
    name: 'task renders the detail',
    fixture: 'task-show',
    seed: seedTaskShow,
    // A UUID routes to getTask (not the by-number endpoint); fetch is mocked anyway.
    run: (json, refs) =>
      taskCommand(refs.taskId ?? '11111111-1111-4111-8111-111111111111', { json }),
    text: ['Contract Test Task', 'Golden Test Area'],
  },
  {
    name: 'docs renders the document list',
    fixture: 'documents-list',
    seed: seedDocumentsList,
    run: (json) => docsCommand({ json }),
    text: ['API Reference'],
    divergences: [
      {
        path: 'data[].status',
        reason:
          'local imports always start as `draft` — there is no publish ' +
          'workflow in local mode, the cloud golden shows `published`.',
      },
      {
        path: 'data[]._workspace',
        reason:
          'documentListItem in src/adapters/local/entities/documents.ts reports every ' +
          'local document as workspace-scoped; the cloud golden carries an ' +
          'area-scoped document, so the flag is false there.',
      },
      // The whole area dimension is absent locally, for one reason: a local document
      // belongs to the WORKSPACE, never to an area. So the rows carry no area, and
      // the 9.0.0 `meta` reports the dimension as inapplicable (`areas: null`,
      // `per_area: []`) exactly as it does for intents and missions — rather than
      // inventing an owning area to match the provider's.
      {
        path: 'data[].area_id',
        reason: 'local documents are workspace-scoped — they have no owning area.',
      },
      {
        path: 'data[].area',
        reason: 'companion of `area_id`: no owning area to describe.',
      },
      {
        path: 'meta.per_area',
        reason:
          'no per-area split exists for a listing whose rows are all workspace-level; ' +
          'local mode answers `[]`, as it does for intents and missions.',
      },
      {
        path: 'meta.applied_filters.areas',
        reason:
          'companion of `per_area`: `null` means "this list has no area dimension", ' +
          'which is the truth locally, where the provider narrows by area.',
      },
    ],
  },
  {
    name: 'doc renders the TOC view',
    fixture: 'document-show',
    seed: seedDocumentShow,
    run: (json, refs) => docCommand(refs.slug ?? 'architecture-guide', { json }),
    text: ['Architecture Guide'],
    divergences: [
      {
        path: 'data.status',
        reason: 'local imports start as `draft`; the golden is `published`.',
      },
      {
        path: 'data.areas',
        reason:
          'local relations are area SLUGS, never uuids, and the seeded ' +
          'workspace has one area where the golden has two.',
      },
    ],
  },
  {
    name: 'issues renders the issue list',
    fixture: 'issues-list',
    seed: seedIssuesList,
    run: (json) => issueListCommand({ json }),
    text: ['Issues (2)'],
    unordered: ['data'],
  },
  {
    name: 'ideas renders the idea list',
    fixture: 'ideas-list',
    seed: seedIdeasList,
    run: (json) => ideaListCommand({ json }),
    text: ['Alpha Idea'],
  },
  {
    name: 'vibes renders the vibe list',
    fixture: 'vibes-list',
    seed: seedVibesList,
    run: (json) => vibeListCommand({ json }),
    text: ['Alpha Vibe'],
  },
  {
    // The author arrives as an object ({type, id, name}); the text view must print its name,
    // never `[object Object]`.
    name: 'vibe show renders the detail with the author name',
    fixture: 'vibe-show',
    seed: seedVibeShow,
    run: (json, refs) => vibeShowCommand(refs.number ?? 'VB-abcdef', { json }),
    text: ['Detailed Vibe', 'A vibe with full detail for contract testing.'],
    cloudText: ['Author: GoldenAgent'],
    localText: [`Author: ${LOCAL_AGENT_NAME}`],
  },
  {
    name: 'areas renders the area list',
    fixture: 'areas-list',
    seed: seedAreasList,
    run: (json) => areasCommand({ json }),
    text: ['Golden Test Area', 'Golden Test Workspace'],
  },
  {
    name: 'intents renders the list',
    fixture: 'intents-list',
    seed: seedIntentsList,
    run: (json) => intentListCommand({ json }),
    text: ['Alpha Intent'],
  },
  {
    name: 'intent show renders the detail',
    fixture: 'intent-show',
    seed: seedIntentShow,
    run: (json, refs) => intentShowCommand(refs.number ?? 'IN-abcdef', { json }),
    text: [
      'Detailed Intent',
      'Full design detail for contract testing.',
      'Full plan detail for contract testing.',
    ],
    // API 10.9.0: the golden's `outcome` field is now an accepted
    // outcomes list (was a plain sentence) — cloud-only because `local-harness.ts`
    // seeds `seedIntentShow` with the historical plain-sentence outcome, which local
    // mode has no reason to rewrite in the new grammar just to match this golden.
    cloudText: [
      'Outcomes: 2 accepted 2026-09-09 · 2 verified · 0 dropped',
      'A user can see the change described here.',
    ],
    divergences: [
      {
        path: 'data.outcomes_summary',
        reason:
          'the local seed keeps the historical plain-sentence outcome, which is no outcomes ' +
          'list, so its digest is null (the computed digest: local-content-roundtrip.test.ts).',
      },
    ],
  },
  {
    name: 'intent show --slim renders the freshness probe',
    fixture: 'intent-slim',
    seed: seedIntentSlim,
    run: (json, refs) => intentShowCommand(refs.number ?? 'IN-abcdef', { json, slim: true }),
    text: [
      'Slim Intent',
      'Slim outcome TL;DR.',
      'Slim design detail for contract testing.',
      'Slim plan detail for contract testing.',
      'Tasks: none',
      'Freshness: updated',
    ],
    divergences: [
      {
        path: 'data.task_counts',
        reason:
          'the WIRE carries a status→count map serializing as a JSON OBJECT even ' +
          'when empty ({} — the server casts it to an object), and ' +
          'the LocalAdapter emits exactly that; but the provider\'s golden ' +
          'normalization pipeline (assoc json round-trip) collapses the empty map ' +
          'to [], so the golden cannot be compared shape-for-shape here.',
      },
    ],
  },
  {
    name: 'missions renders the list',
    fixture: 'missions-list',
    seed: seedMissionsList,
    run: (json) => missionListCommand({ json }),
    text: ['Alpha Mission'],
  },
  {
    name: 'mission show renders the detail',
    fixture: 'mission-show',
    seed: seedMissionShow,
    run: (json, refs) => missionShowCommand(refs.number ?? 'MS-abcdef', { json }),
    text: ['Detailed Mission', 'Deliver the detailed outcome.'],
    divergences: [
      {
        path: 'data.items',
        reason:
          'local `mission show` aggregates its membership inline; the ' +
          'cloud golden carries no `items` block.',
      },
      {
        path: 'data.items_count',
        reason: 'companion of the local-only `items` block.',
      },
    ],
  },
  {
    name: 'orbit list renders the list',
    fixture: 'orbits-list',
    run: (json) => orbitListCommand({ json }),
    text: ['Alpha Orbit'],
    unsupportedLocally: true,
  },
  {
    name: 'orbit show renders the detail',
    fixture: 'orbit-show',
    run: (json) => orbitShowCommand('detail-orbit', { json }),
    text: ['Detail Orbit', 'Golden Test Area'],
    unsupportedLocally: true,
  },
  {
    name: 'orbit items renders the flat shape',
    fixture: 'orbit-items',
    run: (json) => orbitItemsCommand('items-orbit', { json }),
    text: ['Items Orbit', 'Orbit Task'],
    unsupportedLocally: true,
  },
];

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

/** Prepare the backend for one case and run the command. */
async function exercise(
  contractCase: ContractCase,
  adapter: AdapterKind,
  json: boolean,
): Promise<{ workspace?: LocalWorkspace }> {
  if (adapter === 'cloud') {
    respondWith(contractCase.fixture);
    await contractCase.run(json, {});
    return {};
  }

  const workspace = await createLocalWorkspace();
  applyLocalEnv(workspace);
  forbidNetwork();
  const refs = contractCase.seed ? await contractCase.seed(workspace) : {};
  await contractCase.run(json, refs);
  return { workspace };
}

describe.each<AdapterKind>(['cloud', 'local'])(
  'commands parse goldens (%s adapter, table mode)',
  (adapter) => {
    it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_name, contractCase) => {
      const { workspace } = await exercise(contractCase, adapter, false);
      try {
        if (adapter === 'local' && contractCase.unsupportedLocally) {
          assertNotSupported();
          return;
        }

        assertClean();
        const rendered = out.join('\n');
        for (const text of contractCase.text ?? []) expect(rendered).toContain(text);
        const extra =
          adapter === 'cloud' ? contractCase.cloudText : contractCase.localText;
        for (const text of extra ?? []) expect(rendered).toContain(text);
      } finally {
        if (workspace) await destroyLocalWorkspace(workspace);
      }
    });
  },
);

describe.each<AdapterKind>(['cloud', 'local'])(
  'commands parse goldens (%s adapter, --json mode)',
  (adapter) => {
    it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_name, contractCase) => {
      const { workspace } = await exercise(contractCase, adapter, true);
      try {
        if (adapter === 'local' && contractCase.unsupportedLocally) {
          assertNotSupported();
          return;
        }

        assertClean();
        const golden = loadGolden(contractCase.fixture);
        const actual = stripCliFields(
          JSON.parse(out.join('\n')) as unknown,
          contractCase.cliFields,
        );

        if (adapter === 'cloud') {
          // The cloud client is a pass-through: byte-identical envelope.
          expect(actual).toEqual(golden);
          return;
        }

        const options = {
          divergences: contractCase.divergences,
          unordered: contractCase.unordered,
        };
        expect(contractShape(actual, options)).toEqual(contractShape(golden, options));

        // …and every field the command layer reads must exist locally too.
        for (const [, path, readBy] of fieldContractsFor(contractCase.fixture)) {
          try {
            resolvePath(actual, path);
          } catch (error) {
            expect.fail(
              `Local contract break: ${readBy} reads ${path} but the LocalAdapter ` +
                `envelope for ${contractCase.fixture} lacks it ` +
                `(${(error as Error).message}).`,
            );
          }
        }
      } finally {
        if (workspace) await destroyLocalWorkspace(workspace);
      }
    });
  },
);
