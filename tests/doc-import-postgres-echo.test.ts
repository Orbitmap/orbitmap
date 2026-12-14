/**
 * `doc-import` echoes what will actually happen. A files workspace has no document -> area link
 * (its adapter says documents are workspace-wide), so its import is workspace-wide; Postgres mode
 * has the link (like cloud), so the import goes to the resolved area — the echo must not say
 * "workspace level".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, loadConfig: vi.fn().mockResolvedValue({}) };
});
vi.mock('../src/adapters/factory.js', () => ({ createAdapter: vi.fn() }));

import { docImportCommand } from '../src/commands/doc-import.js';
import { createAdapter } from '../src/adapters/factory.js';

let tmp: string;
let file: string;
let err: string[];
let savedMode: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  err = [];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  tmp = mkdtempSync(join(tmpdir(), 'orbitmap-doc-import-pg-'));
  file = join(tmp, 'doc.md');
  writeFileSync(file, '# Spec\n\nBody.\n');
  savedMode = process.env['ORBITMAP_MODE'];
  vi.mocked(createAdapter).mockResolvedValue({
    presignedImport: vi.fn().mockResolvedValue({ data: { document_id: 'd1', slug: 'spec', imported: true } }),
  } as never);
});

afterEach(() => {
  if (savedMode === undefined) delete process.env['ORBITMAP_MODE'];
  else process.env['ORBITMAP_MODE'] = savedMode;
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

describe('doc-import echo by mode', () => {
  it.each(['postgres', 'cloud'])('%s mode links to the resolved area and says so', async (mode) => {
    process.env['ORBITMAP_MODE'] = mode;
    await docImportCommand('Spec', { json: false, type: 'spec', file, area: 'web' });
    const text = err.join('\n');
    expect(text).toContain('import document → creates in area web');
    expect(text).not.toContain('workspace level');
    expect(text).not.toContain('creates in workspace');
  });

  it('a storage whose documents are all workspace-wide (files) names the workspace, not an area', async () => {
    vi.mocked(createAdapter).mockResolvedValue({
      documentsAreWorkspaceWide: vi.fn().mockResolvedValue(true),
      presignedImport: vi.fn().mockResolvedValue({ data: { document_id: 'd1', slug: 'spec', imported: true } }),
    } as never);
    await docImportCommand('Spec', { json: false, type: 'spec', file, area: 'web' });
    const text = err.join('\n');
    expect(text).not.toContain('creates in area web');
    expect(text).toMatch(/import document → creates (in workspace|at workspace level)/);
  });

  it('postgres mode with --scope workspace names the workspace, not an area', async () => {
    process.env['ORBITMAP_MODE'] = 'postgres';
    await docImportCommand('Spec', { json: false, type: 'spec', file, area: 'web', scope: 'workspace' });
    const text = err.join('\n');
    expect(text).not.toContain('creates in area web');
    expect(text).toMatch(/import document → creates (in workspace|at workspace level)/);
  });
});
