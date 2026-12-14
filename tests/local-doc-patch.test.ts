/**
 * Local `doc-patch`: the server's section rules on documents/<slug>.md.
 * The cases mirror the server's own: a `#` line inside a code block is never a heading,
 * so a patch can neither split a code block nor leave a tail behind.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalAdapter } from '../src/adapters/local/adapter.js';
import {
  fenceReport,
  headings,
  sectionBounds,
} from '../src/adapters/local/markdown-structure.js';
import { LocalStore } from '../src/adapters/local/store.js';
import { OrbitMapAPIError } from '../src/errors.js';

const texts = (md: string) => headings(md).map((h) => h.heading);

describe('markdown structure (ported from MarkdownStructureServiceTest)', () => {
  it('ignores headings inside backtick, tilde and nested fences', () => {
    expect(texts('# Doc\n## Setup\n```bash\n# --- run ---\nmake\n```\n## Usage')).toEqual([
      '# Doc',
      '## Setup',
      '## Usage',
    ]);
    expect(texts('# Doc\n~~~\n# no\n~~~\n## Real')).toEqual(['# Doc', '## Real']);
    expect(texts('# Doc\n````\n```\n# a\n```\n# b\n````\n## After')).toEqual(['# Doc', '## After']);
    // A backtick fence never closes a tilde block.
    expect(texts('# Doc\n~~~\n```\n# h\n```\n~~~\n## After')).toEqual(['# Doc', '## After']);
  });

  it('a closing candidate with an info string does not close; 3 spaces close, 4 do not', () => {
    expect(texts('# Doc\n```php\n$x;\n``` php\n# in\n```\n## After')).toEqual(['# Doc', '## After']);
    expect(fenceReport('# Doc\n```\ncode\n   ```\n## After').balanced).toBe(true);
    expect(fenceReport('# Doc\n```\ncode\n    ```\n## After')).toEqual({
      balanced: false,
      open_line: 2,
      open_marker: '```',
    });
  });

  it('section bounds end at the next heading of the same or higher level', () => {
    const md = '# Doc\n## Setup\ntext\n```bash\n# x\nmake\n```\nmore\n## Usage\ntail';
    expect(sectionBounds(md, '## Setup')).toEqual({ start: 2, end: 8 });
    expect(sectionBounds(md, '  ## Usage  ')).toEqual({ start: 9, end: 10 });
    expect(sectionBounds(md, '# Doc')).toEqual({ start: 1, end: 10 });
    expect(sectionBounds(md, '## Missing')).toBeNull();
  });
});

describe('LocalAdapter.patchDocument', () => {
  let dir: string;
  let workspacePath: string;
  let adapter: LocalAdapter;

  const ONE = '## 1. Web app';
  const TWO = '## 2. mcp';
  const RUNBOOK = [
    '# Runbook',
    '',
    ONE,
    '',
    '```bash',
    '# --- run tests ---',
    'composer test',
    '```',
    '',
    TWO,
    '',
    'tail',
  ].join('\n');

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'orbitmap-local-doc-patch-'));
    workspacePath = join(dir, 'workspace');
    await new LocalStore(workspacePath).scaffold({
      name: 'My Orbit',
      slug: 'my-orbit',
      area: { name: 'My App', slug: 'my-app' },
    });
    adapter = new LocalAdapter({ workspacePath, area: 'my-app' });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function importRunbook(content = RUNBOOK): Promise<void> {
    await adapter.importDocument({ title: 'Runbook', type: 'spec', content });
  }

  async function body(): Promise<string> {
    const raw = await readFile(join(workspacePath, 'docs', 'runbook.md'), 'utf8');
    return raw.replace(/^---\n[\s\S]*?\n---\n\n?/, '').replace(/\n$/, '');
  }

  async function version(): Promise<number> {
    const shown = (await adapter.getDocument('runbook')) as { data: { version: number } };
    return shown.data.version;
  }

  async function code(run: () => Promise<unknown>): Promise<string | undefined> {
    try {
      await run();
    } catch (err) {
      return (err as OrbitMapAPIError).code;
    }
    return undefined;
  }

  const insert = {
    op: 'insert_section',
    after_heading: ONE,
    content: '## 1b. smoke\n\nSmoke.',
  };

  it('inserts after the code block, never inside it, and bumps the version', async () => {
    await importRunbook();

    const result = (await adapter.patchDocument('runbook', [insert], 1)) as {
      data: Record<string, unknown>;
    };

    expect(result.data).toMatchObject({ version: 2, updated: true, lines_before: 12, lines_after: 15 });
    expect(await version()).toBe(2);
    const lines = (await body()).split('\n');
    expect(lines.indexOf('# --- run tests ---')).toBeLessThan(lines.indexOf('## 1b. smoke'));
    expect(lines.indexOf('## 1b. smoke')).toBeLessThan(lines.indexOf(TWO));
    expect(await body()).toContain('# --- run tests ---\ncomposer test');
  });

  it('replace_section keeps the heading and leaves no tail of the old body', async () => {
    await importRunbook();

    await adapter.patchDocument(
      'runbook',
      [{ op: 'replace_section', heading: ONE, content: 'Replaced body.\n' }],
      1,
    );

    const content = await body();
    expect(content.split(ONE).length - 1).toBe(1);
    expect(content).not.toContain('run tests');
    expect(content).toContain(`${ONE}\nReplaced body.`);
    expect(content).toContain(TWO);
  });

  it('delete_section removes the heading and its body; append adds at the end', async () => {
    await importRunbook();

    await adapter.patchDocument(
      'runbook',
      [{ op: 'delete_section', heading: ONE }, { op: 'append', content: 'Last.' }],
      1,
    );

    const content = await body();
    expect(content).not.toContain(ONE);
    expect(content.endsWith(`${TWO}\n\ntail\nLast.`)).toBe(true);
  });

  it('refuses a stale base_version with VERSION_CONFLICT and writes nothing', async () => {
    await importRunbook();
    await adapter.patchDocument('runbook', [insert], 1);

    const error = await adapter.patchDocument('runbook', [insert], 1).catch((e) => e);

    expect(error).toBeInstanceOf(OrbitMapAPIError);
    expect(error).toMatchObject({
      code: 'VERSION_CONFLICT',
      status: 409,
      message: 'Document has been modified. Expected version 1, current is 2.',
    });
    expect(await version()).toBe(2);
  });

  it('two concurrent patches on the same base_version: one lands, the other conflicts', async () => {
    await importRunbook();

    const results = await Promise.allSettled([
      adapter.patchDocument('runbook', [{ op: 'append', content: 'First.' }], 1),
      adapter.patchDocument('runbook', [{ op: 'append', content: 'Second.' }], 1),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await version()).toBe(2);
  });

  it('dry run reports the bounds and the current version, and writes nothing', async () => {
    await importRunbook();

    const dry = (await adapter.patchDocument('runbook', [insert], 1, undefined, true)) as {
      data: Record<string, any>;
    };

    expect(dry.data).toMatchObject({ dry_run: true, version: 1, lines_after: 15, warnings: [] });
    expect(dry.data['operations'][0]).toMatchObject({
      index: 0,
      matched: true,
      line_start: 3,
      line_end: 9,
      lines_delta: 3,
    });
    expect(await body()).toBe(RUNBOOK);
    expect(await version()).toBe(1);
  });

  it('refuses an unknown heading (422) but a dry run reports it as unmatched', async () => {
    await importRunbook();
    const missing = [{ op: 'delete_section', heading: '## Nope' }];

    expect(await code(() => adapter.patchDocument('runbook', missing, 1))).toBe(
      'PATCH_OPERATION_FAILED',
    );
    const dry = (await adapter.patchDocument('runbook', missing, 1, undefined, true)) as {
      data: { operations: Array<{ matched: boolean; line_start: number | null }> };
    };
    expect(dry.data.operations[0]).toMatchObject({ matched: false, line_start: null });
  });

  it('refuses a document with an unclosed fence, leaving version and body alone', async () => {
    const broken = RUNBOOK.replace('```\n\n## 2', '\n## 2');
    await importRunbook(broken);

    expect(await code(() => adapter.patchDocument('runbook', [insert], 1))).toBe(
      'DOCUMENT_FENCES_IMBALANCED',
    );
    expect(await version()).toBe(1);
    expect(await body()).toBe(broken);
  });

  it('refuses a patch that would leave an unclosed fence, or an empty document', async () => {
    await importRunbook();

    expect(
      await code(() =>
        adapter.patchDocument('runbook', [{ op: 'append', content: '```js\nopen' }], 1),
      ),
    ).toBe('PATCH_RESULT_MALFORMED');
    expect(
      await code(() =>
        adapter.patchDocument(
          'runbook',
          [{ op: 'delete_section', heading: '# Runbook' }, { op: 'append', content: '' }],
          1,
        ),
      ),
    ).toBe('PATCH_RESULT_EMPTY');
    expect(await version()).toBe(1);
  });

  it('refuses an archived document and an empty operations list', async () => {
    await importRunbook();
    expect(await code(() => adapter.patchDocument('runbook', [], 1))).toBe('VALIDATION_ERROR');
    await adapter.setDocumentStatus('runbook', 'archived');
    expect(await code(() => adapter.patchDocument('runbook', [insert], 1))).toBe(
      'DOCUMENT_ARCHIVED',
    );
  });
});
