/**
 * Shared runtime context for the LocalAdapter.
 *
 * Every local entity module receives a {@link LocalContext} as its first argument:
 * the file store, the resolved workspace directory, the parsed `workspace.yml` and the
 * resolved area slug. The context is built once per adapter instance, so a command pays
 * for at most one `workspace.yml` read.
 *
 * This module also owns the *implicit identities* of local mode (there is exactly one
 * user, `me`, and one agent, `local-agent`) and the two error
 * helpers every module shares.
 */

import { randomUUID } from 'node:crypto';

import { OrbitMapAPIError } from '../../errors.js';
import { requireArea, type AreaSource } from '../../workspace-resolve.js';
import {
  LocalStore,
  fileSafeSlug,
  isWindowsReservedName,
  type LocalStoreOptions,
} from './store.js';
import { filesIdentity, type WorkspaceIdentity } from './identity.js';
import type { WorkspaceStore } from './workspace-store.js';
import type { AreaFile, WorkspaceFile } from './types.js';

// ── Error codes ─────────────────────────────────────────────────────────────

/** The feature exists in cloud mode but is out of scope for local mode. */
export const NOT_SUPPORTED_IN_LOCAL_MODE = 'NOT_SUPPORTED_IN_LOCAL_MODE';

// ── Implicit identities ─────────────────────────────────────────────────────

// The files-mode identity constants live in `identity.ts`; entity code reads `ctx.identity`.

/** Role every implicit member carries in the members envelope. */
export const LOCAL_MEMBER_ROLE = 'member';

// ── The context ─────────────────────────────────────────────────────────────

/** Everything a local entity module needs to serve one adapter call. */
export interface LocalContext {
  /** The store the workspace lives in — files or Postgres; no paths cross it. */
  store: WorkspaceStore;
  /** Parsed `workspace.yml` as it was when the adapter was created. */
  workspace: WorkspaceFile;
  /** Who is acting and who else exists — loaded once per adapter (see `identity.ts`). */
  identity: WorkspaceIdentity;
  /**
   * Resolved area slug, or `undefined` when no area could be resolved.
   * Auto-selected when the workspace contains exactly one area.
   *
   * This is the CONTEXT area: where a write lands and where a single-entity read is looked
   * up. It deliberately does NOT narrow a list (API 9.0.0) — see
   * {@link LocalContext.areaFilter}.
   */
  areaSlug?: string;
  /**
   * The areas the caller EXPLICITLY named (`--area a,b`, `ORBITMAP_AREA=a,b`) — the list
   * filter, resolved by the one area ladder in `workspace-resolve.ts` and handed down by
   * `createAdapter`. Empty means "every area of this workspace": a directory-derived area
   * must never shrink a listing.
   */
  areaFilter?: string[];
}

export interface CreateLocalContextOptions {
  /** Absolute (or cwd-relative) workspace directory. */
  workspacePath: string;
  /** Area slug resolved by `workspace-resolve.ts`, when one was found. */
  area?: string;
  /**
   * Which rung produced {@link CreateLocalContextOptions.area}. Omitted (or anything
   * other than `'config'`) is treated as an explicit request.
   */
  areaSource?: AreaSource;
  /** Store tuning (lock retries) — mainly for tests. */
  storeOptions?: LocalStoreOptions;
  /** Pre-built store; when given, `workspacePath` is ignored. */
  store?: WorkspaceStore;
  /** Explicitly named area refs — the LIST FILTER, never the context area. */
  areaFilter?: string[];
  /** Who is acting; defaults to the files-mode identity. A Postgres store (or a test) supplies its own. */
  identity?: WorkspaceIdentity;
}

/**
 * Build the context: opens the store, reads `workspace.yml` (failing with
 * `WORKSPACE_NOT_FOUND` when the directory is not a workspace) and applies the rungs of
 * area resolution that need the workspace on disk.
 *
 * The full ladder, first match wins:
 * `--area` → `ORBITMAP_AREA` → `link.json.area` → nearest `.orbitmap/config.json` `area`
 * (ADR 0002) → **`workspace.yml` `default_area`** → global config `area` (deprecated) →
 * single-area auto-select → `AREA_CONTEXT_REQUIRED`.
 *
 * The first four rungs arrive here already resolved (as `area` + `areaSource`); this
 * function owns the last three. Two rules make the ordering safe:
 *
 * - **The workspace outranks the machine.** `default_area` is what this workspace knows
 *   about itself, so it wins over the global config's `area`, which may well belong to an
 *   unrelated (cloud) project on the same machine.
 * - **Legacy leniency.** When the slug came from the weakest rung (global config) and no
 *   such area exists here, we fall through instead of failing: a workspace created before
 *   `default_area` existed still resolves to its single area, or reports
 *   `AREA_CONTEXT_REQUIRED` listing what it does have. An area named *explicitly*
 *   (`--area`, `ORBITMAP_AREA`, `link.json`, `default_area`) is never silently swapped —
 *   it stays and the usual `NOT_FOUND` is raised downstream.
 */
