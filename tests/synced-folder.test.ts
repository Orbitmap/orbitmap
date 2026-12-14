import { describe, expect, it } from 'vitest';

import { detectSyncedFolder, syncedFolderWarning } from '../src/synced-folder.js';

describe('detectSyncedFolder', () => {
  it.each([
    ['/Users/me/Library/Mobile Documents/com~apple~CloudDocs/notes', 'iCloud Drive'],
    ['/Users/me/Library/CloudStorage/Dropbox/work', 'Dropbox'],
    ['/Users/me/Library/CloudStorage/OneDrive-Contoso/work', 'OneDrive'],
    ['/Users/me/Library/CloudStorage/GoogleDrive-me@example.com/My Drive/p', 'Google Drive'],
    ['/Users/me/Library/CloudStorage/Box-Box/p', 'a cloud storage provider'],
    ['C:\\Users\\me\\OneDrive\\Documents\\project', 'OneDrive'],
    ['C:\\Users\\me\\OneDrive - Contoso\\project', 'OneDrive'],
    ['/home/me/Dropbox/project', 'Dropbox'],
    ['C:\\Users\\me\\Dropbox (Personal)\\project', 'Dropbox'],
    ['\\\\fileserver\\share\\project', 'a network share'],
  ])('flags %s', (path, service) => {
    expect(detectSyncedFolder(path, {})).toBe(service);
  });

  it('flags a path under the OneDrive environment variables', () => {
    const env = { OneDriveCommercial: 'D:\\Work Files\\Contoso' };
    expect(detectSyncedFolder('D:\\Work Files\\Contoso\\proj', env)).toBe('OneDrive');
    expect(detectSyncedFolder('d:\\work files\\contoso', env)).toBe('OneDrive');
    expect(detectSyncedFolder('D:\\Work Files\\ContosoOther\\proj', env)).toBeUndefined();
  });

  it.each([
    '/Users/me/Projects/app',
    '/home/me/dropbox-notes/app',
    '/home/me/onedrive-clone/app',
    '/srv/workspace',
    'C:\\Users\\me\\code\\app',
    '/mnt//share/app',
  ])('leaves %s alone', (path) => {
    expect(detectSyncedFolder(path, {})).toBeUndefined();
  });
});

describe('syncedFolderWarning', () => {
  it('words the warning per service and stays silent for local folders', () => {
    expect(syncedFolderWarning('/Users/me/Library/Mobile Documents/x', {})).toContain(
      'This folder looks synced by iCloud Drive.',
    );
    expect(syncedFolderWarning('\\\\srv\\share', {})).toContain('looks like a network share');
    expect(syncedFolderWarning('/Users/me/app', {})).toBeUndefined();
  });
});
