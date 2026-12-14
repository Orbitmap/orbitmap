/**
 * Local-mode exclusions, asserted rather than skipped.
 *
 * `docs/files-format.md` ("Not in files mode") lists the surfaces local mode
 * deliberately does not implement. The
 * contract requirement is that they fail *predictably*: an `OrbitMapAPIError` with code
 * `NOT_SUPPORTED_IN_LOCAL_MODE`, rendered by the existing error printer, exit code 1 —
 * never a crash, never a silent success, never a network call.
 *
 * Orbit LIST/SHOW/ITEMS are covered command-level in `commands.test.ts` (same case
 * table as the cloud run). This file covers the remaining excluded surfaces: the
 * document sharing/visibility commands (doc-patch is supported) and the presigned-upload adapter
 * methods, which have no golden fixture of their own to parametrise.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  applyLocalEnv,
  clearLocalEnv,
  createLocalWorkspace,
  destroyLocalWorkspace,
  type LocalWorkspace,
} from './local-harness.js';
import { docImportCommand } from '../../src/commands/doc-import.js';
import {
  docShareCommand,
  docUnshareCommand,
  docVisibilityCommand,
} from '../../src/commands/doc-share.js';
import { OrbitMapAPIError } from '../../src/errors.js';

let workspace: LocalWorkspace;
let out: string[];
let err: string[];

beforeEach(async () => {
  workspace = await createLocalWorkspace();
  applyLocalEnv(workspace);
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('network access attempted while running in local mode');
  });
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  clearLocalEnv();
  process.exitCode = undefined;
  await destroyLocalWorkspace(workspace);
});

function assertNotSupported(): void {
  expect(err.join('\n')).toContain('NOT_SUPPORTED_IN_LOCAL_MODE');
  expect(err.join('\n')).toContain('files mode');
  expect(process.exitCode).toBe(1);
  expect(out).toEqual([]);
}

describe('document commands unsupported in local mode', () => {
  it('doc-share reports NOT_SUPPORTED_IN_LOCAL_MODE', async () => {
    await docShareCommand('some-doc', 'other-area', { json: false });
    assertNotSupported();
  });

  it('doc-unshare reports NOT_SUPPORTED_IN_LOCAL_MODE', async () => {
    await docUnshareCommand('some-doc', 'other-area', { json: false });
    assertNotSupported();
  });

  it('doc-visibility reports NOT_SUPPORTED_IN_LOCAL_MODE', async () => {
    await docVisibilityCommand('some-doc', 'other-area', {
      json: false,
      agents: 'local-agent',
    });
    assertNotSupported();
  });

  /**
   * The document-scope flags follow the same rule as every other cloud-only surface: refused,
   * never quietly ignored. A local workspace keeps documents in one flat set with no
   * document→area pivot, so there is no scope to declare — accepting `--scope workspace`
   * and writing an ordinary document would tell the caller something untrue about where
   * their document landed. `doc-unshare` is cloud-only in its entirety, so its
   * confirmation flag inherits the refusal.
   */
  it('doc-import --scope reports NOT_SUPPORTED_IN_LOCAL_MODE', async () => {
    const file = join(workspace.root, 'scoped.md');
    writeFileSync(file, '# Scoped\n');

    await docImportCommand('Scoped', {
      json: false,
      type: 'spec',
      file,
      scope: 'workspace',
    });
    assertNotSupported();
  });

  it('doc-import without --scope still works locally', async () => {
    const file = join(workspace.root, 'plain.md');
    writeFileSync(file, '# Plain\n');

    await docImportCommand('Plain', { json: false, type: 'spec', file });

    expect(process.exitCode).toBeUndefined();
    expect(out.join('\n')).toContain('Document imported');
  });

  it('doc-unshare --confirm-workspace-scope reports NOT_SUPPORTED_IN_LOCAL_MODE', async () => {
    await docUnshareCommand('some-doc', 'other-area', {
      json: false,
      confirmWorkspaceScope: true,
    });
    assertNotSupported();
  });

  it('renders the standard error envelope in --json mode', async () => {
    await docShareCommand('some-doc', 'other-area', { json: true });
    expect(process.exitCode).toBe(1);
    // stderr is not a pure-JSON channel: `[orbitmap] ...` notices (the
    // deprecated-global-area warning and the write-target echo) are
    // written there regardless of --json. The error envelope is the non-prefixed part.
    const envelope = err.filter((line) => !line.startsWith('[orbitmap] ')).join('\n');
    const body = JSON.parse(envelope) as {
      error: { code: string; message: string; status: number };
    };
    expect(body.error.code).toBe('NOT_SUPPORTED_IN_LOCAL_MODE');
    expect(typeof body.error.message).toBe('string');
    expect(typeof body.error.status).toBe('number');
  });
});

describe('presigned upload surface unsupported in local mode', () => {
  const calls: Array<[string, () => Promise<unknown>]> = [
    [
      'requestUploadUrl',
      () => workspace.adapter.requestUploadUrl({ title: 'T', type: 'spec' }),
    ],
    ['confirmUpload', () => workspace.adapter.confirmUpload('upload-1')],
    [
      'requestUpdateUploadUrl',
      () => workspace.adapter.requestUpdateUploadUrl('some-doc'),
    ],
    [
      'confirmUpdateUpload',
      () => workspace.adapter.confirmUpdateUpload('some-doc', 'upload-1'),
    ],
    [
      'uploadToPresignedUrl',
      () => workspace.adapter.uploadToPresignedUrl('https://x/y', 'file.md'),
    ],
  ];

  it.each(calls)('%s throws NOT_SUPPORTED_IN_LOCAL_MODE', async (_name, call) => {
    await expect(call()).rejects.toMatchObject({
      name: 'OrbitMapAPIError',
      code: 'NOT_SUPPORTED_IN_LOCAL_MODE',
    });
  });

  /**
   * `presignedImport` / `presignedUpdate` are the upload *negotiation* step, not a user
   * surface: `doc-import` / `doc-update` call them first and fall back to the plain
   * import/update path when they return `null` — which is exactly what CloudAdapter
   * returns when the server declines the endpoint. Local mode therefore DECLINES rather
   * than throwing, so those two commands keep working locally.
   */
  it('declines presigned negotiation with null so doc-import/doc-update fall back', async () => {
    await expect(
      workspace.adapter.presignedImport('file.md', { title: 'T', type: 'spec' }),
    ).resolves.toBeNull();
    await expect(
      workspace.adapter.presignedUpdate('some-doc', 'file.md'),
    ).resolves.toBeNull();
  });

  it('uses the shared error class so printError needs no local branch', async () => {
    await expect(workspace.adapter.listOrbits()).rejects.toBeInstanceOf(OrbitMapAPIError);
  });
});