export async function createLocalContext(
  options: CreateLocalContextOptions,
): Promise<LocalContext> {
  const store =
    options.store ?? new LocalStore(options.workspacePath, options.storeOptions);

  // Throws `WORKSPACE_NOT_FOUND` when there is no workspace; migrates an older one forward.
  const workspace = await store.open();

  // Area resolution reads the store: a database store only answers inside a transaction. An area
  // named outright (flag, env, link, project config) needs no read: skip the transaction, which on a
  // database is two network round trips for nothing.
  const needsStore =
    options.area === undefined || options.areaSource === 'config' || isWindowsReservedName(options.area);
  const areaSlug = !needsStore ? options.area : await store.transaction('read', async () => {
    let areaSlug = options.area;
    const fromGlobalConfig = areaSlug !== undefined && options.areaSource === 'config';

    if (areaSlug === undefined || fromGlobalConfig) {
      const declared =
        typeof workspace.default_area === 'string' ? workspace.default_area.trim() : '';

      if (declared) {
        areaSlug = declared;
      } else if (fromGlobalConfig && !(await store.tryReadArea(areaSlug!))) {
        areaSlug = undefined;
      }
    }

    // `--area con` finds the `con-area` an area named `con` was created as (Windows device name).
    if (areaSlug && isWindowsReservedName(areaSlug) && !(await store.tryReadArea(areaSlug))) {
      const safe = fileSafeSlug(areaSlug, 'area');
      if (await store.tryReadArea(safe)) areaSlug = safe;
    }

    if (!areaSlug) {
      const areas = await store.listAreas();
      if (areas.length === 1) areaSlug = areas[0]!.slug;
    }
    return areaSlug;
  });

  return {
    store,
    workspace,
    identity: options.identity ?? (store as WorkspaceStore).identity ?? filesIdentity(),
    areaSlug,
    areaFilter: options.areaFilter ?? [],
  };
}

// ── Area helpers ────────────────────────────────────────────────────────────

/** Every area slug in the workspace, ordered. */
async function listAreaSlugs(ctx: LocalContext): Promise<string[]> {
  return (await ctx.store.listAreas()).map((area) => area.slug);
}

/**
 * The resolved area slug, or `AREA_CONTEXT_REQUIRED` when none could be resolved.
 * The available slugs are surfaced in the error details.
 */
export async function requireAreaSlug(ctx: LocalContext): Promise<string> {
  if (ctx.areaSlug) return ctx.areaSlug;
  return requireArea(undefined, await listAreaSlugs(ctx));
}

/** The resolved area's `area.yml`; throws when no area is resolved or it is missing. */
export async function requireAreaFile(ctx: LocalContext): Promise<AreaFile> {
  return ctx.store.readArea(await requireAreaSlug(ctx));
}

/**
 * Resolve an area reference that may be a slug **or** an area uuid (commands resolve
 * slugs to uuids before calling `members`/`overview`). Falls back to the context area.
 */
export async function resolveAreaRef(
  ctx: LocalContext,
  ref?: string,
): Promise<AreaFile> {
  if (!ref) return requireAreaFile(ctx);

  const bySlug = await ctx.store.findAreaBySlug(ref);
  if (bySlug) return bySlug;

  const areas = await ctx.store.listAreas();
  const byId = areas.find((area) => area.area_id === ref);
  if (byId) return byId;

  const bySafeSlug = await ctx.store.findAreaBySlug(fileSafeSlug(ref, 'area'));
  if (bySafeSlug) return bySafeSlug;

  throw new OrbitMapAPIError(
    `Area \`${ref}\` was not found in this workspace.`,
    'NOT_FOUND',
    404,
    { available_areas: areas.map((area) => area.slug) },
  );
}

// ── Errors ──────────────────────────────────────────────────────────────────

/**
 * The refusal of a feature this mode does not have. `feature` names the command surface in the
 * singular, e.g. `Document visibility (...)`; `hint` says what to do instead; `mode` is the actual
 * mode's name; `needs` is where the feature exists.
 */
export function notSupported(
  feature: string,
  hint?: string,
  mode = 'files',
  needs = 'an OrbitMap cloud workspace',
): OrbitMapAPIError {
  return new OrbitMapAPIError(
    `${feature} is not available in ${mode} mode — it needs ${needs}.` +
      (hint ? ` ${hint}` : ''),
    NOT_SUPPORTED_IN_LOCAL_MODE,
    400,
  );
}

/** Where documents can be linked to areas: every mode but files. */
export const DOCUMENT_AREAS_NEED = 'a workspace on your own Postgres or in the OrbitMap cloud';

/**
 * Orbits are left out of files mode by design (a solo workspace groups work across areas
 * with an intent), so the refusal points there instead of promising them later.
 */
export function orbitsNotSupported(
  feature = 'Grouping into orbits (`orbit` commands)',
  mode = 'files',
): OrbitMapAPIError {
  return notSupported(
    feature,
    `${mode.charAt(0).toUpperCase()}${mode.slice(1)} mode has no orbits: to group work across ` +
      'areas, use an intent (`orbitmap intent create <title> --areas <slug>,<slug>`).',
    mode,
  );
}

/** The mode name a store's refusals use (`files` unless the store says otherwise). */
export function modeNameOf(store: WorkspaceStore | undefined): string {
  return store?.modeName ?? 'files';
}

// ── Misc ────────────────────────────────────────────────────────────────────

/** Fresh uuid for a newly created record (`id` is a generated UUIDv4). */
export function newId(): string {
  return randomUUID();
}
