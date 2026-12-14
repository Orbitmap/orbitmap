/**
 * Local-mode harness for the consumer contract suite.
 *
 * Gives every contract case a throwaway workspace on disk, seeded through the REAL
 * `LocalAdapter` write surface (never by hand-writing files) with the same domain
 * values the matching golden fixture carries. The command under test then runs
 * unchanged: `createAdapter()` resolves `ORBITMAP_MODE=local` +
 * `ORBITMAP_WORKSPACE=<tmpdir>` and hands it a LocalAdapter instead of the
 * mocked-fetch CloudAdapter.
 *
 * Guarantees:
 * - the real `~/.orbitmap` is never read for anything behavioural and never written:
 *   mode, workspace and area all come from env vars, which outrank the config file;
 * - no network: the test file installs a fetch spy that throws, so a mis-resolved
 *   adapter fails loudly instead of silently reaching the API;
 * - each case gets its own tmpdir, so counters always start at 1 and one case's
 *   entities can never leak into another's envelope.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LocalAdapter } from '../../src/adapters/local/adapter.js';
import type { WorkspaceIdentity } from '../../src/adapters/local/identity.js';
import { LocalStore } from '../../src/adapters/local/store.js';

/** Mirrors the workspace/area the goldens were captured against. */
export const GOLDEN_WORKSPACE_NAME = 'Golden Test Workspace';
export const GOLDEN_WORKSPACE_SLUG = 'golden-test-workspace';
export const GOLDEN_AREA_NAME = 'Golden Test Area';
export const GOLDEN_AREA_SLUG = 'golden-test-area';
export const GOLDEN_AREA_DESCRIPTION = 'An area for golden snapshot contract tests.';

export interface LocalWorkspace {
  /** Temp root that must be removed after the case. */
  root: string;
  /** The workspace directory itself (`<root>/workspace`). */
  path: string;
  area: string;
  store: LocalStore;
  /** Adapter used for SEEDING only; the command builds its own via the factory. */
  adapter: LocalAdapter;
}

/** Values a seeder hands back to the case (uuids the command needs as arguments). */
export type SeedRefs = Record<string, string>;

export type Seeder = (workspace: LocalWorkspace) => Promise<SeedRefs>;

interface Envelope<T = Record<string, unknown>> {
  data: T;
  meta?: Record<string, unknown>;
}

/** Scaffold a fresh workspace and point the env at it. */
export async function createLocalWorkspace(options: { identity?: WorkspaceIdentity } = {}): Promise<LocalWorkspace> {
  const root = await mkdtemp(join(tmpdir(), 'orbitmap-contract-'));
  const path = join(root, 'workspace');
  const store = new LocalStore(path);

  await store.scaffold({
    name: GOLDEN_WORKSPACE_NAME,
    slug: GOLDEN_WORKSPACE_SLUG,
    area: {
      name: GOLDEN_AREA_NAME,
      slug: GOLDEN_AREA_SLUG,
      description: GOLDEN_AREA_DESCRIPTION,
    },
  });

  return {
    root,
    path,
    area: GOLDEN_AREA_SLUG,
    store,
    adapter: new LocalAdapter({ workspacePath: path, area: GOLDEN_AREA_SLUG, ...(options.identity ? { identity: options.identity } : {}) }),
  };
}

export async function destroyLocalWorkspace(workspace: LocalWorkspace): Promise<void> {
  await rm(workspace.root, { recursive: true, force: true });
}

/**
 * Env vars that route `createAdapter()` at the tmpdir workspace. The cloud credentials
 * are removed so a mode-resolution regression surfaces as a hard "missing API key"
 * failure rather than a silent cloud call.
 */
export function applyLocalEnv(workspace: LocalWorkspace): void {
  process.env.ORBITMAP_MODE = 'local';
  process.env.ORBITMAP_WORKSPACE = workspace.path;
  process.env.ORBITMAP_AREA = workspace.area;
  delete process.env.ORBITMAP_API_KEY;
  delete process.env.ORBITMAP_API_URL;
}

export function clearLocalEnv(): void {
  delete process.env.ORBITMAP_MODE;
  delete process.env.ORBITMAP_WORKSPACE;
}

// ---------------------------------------------------------------------------
// Seeders — one per golden fixture, carrying that fixture's domain values
// ---------------------------------------------------------------------------

function data<T = Record<string, unknown>>(envelope: unknown): T {
  return (envelope as Envelope<T>).data;
}

/** `context` — one workspace document, no tasks (the golden has `tasks: []`). */
export const seedContext: Seeder = async (workspace) => {
  await workspace.adapter.importDocument({
    title: 'Architecture Overview',
    type: 'architecture',
    context: 'System architecture reference document.',
    content: 'Body without headings.',
  });
  return {};
};

/** `tasks-list` — Alpha (todo/high) + Beta (in_progress/medium). */
export const seedTasksList: Seeder = async (workspace) => {
  const alpha = data(
    await workspace.adapter.createTask({ title: 'Alpha Task', priority: 'high' }),
  );
  const beta = data(
    await workspace.adapter.createTask({ title: 'Beta Task', priority: 'medium' }),
  );
  await workspace.adapter.updateTaskStatus(beta.task_id as string, 'in_progress');

  return {
    alphaId: alpha.task_id as string,
    betaId: beta.task_id as string,
  };
};

