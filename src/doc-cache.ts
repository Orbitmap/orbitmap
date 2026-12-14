/**
 * The document cache — **one copy of a document per machine, globally**.
 *
 * Where that copy lives is resolved, not assumed:
 *
 * - **cloud mode** — `<project>/.orbitmap/docs/`, where `<project>` is the nearest ancestor
 *   of the current directory that owns an `.orbitmap/` ({@link findProjectOrbitMapDir}).
 * - **local mode** — `<workspace>/docs/`, the workspace's own documents directory. Those
 *   files *are* the documents, so nothing here downloads over them, writes a manifest next
 *   to them or cleans them up; that is what {@link DocCache.managed} distinguishes.
 *
 * For the ordinary in-project local workspace (`<project>/.orbitmap`) the two are literally
 * the same path, which is the point: identical location and identical format in both modes.
 * There are **no per-area subdirectories** — the data model does not record which area a
 * document belongs to, so the directory tree must not pretend it does.
 *
 * Resolving the location, rather than joining `.orbitmap/docs` onto `process.cwd()`, keeps a
 * command run from a subdirectory from growing its own private copy of every document.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import type { WorkspaceAdapter } from './adapters/types.js';
import {
  DOCS_DIR,
  DOC_CACHE_MANIFEST,
  ORBITMAP_DIR,
  findProjectOrbitMapDir,
} from './paths.js';
import {
  LINK_FILE,
  resolveWorkspaceContext,
  type ResolvedWorkspaceContext,
  type ResolveOptions,
} from './workspace-resolve.js';

export interface ManifestEntry {
  doc_id: string;
  version: number;
  downloaded_at: string;
  last_accessed: string;
  size_bytes: number;
  file: string;
}

export type Manifest = Record<string, ManifestEntry>;

interface FileDocResponse {
  data: {
    id: string;
    slug: string;
    title: string;
    version: number;
    download_url?: string;
    content?: string;
    /** Files mode: the workspace file the document was read from. */
    file_path?: string;
  };
}

export interface DownloadResult {
  filePath: string;
  version: number;
  cached: boolean;
  slug: string;
}

const STALE_DAYS = 7;

/** Where the one copy of every document lives for the current invocation. */
export interface DocCache {
  /** Absolute directory holding `<slug>.md`. */
  dir: string;
  /**
   * True when the CLI **owns** this directory as a cache (cloud mode): downloads are written
   * into it, `.manifest.json` tracks them, stale files may be deleted and the directory is
   * gitignored.
   *
   * False in local mode, where the very same directory is the workspace's own `docs/` —
   * domain data, meant to be committed. Every write path below is a no-op then: the document
   * is already there, in the same format, and re-downloading it would replace a file that
   * carries YAML frontmatter with a frontmatter-less copy of its body.
   */
  managed: boolean;
  /** Project root whose `.gitignore` covers {@link DocCache.dir}. Only set when `managed`. */
  gitignoreRoot?: string;
}

/**
 * Resolve the doc cache for this invocation through the ordinary context ladder (so the
 * mode, the workspace directory and every override behave exactly as they do everywhere
 * else). Commands resolve it once and hand it to the functions below.
 */
export async function resolveDocCache(options: ResolveOptions = {}): Promise<DocCache> {
  const context = await resolveWorkspaceContext(options);
  return docCacheFor(context, options.cwd);
}

/** {@link resolveDocCache} for a context that is already resolved. */
export function docCacheFor(
  context: Pick<ResolvedWorkspaceContext, 'mode' | 'workspacePath'>,
  cwd: string = process.cwd(),
): DocCache {
  if (context.mode === 'local' && context.workspacePath) {
    return { dir: join(context.workspacePath, DOCS_DIR), managed: false };
  }

  const start = resolve(cwd);
  const root = findProjectOrbitMapDir(start) ?? start;
  return {
    dir: join(root, ORBITMAP_DIR, DOCS_DIR),
    managed: true,
    gitignoreRoot: root,
  };
}

/** Cached documents this CLI is tracking; always empty for an unmanaged (local) directory. */
export function readManifest(cache: DocCache): Manifest {
  if (!cache.managed) return {};
  const manifestPath = join(cache.dir, DOC_CACHE_MANIFEST);
  if (!existsSync(manifestPath)) return {};
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf-8')) as Manifest;
  } catch {
    return {};
  }
}

