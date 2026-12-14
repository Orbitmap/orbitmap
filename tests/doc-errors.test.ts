/**
 * The document surface's refusal rendering, in one place: every document command routes its
 * errors through `printDocumentError`, so the friendly text for each refusal is proven here
 * once, over the provider's own refusal goldens, instead of once per command.
 *
 * A refusal must name the real cause (a scope or role problem is not a wrong reference), and
 * the `--json` consumer must keep the wire code and status it branches on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadGolden } from './contract/fixtures.js';
import { printDocumentError } from '../src/commands/doc-errors.js';
import { OrbitMapAPIError, type ApiErrorBody } from '../src/errors.js';

let err: string[];

beforeEach(() => {
  err = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
});

afterEach(() => {
  vi.restoreAllMocks();
});

function fromGolden(name: string): OrbitMapAPIError {
  return OrbitMapAPIError.fromResponse(loadGolden(name) as unknown as ApiErrorBody);
}

/** Each refusal golden, and a fragment of the text that names its cause and the way out. */
const REFUSALS: Array<[string, string]> = [
  ['error-403-document-not-reachable', 'scope refusal, not a wrong reference'],
  ['error-403-document-not-writable', 'your role in its area(s) is too low'],
  ['error-409-last-area-detach', '--confirm-workspace-scope'],
  ['error-503-storage-write-failed', 'NOTHING was written'],
  ['error-404-not-shared', 'nothing to remove'],
  ['error-422-cross-workspace', 'different workspace'],
  ['error-409-document-archived', 'orbitmap doc-status <id-or-slug> published'],
  ['error-422-document-metadata-empty', '--title, --type, --context'],
];

describe('printDocumentError over the refusal goldens', () => {
  it.each(REFUSALS)('%s renders the friendly text and keeps the wire code', (golden, fragment) => {
    const error = fromGolden(golden);

    printDocumentError(error, false);
    const text = err.join('\n');
    expect(text).toContain(fragment);
    expect(text).toContain(error.code);

    err = [];
    printDocumentError(error, true);
    const envelope = JSON.parse(err.join('\n')) as { error: Record<string, unknown> };
    expect(envelope.error.code).toBe(error.code);
    expect(envelope.error.status).toBe(error.status);
    expect(String(envelope.error.message)).toContain(fragment);
  });

  it('VERSION_CONFLICT keeps the server\'s version numbers and says how to re-lock', () => {
    printDocumentError(
      new OrbitMapAPIError(
        'Document has been modified. Expected version 3, current is 4.',
        'VERSION_CONFLICT',
        409,
      ),
      false,
    );

    const text = err.join('\n');
    expect(text).toContain('Expected version 3, current is 4');
    expect(text).toContain('Nothing was written');
    expect(text).toContain('--base-version');
  });
});
