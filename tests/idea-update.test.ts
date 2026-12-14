/**
 * `orbitmap idea update`: an idea's title, text and priority can be corrected after it was
 * filed, in both adapters. Status keeps its own command and route. Reference forms (uuid,
 * `ID-` prefixed, bare code) are pinned in `tests/contract/routes.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { data, useTwoAdapterHarness } from './support/two-adapter-harness.js';
import { loadGolden } from './contract/fixtures.js';
import { ideaUpdateCommand } from '../src/commands/ideas.js';

const UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';
const CODE = 'fff777';

const h = useTwoAdapterHarness();

describe('idea update (cloud)', () => {
  it('PATCHes /ideas/{id_or_number}/content with only the fields that were given', async () => {
    h.respondWith('idea-edit-content');

    await ideaUpdateCommand(`ID-${CODE}`, {
      json: false,
      title: 'Idea After Edit',
      priority: 'high',
    });

    h.assertClean();
    const request = h.sent();
    expect(request.method).toBe('PATCH');
    expect(request.path).toBe(`/ideas/ID-${CODE}/content`);
    expect(request.body).toEqual({ title: 'Idea After Edit', priority: 'high' });
    // Status is NOT reachable from this route — it keeps `orbitmap idea status`.
    expect(request.body).not.toHaveProperty('status');
  });

  it('parses the golden envelope and echoes it byte-for-byte under --json', async () => {
    h.respondWith('idea-edit-content');

    await ideaUpdateCommand(UUID, { json: true, content: 'Sharpened.' });

    expect(process.exitCode ?? 0).toBe(0);
    expect(h.printedEnvelope()).toEqual(loadGolden('idea-edit-content'));
  });

  it('refuses when no field was given', async () => {
    h.respondWith('idea-edit-content');

    await ideaUpdateCommand(`ID-${CODE}`, { json: false });

    h.assertRefused('at least one of --title, --content, --priority');
  });

  it('refuses a priority outside the vocabulary', async () => {
    h.respondWith('idea-edit-content');

    await ideaUpdateCommand(`ID-${CODE}`, { json: false, priority: 'urgent' });

    h.assertRefused('Invalid priority "urgent"');
  });
});

describe('idea update (local)', () => {
  beforeEach(h.startLocal);
  afterEach(h.stopLocal);

  it('rewrites the title, the body and the priority on disk', async () => {
    const created = data<{ display_number: string }>(
      await h.workspace.adapter.createIdea({ content: 'Ten words.', priority: 'low' }),
    );

    await ideaUpdateCommand(created.display_number, {
      json: true,
      title: 'Idea After Edit',
      content: 'Sharpened once the session that filed it understood the shape.',
      priority: 'high',
    });

    expect(process.exitCode ?? 0).toBe(0);
    const envelope = h.printedEnvelope<{ data: Record<string, unknown> }>().data;
    expect(envelope).toMatchObject({
      display_number: created.display_number,
      title: 'Idea After Edit',
      content: 'Sharpened once the session that filed it understood the shape.',
      priority: 'high',
      updated: true,
    });

    const stored = data<Record<string, unknown>>(
      await h.workspace.adapter.getIdea(created.display_number),
    );
    expect(stored).toMatchObject({
      title: 'Idea After Edit',
      content: 'Sharpened once the session that filed it understood the shape.',
      priority: 'high',
      // The status is untouched: it has its own endpoint on both surfaces.
      status: 'pending',
    });
  });

  it('refuses when no field was given, without writing anything', async () => {
    const created = data<{ display_number: string }>(
      await h.workspace.adapter.createIdea({ content: 'Ten words.' }),
    );

    await ideaUpdateCommand(created.display_number, { json: false });

    expect(process.exitCode).toBe(1);
    expect(h.err.join('\n')).toContain('at least one of --title, --content, --priority');
    expect(
      data<Record<string, unknown>>(await h.workspace.adapter.getIdea(created.display_number)),
    ).toMatchObject({ title: null, content: 'Ten words.' });
  });

  it('refuses a priority outside the vocabulary', async () => {
    const created = data<{ display_number: string }>(
      await h.workspace.adapter.createIdea({ content: 'Ten words.' }),
    );

    await ideaUpdateCommand(created.display_number, { json: false, priority: 'urgent' });

    expect(process.exitCode).toBe(1);
    expect(h.err.join('\n')).toContain('Invalid priority "urgent"');
  });
});