/** Persist the manifest; a no-op for an unmanaged (local) directory, which has none. */
export function writeManifest(cache: DocCache, manifest: Manifest): void {
  if (!cache.managed) return;
  const manifestPath = join(cache.dir, DOC_CACHE_MANIFEST);
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
}

/**
 * Entries this cache needs ignored when no more specific list is given: the download cache
 * itself and the local-workspace pointer file. Deliberately **not** a blanket `.orbitmap/`
 * — `<project>/.orbitmap/config.json` (ADR 0002) lives in the same directory and is meant
 * to be committed, so ignoring the whole directory would silently swallow it.
 */
const DEFAULT_GITIGNORE_ENTRIES = [
  `${ORBITMAP_DIR}/${DOCS_DIR}/`,
  `${ORBITMAP_DIR}/${LINK_FILE}`,
];

/**
 * Keep the doc cache out of git, in the `.gitignore` that actually covers it.
 *
 * Two constraints:
 *
 * - the entries are relative to the root of the project the cache belongs to, which need not
 *   be `process.cwd()`, so they must land in that root's `.gitignore` or they ignore nothing;
 * - nothing is written in local mode, where `<workspace>/docs/` is domain data the user is
 *   meant to commit. Ignoring it there would quietly drop the workspace's documents from the
 *   repository, which is the opposite of what local mode is for.
 */
export function ensureDocCacheGitignore(cache: DocCache): string[] {
  if (!cache.managed || !cache.gitignoreRoot) return [];
  return ensureGitignore(DEFAULT_GITIGNORE_ENTRIES, cache.gitignoreRoot);
}

/**
 * Append any of `entries` missing from `<cwd>/.gitignore` (creating the file if needed) and
 * return the entries actually written.
 *
 * Idempotent — entries already present are left alone and nothing is written when there is
 * nothing missing, which is why the return value matters: a caller that announces "added X
 * to .gitignore" would otherwise say so on every re-run.
 */
export function ensureGitignore(
  entries: string[] = DEFAULT_GITIGNORE_ENTRIES,
  cwd: string = process.cwd(),
): string[] {
  const gitignorePath = join(cwd, '.gitignore');
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf-8') : '';
  const existingLines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));

  const missing = entries.filter((entry) => !existingLines.has(entry));
  if (missing.length === 0) return [];

  const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  writeFileSync(gitignorePath, `${existing}${separator}${missing.join('\n')}\n`, 'utf-8');
  return missing;
}

/**
 * Every `.gitignore` line shape that ignores the whole `.orbitmap/` directory — and
 * therefore also hides the new, committable `.orbitmap/config.json` (ADR 0002).
 *
 * git treats a pattern containing no slash (other than a trailing one) as matching at every
 * level, so `**​/.orbitmap/` and `.orbitmap/*` are the same blanket in practice as the plain
 * `.orbitmap/` that CLI versions before ADR 0002 wrote.
 */
const BLANKET_ORBITMAP_PATTERNS = new Set([
  '.orbitmap',
  '.orbitmap/',
  '.orbitmap/*',
  '.orbitmap/**',
  '/.orbitmap',
  '/.orbitmap/',
  '/.orbitmap/*',
  '/.orbitmap/**',
  '**/.orbitmap',
  '**/.orbitmap/',
  '**/.orbitmap/*',
  '**/.orbitmap/**',
]);

/**
 * True when `.gitignore` already has a blanket `.orbitmap/` entry from before ADR 0002.
 * Callers use this to warn instead of silently leaving the project's config untracked.
 *
 * A trailing comment (`.orbitmap/ # doc cache`) and surrounding whitespace are stripped
 * before matching; negations (`!.orbitmap/config.json`) are not — a user who wrote one has
 * already solved the problem this warning is about, so treating the blanket line as
 * shadowing would be a false alarm.
 */