/** `task-show` — the single detailed task the golden describes. */
export const seedTaskShow: Seeder = async (workspace) => {
  const task = data(
    await workspace.adapter.createTask({
      title: 'Contract Test Task',
      description: 'A task used for contract testing.',
      priority: 'medium',
    }),
  );
  return {
    taskId: task.task_id as string,
    displayNumber: task.display_number as string,
  };
};

/** `documents-list` — one API-reference document. */
export const seedDocumentsList: Seeder = async (workspace) => {
  const doc = data(
    await workspace.adapter.importDocument({
      title: 'API Reference',
      type: 'api',
      context: 'Complete API reference documentation.',
      content: 'Body without headings.',
    }),
  );
  return { slug: doc.slug as string };
};

/** `document-show` — one architecture guide, no `##` headings (empty TOC). */
export const seedDocumentShow: Seeder = async (workspace) => {
  const doc = data(
    await workspace.adapter.importDocument({
      title: 'Architecture Guide',
      type: 'architecture',
      context: 'System architecture guide for contributors.',
      content: 'Body without headings.',
    }),
  );
  return { slug: doc.slug as string };
};

/** `issues-list` — Alpha (open/high) + Beta (investigating/medium). */
export const seedIssuesList: Seeder = async (workspace) => {
  await workspace.adapter.registerIssue({
    title: 'Alpha Issue',
    description: 'First issue for contract testing.',
    severity: 'high',
  });
  const beta = data(
    await workspace.adapter.registerIssue({
      title: 'Beta Issue',
      description: 'Second issue for contract testing.',
      severity: 'medium',
    }),
  );
  await workspace.adapter.updateIssueStatus(beta.display_number as string, {
    status: 'investigating',
  });
  return {};
};

/** `ideas-list` — one pending idea. */
export const seedIdeasList: Seeder = async (workspace) => {
  await workspace.adapter.createIdea({
    title: 'Alpha Idea',
    content: 'First idea for contract testing.',
    priority: 'medium',
  });
  return {};
};

/** `vibes-list` — one note vibe. */
export const seedVibesList: Seeder = async (workspace) => {
  await workspace.adapter.logVibe({
    title: 'Alpha Vibe',
    content: 'First vibe for contract testing.',
    type: 'note',
  });
  return {};
};

/** `vibe-show` — one decision vibe; hands back its display number for `vibe show`. */
export const seedVibeShow: Seeder = async (workspace) => {
  const vibe = data<{ display_number: string }>(
    await workspace.adapter.logVibe({
      title: 'Detailed Vibe',
      content: 'A vibe with full detail for contract testing.',
      type: 'decision',
    }),
  );
  return { number: vibe.display_number };
};

/** `areas-list` — the scaffold already provides the golden area. */
export const seedAreasList: Seeder = async () => ({});

/** `intents-list` — one intent in `design`. */
export const seedIntentsList: Seeder = async (workspace) => {
  await workspace.adapter.createIntent({
    name: 'Alpha Intent',
    outcome: 'First intent for contract testing.',
    design: 'Design notes for the first intent in contract testing.',
    plan: 'Plan notes for the first intent in contract testing.',
    status: 'design',
  });
  return {};
};

/** `intent-show` — one intent in `build`. */
export const seedIntentShow: Seeder = async (workspace) => {
  const intent = data(
    await workspace.adapter.createIntent({
      name: 'Detailed Intent',
      outcome: 'An intent with full detail for contract testing.',
      design: 'Full design detail for contract testing.',
      plan: 'Full plan detail for contract testing.',
      status: 'build',
    }),
  );
  return { number: intent.display_number as string };
};

/**
 * `intent-slim` — the 10.1.0 freshness-probe golden: one intent in `build` whose
 * outcome carries an explicit `---`-rule TL;DR ("Slim outcome TL;DR.") and whose
 * design/plan are single short paragraphs (best-effort TL;DRs).
 */
export const seedIntentSlim: Seeder = async (workspace) => {
  const intent = data(
    await workspace.adapter.createIntent({
      name: 'Slim Intent',
      outcome: 'Slim outcome TL;DR.\n---\nFull outcome body.',
      design: 'Slim design detail for contract testing.',
      plan: 'Slim plan detail for contract testing.',
      status: 'build',
    }),
  );
  return { number: intent.display_number as string };
};

/** `missions-list` — one mission in `new`. */
export const seedMissionsList: Seeder = async (workspace) => {
  await workspace.adapter.createMission({
    name: 'Alpha Mission',
    description: 'First mission for contract testing.',
    outcome: 'Ship the first milestone.',
  });
  return {};
};

/** `mission-show` — one mission in `new`, with no linked items. */
export const seedMissionShow: Seeder = async (workspace) => {
  const mission = data(
    await workspace.adapter.createMission({
      name: 'Detailed Mission',
      description: 'A mission with full detail for contract testing.',
      outcome: 'Deliver the detailed outcome.',
    }),
  );
  return { number: mission.display_number as string };
};
