import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/adapters/cloud.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/adapters/cloud.js')>()),
  createClient: vi.fn(),
}));

import { docPatchCommand } from '../src/commands/doc-patch.js';
import { createClient } from '../src/adapters/cloud.js';
import { OrbitMapAPIError } from '../src/errors.js';

const mockCreateClient = vi.mocked(createClient);

describe('docPatchCommand', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  const baseOpts = { json: false, operations: '[]', baseVersion: '1' };

  it('rejects invalid JSON operations', async () => {
    await docPatchCommand('test-doc', { ...baseOpts, operations: 'not-json' });
    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Invalid --operations JSON'),
    );
  });

  it('rejects non-array operations', async () => {
    await docPatchCommand('test-doc', { ...baseOpts, operations: '{"op":"add"}' });
    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Operations must be a JSON array'),
    );
  });

  it('rejects invalid base-version', async () => {
    await docPatchCommand('test-doc', { ...baseOpts, baseVersion: 'abc' });
    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('--base-version must be a positive integer'),
    );
  });

  it('rejects base-version 0', async () => {
    await docPatchCommand('test-doc', { ...baseOpts, baseVersion: '0' });
    expect(process.exitCode).toBe(1);
  });

  it('shows line count change on success', async () => {
    const mockClient = {
      patchDocument: vi.fn().mockResolvedValue({
        data: {
          document_id: 'doc-1', version: 3, updated: true,
          lines_before: 42, lines_after: 38, warnings: [],
        },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await docPatchCommand('test-doc', {
      ...baseOpts,
      operations: '[{"op":"replace_section","heading":"# Foo","content":"bar"}]',
    });
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('42 → 38 lines'),
    );
  });

  it('displays warnings when present', async () => {
    const mockClient = {
      patchDocument: vi.fn().mockResolvedValue({
        data: {
          document_id: 'doc-1', version: 3, updated: true,
          lines_before: 10, lines_after: 10,
          warnings: ['Range clamped to document bounds'],
        },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await docPatchCommand('test-doc', { ...baseOpts, operations: '[{"op":"append","content":"x"}]' });
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('Warning: Range clamped to document bounds'),
    );
  });

  // doc-patch's own refusal vocabulary, merged over the shared document map. The wire code
  // survives the friendly re-wrap, so a `--json` consumer can still branch on it.
  it.each([
    ['CONTENT_UNAVAILABLE', 503, 'Storage unavailable'],
    ['PATCH_RESULT_EMPTY', 422, 'empty document'],
    ['DOCUMENT_FENCES_IMBALANCED', 422, 'unclosed code fence — patch refused'],
    ['PATCH_RESULT_MALFORMED', 422, 'would leave an unclosed code fence — refused'],
  ])('renders %s with its friendly message and keeps the code', async (code, status, fragment) => {
    const mockClient = {
      patchDocument: vi.fn().mockRejectedValue(new OrbitMapAPIError('server text', code, status)),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await docPatchCommand('test-doc', { ...baseOpts, operations: '[]' });
    expect(process.exitCode).toBe(1);
    const text = consoleErrorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain(fragment);
    expect(text).toContain(code);
  });

  it('outputs JSON on success with --json', async () => {
    const mockClient = {
      patchDocument: vi.fn().mockResolvedValue({
        data: {
          document_id: 'doc-1', version: 2, updated: true,
          lines_before: 10, lines_after: 12, warnings: ['test warning'],
        },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await docPatchCommand('test-doc', {
      json: true, operations: '[]', baseVersion: '1',
    });
    const parsed = JSON.parse(consoleSpy.mock.calls[0]?.[0]);
    expect(parsed.data.lines_before).toBe(10);
    expect(parsed.data.warnings).toEqual(['test warning']);
  });

  it('outputs CONTENT_UNAVAILABLE as JSON with --json', async () => {
    const mockClient = {
      patchDocument: vi.fn().mockRejectedValue(
        new OrbitMapAPIError('Storage error', 'CONTENT_UNAVAILABLE', 503),
      ),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await docPatchCommand('test-doc', {
      json: true, operations: '[]', baseVersion: '1',
    });
    expect(process.exitCode).toBe(1);
    // Not `calls[0]`: the write-target echo precedes it on stderr.
    const envelope = consoleErrorSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => !line.startsWith('[orbitmap] '))
      .join('\n');
    const parsed = JSON.parse(envelope);
    expect(parsed.error.code).toBe('CONTENT_UNAVAILABLE');
  });

  it('passes changelog to API', async () => {
    const mockClient = {
      patchDocument: vi.fn().mockResolvedValue({
        data: { document_id: 'doc-1', version: 2, updated: true },
      }),
    };
    mockCreateClient.mockResolvedValue(mockClient as any);

    await docPatchCommand('test-doc', {
      ...baseOpts,
      operations: '[{"op":"append","content":"x"}]',
      changelog: 'Added section',
    });
    expect(mockClient.patchDocument).toHaveBeenCalledWith(
      'test-doc',
      [{ op: 'append', content: 'x' }],
      1,
      'Added section',
      undefined,
      // `dryRun`, then `context` — both absent here.
      undefined,
    );
  });

  describe('--dry-run', () => {
    const dryRunResponse = {
      data: {
        document_id: 'doc-1',
        version: 21,
        updated: false,
        dry_run: true,
        lines_before: 812,
        lines_after: 830,
        operations: [
          {
            index: 0,
            op: 'replace_section',
            heading: '## Skills',
            matched: true,
            line_start: 240,
            line_end: 297,
            lines_delta: 18,
          },
          {
            index: 1,
            op: 'delete_section',
            heading: '## Gone',
            matched: false,
            line_start: null,
            line_end: null,
            lines_delta: 0,
          },
        ],
        warnings: ['Table of contents shrinks by 30%'],
      },
    };

    const lines = (spy: ReturnType<typeof vi.spyOn>) =>
      spy.mock.calls.map((c) => String(c[0])).join('\n');

    it('passes dryRun through to the adapter', async () => {
      const mockClient = { patchDocument: vi.fn().mockResolvedValue(dryRunResponse) };
      mockCreateClient.mockResolvedValue(mockClient as any);

      await docPatchCommand('test-doc', {
        ...baseOpts,
        operations: '[{"op":"append","content":"x"}]',
        dryRun: true,
      });
      expect(mockClient.patchDocument).toHaveBeenCalledWith(
        'test-doc',
        [{ op: 'append', content: 'x' }],
        1,
        undefined,
        true,
        // `context` — not asked for on this dry run.
        undefined,
      );
    });

    it('renders one line per operation with bounds and delta', async () => {
      const mockClient = { patchDocument: vi.fn().mockResolvedValue(dryRunResponse) };
      mockCreateClient.mockResolvedValue(mockClient as any);

      await docPatchCommand('test-doc', { ...baseOpts, dryRun: true });

      const out = lines(consoleSpy);
      expect(out).toContain('[0] replace_section "## Skills" lines 240–297 (+18 lines)');
      expect(out).toContain('812 → 830 lines');
      // The unchanged version, not a bumped one.
      expect(out).toContain('version 21, unchanged');
    });

    it('marks an operation that matched no heading', async () => {
      const mockClient = { patchDocument: vi.fn().mockResolvedValue(dryRunResponse) };
      mockCreateClient.mockResolvedValue(mockClient as any);

      await docPatchCommand('test-doc', { ...baseOpts, dryRun: true });

      expect(lines(consoleSpy)).toContain('[1] delete_section "## Gone" NOT MATCHED');
    });

    it('prints the warnings and says nothing was written', async () => {
      const mockClient = { patchDocument: vi.fn().mockResolvedValue(dryRunResponse) };
      mockCreateClient.mockResolvedValue(mockClient as any);

      await docPatchCommand('test-doc', { ...baseOpts, dryRun: true });

      const out = lines(consoleSpy);
      expect(out).toContain('Warning: Table of contents shrinks by 30%');
      expect(out).toContain('Nothing was written');
      // Never the applied-patch wording.
      expect(out).not.toContain('patched to version');
    });

    it('passes the dry-run payload through unchanged with --json', async () => {
      const mockClient = { patchDocument: vi.fn().mockResolvedValue(dryRunResponse) };
      mockCreateClient.mockResolvedValue(mockClient as any);

      await docPatchCommand('test-doc', {
        json: true,
        operations: '[]',
        baseVersion: '1',
        dryRun: true,
      });
      const parsed = JSON.parse(consoleSpy.mock.calls[0]?.[0]);
      expect(parsed).toEqual(dryRunResponse);
    });

    it('reports a real write when the server did not honour dry_run', async () => {
      // An older API ignores the flag and writes. Rendering "nothing was written" then
      // would be a lie, so the marker on the RESPONSE decides, not the requested flag.
      const mockClient = {
        patchDocument: vi.fn().mockResolvedValue({
          data: { document_id: 'doc-1', version: 22, updated: true },
        }),
      };
      mockCreateClient.mockResolvedValue(mockClient as any);

      await docPatchCommand('test-doc', { ...baseOpts, dryRun: true });

      const out = lines(consoleSpy);
      expect(out).toContain('patched to version 22');
      expect(out).not.toContain('Nothing was written');
    });
  });
});
