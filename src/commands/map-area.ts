import { existsSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { createAdapter } from '../adapters/factory.js';
import { saveProjectConfig, type OrbitMapConfig } from '../config.js';
import { formatOutput, printError, printSuccess } from '../output.js';
import { CONFIG_FILENAME, ORBITMAP_DIR } from '../paths.js';
import { normalizeAreaPathKey, readProjectConfigFile } from '../project-config.js';

/**
 * `orbitmap map-area <slug> <dir>` — attach an area that already exists on the server to a
 * local directory, without the `orbitmap init` prompts.
 *
 * Exists for the one case `init` cannot serve unattended: a server-created area with no
 * checkout on disk yet (the onboarding demo), created by an agent that must not
 * be handling the user's API key — `init` prompts for one unless `--key`/`--token` is
 * passed (`init.ts:887`, `nonInteractive = !!apiKeyInput`). This command never prompts.
 *
 * Writes exactly the two files `init`'s `writeCloudLayout` writes for a directory it has
 * matched to an area (`init.ts:880` schema-v2 comment, `init.ts:1585`): the `areas` entry in
 * the workspace-root `.orbitmap/config.json` and the per-directory marker
 * `<dir>/.orbitmap/config.json` `{"area": "<slug>"}`. `writeCloudLayout` itself is not
 * exported and is entangled with `init`'s interactive planning (out-of-tree `link.json`
 * merging, workspace back-pointers, `--global`, gitignore) — reusing it as-is would mean
 * dragging that whole machinery in for two file writes, so this is a **minimal writer**
 * built from the same lower-level, already-exported helpers `writeCloudLayout` itself calls
 * (`saveProjectConfig`, `normalizeAreaPathKey`, `readProjectConfigFile`). The FORMAT matches
 * `init` byte-for-byte; only the surrounding orchestration differs.
 *
 * The workspace root is `process.cwd()` — this command is meant to run from a workspace
 * root (see the command's `--help`), the same place `init` is run from. A `dir`
 * that resolves outside that root's tree cannot be expressed as an `areas` map key
 * (`normalizeAreaPathKey` rejects `..`/absolute keys — see `project-config.ts`) and is
 * refused rather than silently mishandled; `init`'s own out-of-tree case additionally
 * touches `link.json`, which is outside this command's scope.
 */

interface AreaItem {
  id: string;
  name: string;
  slug: string;
}

interface AreasResponse {
  data: AreaItem[];
}

interface MapAreaOptions {
  json: boolean;
  area?: string;
}

interface MapAreaResult {
  area: string;
  dir: string;
  root: string;
  already_mapped: boolean;
}

export async function mapAreaCommand(
  slug: string,
  dir: string,
  options: MapAreaOptions,
): Promise<void> {
  try {
    const client = await createAdapter(options.area);

    const areas = (await client.getAreas()) as AreasResponse;
    const matched = areas.data.find((a) => a.slug === slug);
    if (!matched) {
      const known = areas.data.map((a) => a.slug).filter(Boolean);
      throw new Error(
        known.length > 0
          ? `No area with slug "${slug}". Areas visible to this key: ${known.join(', ')}.`
          : `No area with slug "${slug}", and no areas are visible to this key.`,
      );
    }

    const absDir = resolve(dir);
    if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
      throw new Error(`Directory does not exist: ${dir}`);
    }

    const root = resolve(process.cwd());
    const isRoot = absDir === root;
    const key = normalizeAreaPathKey(relative(root, absDir) || '.');
    if (key === undefined) {
      throw new Error(
        `${dir} is outside the current directory (${root}) — run \`orbitmap map-area\` ` +
          'from the workspace root.',
      );
    }

    const rootConfigFile = join(root, ORBITMAP_DIR, CONFIG_FILENAME);
    const rootConfig = readProjectConfigFile(rootConfigFile);
    const fromAreasMap = rootConfig?.areas?.[key];
    // The root itself carries no marker (its own `areas["."]` entry already says what it
    // is); everything else is a marker file, which — if present — is what an older `area`
    // field on the root config would also be, so the same check covers both.
    const markerFile = join(absDir, ORBITMAP_DIR, CONFIG_FILENAME);
    const fromMarker = isRoot ? rootConfig?.area : readProjectConfigFile(markerFile)?.area;

    const conflict = [fromAreasMap, fromMarker].find((existing) => existing && existing !== slug);
    if (conflict) {
      throw new Error(
        `${dir} is already mapped to area "${conflict}", not "${slug}". Unmap it before ` +
          'mapping it to a different area.',
      );
    }

    const alreadyMapped = fromAreasMap === slug || fromMarker === slug;

    const areasMap: Record<string, string> = { ...(rootConfig?.areas ?? {}), [key]: slug };
    const patch: OrbitMapConfig = { areas: areasMap };
    await saveProjectConfig(patch, root);

    if (!isRoot) {
      await saveProjectConfig({ area: slug }, absDir);
    }

    const result: MapAreaResult = { area: slug, dir: absDir, root, already_mapped: alreadyMapped };

    if (options.json) {
      console.log(formatOutput({ data: result }, true));
      return;
    }

    const relDir = relative(root, absDir) || '.';
    printSuccess(
      alreadyMapped
        ? `${relDir} is already mapped to area ${slug} — nothing to do.`
        : `Mapped ${relDir} to area ${slug}.`,
      false,
    );
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
