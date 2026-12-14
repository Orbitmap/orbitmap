/**
 * Files mode keeps a lock file and rewrites files in place, which a sync service (iCloud,
 * Dropbox, OneDrive…) or a network share can turn into conflicting copies. `init` warns —
 * it never refuses — when the workspace directory looks like one of those. Detection is a
 * conservative guess from the path alone; nothing touches the filesystem.
 */

/** Which kind of location a path looks like, or `undefined` for an ordinary local folder. */
export function detectSyncedFolder(
  path: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  // UNC (`\\server\share`, `\\?\UNC\…`) — checked before separators are normalised.
  if (/^\\\\[^\\]/.test(path)) return 'a network share';

  const normalised = normalise(path);
  const segments = normalised.split('/').filter(Boolean);

  if (segments.includes('mobile documents')) return 'iCloud Drive';

  const cloudStorage = segments.indexOf('cloudstorage');
  if (cloudStorage !== -1) {
    const provider = segments[cloudStorage + 1] ?? '';
    if (provider.startsWith('dropbox')) return 'Dropbox';
    if (provider.startsWith('onedrive')) return 'OneDrive';
    if (provider.startsWith('googledrive')) return 'Google Drive';
    return 'a cloud storage provider';
  }

  for (const name of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const root = env[name] ? normalise(env[name]!).replace(/\/+$/, '') : '';
    if (root && (normalised === root || normalised.startsWith(`${root}/`))) return 'OneDrive';
  }
  if (segments.some((segment) => /^onedrive( .*)?$/.test(segment))) return 'OneDrive';

  if (segments.some((segment) => /^dropbox( \(.*\))?$/.test(segment))) return 'Dropbox';

  return undefined;
}

/** The one-line `init` warning for `path`, or `undefined` when it looks like a plain local folder. */
export function syncedFolderWarning(
  path: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const service = detectSyncedFolder(path, env);
  if (!service) return undefined;
  const what =
    service === 'a network share'
      ? 'This folder looks like a network share.'
      : `This folder looks synced by ${service}.`;
  return (
    `${what} Files mode keeps a lock and rewrites files in place; a sync service or network ` +
    'share can create conflicting copies. A local folder outside sync is safer.'
  );
}

function normalise(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase();
}
