import { createClient } from './cloud.js';
import { createPostgresStore, describePostgresSession, registerPostgresSession } from '../postgres-config.js';
import { resolveWorkspaceContext } from '../workspace-resolve.js';
import { LocalAdapter } from './local/adapter.js';
import type { WorkspaceAdapter } from './types.js';

/**
 * Resolves the workspace adapter for the current invocation.
 *
 * Signature-compatible with the former `createClient(area?)`. The resolved mode
 * (ADR 0002: `--workspace` → `ORBITMAP_MODE` → nearest `.orbitmap/config.json` that
 * sets `mode` → local marker found by walking up from cwd → global config `mode`,
 * defaulting to `'cloud'`) decides the backend: `local` returns a {@link LocalAdapter} over
 * the resolved workspace directory, `postgres` one over a `PgStore` on the team database
 * (ADR 0005), anything else the cloud adapter.
 *
 * Both branches consume the *same* resolved context — in particular the same `area`. The
 * cloud branch must not let `resolveAuth` re-run a shorter ladder of its own: two ladders
 * disagree about `.orbitmap/link.json`.
 *
 * The cloud branch also carries `context.workspace` (schema v2), so an invocation with
 * `scope: 'workspace'` — no area anywhere — still reaches the API with a context.
 */
export async function createAdapter(
  explicitArea?: string,
): Promise<WorkspaceAdapter> {
  const context = await resolveWorkspaceContext({ area: explicitArea });

  if (context.mode === 'local' && context.workspacePath) {
    return new LocalAdapter({
      workspacePath: context.workspacePath,
      area: context.area,
      areaSource: context.areaSource,
      // The explicit `--area` / `ORBITMAP_AREA` refs, kept apart from the context area for
      // the same reason the cloud branch keeps them apart: they are the list FILTER, while
      // `context.area` is the write target and single-read context (API 9.0.0).
      areas: context.areas,
    });
  }

  if (context.mode === 'postgres') {
    // The area comes from the same ladder as every other mode (`resolveArea`, already run above);
    // the store connects lazily on the first adapter call, and loads `pg` only then.
    const { store, database } = await createPostgresStore({ config: context.config });
    const adapter = new LocalAdapter({
      workspacePath: '',
      store,
      area: context.area,
      areaSource: context.areaSource,
      areas: context.areas,
      describe: () => {
        const { workspace, database: db, person } = describePostgresSession(store, database);
        return { workspace, database: db, person };
      },
    });
    registerPostgresSession(adapter, { store, database });
    return adapter;
  }

  return createClient(explicitArea, {
    area: context.area,
    // The explicit `--area` / `ORBITMAP_AREA` refs, kept apart from the context area: they
    // are the `area_id` list filter (API 9.0.0), while `context.area` is the header.
    areas: context.areas,
    workspace: context.workspace,
    // The slug-shaped binding this tree still runs on, when the ladder found one in a
    // config file — the cloud adapter rewrites it into the id shape after its first
    // successful response. Undefined for `--workspace-id`/`ORBITMAP_WORKSPACE_ID`
    // and for a config that already binds by id, so there is nothing to migrate.
    ...(context.workspaceLegacy &&
    context.workspace &&
    (context.workspaceSource === 'project-config' || context.workspaceSource === 'config')
      ? {
          binding: {
            ref: context.workspace,
            source: context.workspaceSource,
            ...(context.workspaceFile ? { file: context.workspaceFile } : {}),
          },
        }
      : {}),
    config: context.config,
  });
}