export function gitignoreShadowsProjectConfig(cwd: string = process.cwd()): boolean {
  const gitignorePath = join(cwd, '.gitignore');
  if (!existsSync(gitignorePath)) return false;

  const lines = readFileSync(gitignorePath, 'utf-8').split(/\r?\n/).map(normalizeGitignoreLine);
  if (lines.some((line) => line === '!.orbitmap/config.json' || line === '!/.orbitmap/config.json')) {
    return false;
  }
  return lines.some((line) => BLANKET_ORBITMAP_PATTERNS.has(line));
}

/** Strip a trailing `#` comment and surrounding whitespace from one `.gitignore` line. */
function normalizeGitignoreLine(line: string): string {
  const withoutComment = line.replace(/(?:^|\s)#.*$/, '');
  return withoutComment.trim();
}

export async function downloadDocument(
  client: WorkspaceAdapter,
  idOrSlug: string,
  cache: DocCache,
): Promise<DownloadResult> {
  const response = (await client.getDocument(idOrSlug, 'file')) as FileDocResponse;
  const doc = response.data;
  const slug = doc.slug;

  // Local mode: the workspace file the adapter just read *is* the copy. Nothing to download,
  // nothing to record — and nothing may be written over it (see `DocCache.managed`).
  if (!cache.managed) {
    // The adapter names the file it read; a document's file name may differ from its slug.
    const filePath = doc.file_path ?? join(cache.dir, `${slug}.md`);
    if (!existsSync(filePath)) {
      throw new Error(`Document ${slug} is not stored in this workspace (${filePath}).`);
    }
    return { filePath, version: doc.version, cached: true, slug };
  }

  const manifest = readManifest(cache);
  const existing = manifest[slug];

  // Version match — skip download
  if (existing && existing.version === doc.version) {
    const filePath = join(cache.dir, existing.file);
    if (existsSync(filePath)) {
      existing.last_accessed = new Date().toISOString();
      writeManifest(cache, manifest);
      return { filePath, version: doc.version, cached: true, slug };
    }
  }

  // Need to download
  mkdirSync(cache.dir, { recursive: true });
  ensureDocCacheGitignore(cache);

  const fileName = `${slug}.md`;
  const filePath = join(cache.dir, fileName);

  if (doc.download_url) {
    const res = await fetch(doc.download_url);
    if (!res.ok) {
      throw new Error(`Download failed: HTTP ${res.status}`);
    }
    const content = await res.text();
    writeFileSync(filePath, content, 'utf-8');
  } else if (doc.content !== undefined) {
    // Fallback to inline content
    writeFileSync(filePath, doc.content, 'utf-8');
  } else {
    throw new Error(`API returned neither download_url nor content for ${idOrSlug}`);
  }

  const size = statSync(filePath).size;
  const now = new Date().toISOString();

  manifest[slug] = {
    doc_id: doc.id,
    version: doc.version,
    downloaded_at: now,
    last_accessed: now,
    size_bytes: size,
    file: fileName,
  };
  writeManifest(cache, manifest);

  return { filePath, version: doc.version, cached: false, slug };
}

/**
 * Drop cached documents that are stale *and* no longer offered by the workspace.
 *
 * Never touches an unmanaged (local) directory: those files are the documents themselves,
 * and a `.manifest.json` left behind there by a pre-v2 doc cache would otherwise name them
 * as deletable. (The v1 → v2 migration removes that manifest; this is the second lock.)
 */
export function cleanupCache(
  availableDocSlugs: string[],
  cache: DocCache,
): { removed: string[] } {
  if (!cache.managed) return { removed: [] };

  const manifest = readManifest(cache);
  const slugSet = new Set(availableDocSlugs);
  const now = Date.now();
  const staleMs = STALE_DAYS * 24 * 60 * 60 * 1000;
  const removed: string[] = [];

  for (const [slug, entry] of Object.entries(manifest)) {
    if (slugSet.has(slug)) continue;

    const lastAccessed = new Date(entry.last_accessed).getTime();
    if (now - lastAccessed <= staleMs) continue;

    // Stale and not in available docs — remove
    const filePath = join(cache.dir, entry.file);
    try {
      if (existsSync(filePath)) unlinkSync(filePath);
    } catch {
      // ignore file deletion errors
    }
    delete manifest[slug];
    removed.push(slug);
  }

  if (removed.length > 0) {
    writeManifest(cache, manifest);
  }

  return { removed };
}
