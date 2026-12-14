/**
 * The files workspace a folder belongs to. `init` reads it on every path: local files keep it,
 * Postgres offers to move it, the cloud says that it cannot be moved.
 */
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

import { resolveProjectConfigField } from './project-config.js';
import { ORBITMAP_DIR, WORKSPACE_FILE, findLinkFile, findWorkspaceDir, isWithin, resolveAreaFromCwd } from './workspace-resolve.js';

export interface ExistingFilesWorkspace {
  /** Absolute path of the workspace root (the directory holding `workspace.yml`). */
  dir: string;
  /** The project folder: the one whose `.orbitmap/` holds the workspace or, when that lies elsewhere, the link to it. */
  root: string;
  name?: string;
  /** `workspace_id` of `workspace.yml`: the same in every clone of the project. */
  workspaceId?: string;
  /** The area this folder is there. */
  area?: string;
}

/**
 * The files workspace this folder belongs to by its own files, and the area it is there. The
 * environment (`ORBITMAP_WORKSPACE`, `ORBITMAP_AREA`) is left out: it describes a shell, and what is
 * found here may be written into the folder.
 */
export function existingFilesWorkspace(cwd: string): ExistingFilesWorkspace | undefined {
  const found = findLinkFile(cwd);
  const linked = found?.link.workspace;
  const dir = linked ? resolve(dirname(found.file), linked) : findWorkspaceDir(cwd);
  if (!dir) return undefined;
  const foundIn = found && linked ? dirname(dirname(found.file)) : dirname(dir);
  // A subfolder may link to the workspace of its own project.
  const root = basename(dir) === ORBITMAP_DIR && isWithin(dirname(dir), cwd) ? dirname(dir) : foundIn;
  // A project that declares another mode, below somebody's files workspace (a personal one in the
  // home directory, say), does not belong to it.
  const mode = resolveProjectConfigField('mode', cwd);
  const declaredIn = mode && mode.value !== 'local' ? dirname(dirname(mode.file)) : undefined;
  if (declaredIn && isWithin(foundIn, declaredIn) && !isWithin(declaredIn, foundIn)) return undefined;
  let header: Record<string, unknown>;
  try {
    header = (parseYaml(readFileSync(join(dir, WORKSPACE_FILE), 'utf-8')) ?? {}) as Record<string, unknown>;
  } catch {
    return undefined; // a link to a directory that is gone: a fresh start
  }
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
  const name = text(header['name']);
  const workspaceId = text(header['workspace_id']);
  const area =
    found?.link.area ??
    resolveProjectConfigField('area', cwd)?.value ??
    resolveAreaFromCwd({ cwd }) ??
    text(header['default_area']);
  return { dir, root, ...(name ? { name } : {}), ...(workspaceId ? { workspaceId } : {}), ...(area ? { area } : {}) };
}
