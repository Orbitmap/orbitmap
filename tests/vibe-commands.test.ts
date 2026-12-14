/**
 * Vibe commands.
 *
 * `vibe log` / `vibe update` refuse the `idea` type: it is a valid vibe type server-side,
 * but ideas have their own command.
 *
 * `orbitmap vibe delete` asks first. `--yes` or `--json` proceed, a terminal is asked, and a
 * non-TTY text run is REFUSED: deleting because nobody was there to object is exactly what a
 * confirmation exists to prevent. Proved in both adapters; reference forms travel verbatim
 * (`reference-passthrough.test.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { data, useTwoAdapterHarness } from './support/two-adapter-harness.js';
import { loadGolden } from './contract/fixtures.js';
import { vibeDeleteCommand, vibeLogCommand, vibeUpdateCommand } from '../src/commands/vibes.js';

const UUID = '019cc8a1-621b-71fa-ad96-75eb06a7aa9a';
const CODE = 'fff777';

const h = useTwoAdapterHarness();

describe('vibe delete confirmation gate', () => {
  let stdinTTY: unknown;
  let stdoutTTY: unknown;

  beforeEach(() => {
    stdinTTY = process.stdin.isTTY;
    stdoutTTY = process.stdout.isTTY;
    (process.stdin as { isTTY?: unknown }).isTTY = false;
    (process.stdout as { isTTY?: unknown }).isTTY = false;
    // Deliberately set: the gate must NOT honour it. An ambient env var is not a person
    // agreeing to lose a record (same rule `start` applies to a takeover).
    process.env.ORBITMAP_YES = '1';
  });

  afterEach(() => {
    (process.stdin as { isTTY?: unknown }).isTTY = stdinTTY;
    (process.stdout as { isTTY?: unknown }).isTTY = stdoutTTY;
    delete process.env.ORBITMAP_YES;
  });

  it('refuses without --yes in a non-interactive text run, sending nothing', async () => {
    h.respondWith('vibe-delete');

    await vibeDeleteCommand(`VB-${CODE}`, { json: false });

    h.assertRefused('Refusing to delete vibe');
    expect(h.err.join('\n')).toContain('--yes');
    expect(h.err.join('\n')).toContain('cannot be undone');
  });

  it('deletes with --yes', async () => {
    h.respondWith('vibe-delete');

    await vibeDeleteCommand(`VB-${CODE}`, { json: false, yes: true });

    h.assertClean();
    expect(h.sent().method).toBe('DELETE');
    expect(h.sent().path).toBe(`/vibes/VB-${CODE}`);
    expect(h.out.join('\n')).toContain('deleted');
  });

  it('deletes under --json without prompting', async () => {
    h.respondWith('vibe-delete');

    await vibeDeleteCommand(UUID, { json: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(h.sent().method).toBe('DELETE');
    expect(h.printedEnvelope()).toEqual(loadGolden('vibe-delete'));
  });

  it('sends no body with the DELETE', async () => {
    h.respondWith('vibe-delete');

    await vibeDeleteCommand(`VB-${CODE}`, { json: true });

    const init = h.fetchSpy.mock.calls[0]?.[1] as { body?: unknown } | undefined;
    expect(init?.body).toBeUndefined();
  });
});

describe('vibe delete at a terminal', () => {
  let stdinTTY: unknown;
  let stdoutTTY: unknown;

  beforeEach(() => {
    stdinTTY = process.stdin.isTTY;
    stdoutTTY = process.stdout.isTTY;
    (process.stdin as { isTTY?: unknown }).isTTY = true;
    (process.stdout as { isTTY?: unknown }).isTTY = true;
  });

  afterEach(() => {
    (process.stdin as { isTTY?: unknown }).isTTY = stdinTTY;
    (process.stdout as { isTTY?: unknown }).isTTY = stdoutTTY;
  });

  /** Answer the readline question with `answer`; `null` closes it unanswered, as Ctrl-C does. */
  function answerWith(answer: string | null): void {
    vi.doMock('node:readline', () => {
      const createInterface = () => ({
        question: (_q: string, cb: (value: string) => void) => {
          if (answer !== null) cb(answer);
        },
        once: (_event: string, cb: () => void) => {
          if (answer === null) cb();
        },
        close: () => {},
      });
      return { createInterface, default: { createInterface } };
    });
  }

  afterEach(() => {
    vi.doUnmock('node:readline');
    vi.resetModules();
  });

  it('deletes when the answer is yes', async () => {
    answerWith('y');
    h.respondWith('vibe-delete');

    await vibeDeleteCommand(`VB-${CODE}`, { json: false });

    expect(process.exitCode ?? 0).toBe(0);
    expect(h.sent().method).toBe('DELETE');
  });

  it('aborts when the answer is no, sending nothing', async () => {
    answerWith('n');
    h.respondWith('vibe-delete');

    await vibeDeleteCommand(`VB-${CODE}`, { json: false });

    h.assertRefused('was not deleted');
  });

  it('Ctrl-C at the question stops with exit code 130, sending nothing', async () => {
    answerWith(null);
    h.respondWith('vibe-delete');

    await vibeDeleteCommand(`VB-${CODE}`, { json: false });

    expect(process.exitCode).toBe(130);
    expect(h.requestCount()).toBe(0);
  });
});

describe('vibe delete (local)', () => {
  beforeEach(h.startLocal);
  afterEach(h.stopLocal);

  it('removes the vibe from the workspace for good', async () => {
    const created = data<{ id: string; display_number: string }>(
      await h.workspace.adapter.logVibe({ content: 'Logged by mistake.', type: 'note' }),
    );

    await vibeDeleteCommand(created.display_number, { json: true });

    expect(process.exitCode ?? 0).toBe(0);
    expect(h.printedEnvelope<{ data: Record<string, unknown> }>().data).toMatchObject({
      id: created.id,
      display_number: created.display_number,
      deleted: true,
    });

    await expect(h.workspace.adapter.getVibe(created.display_number)).rejects.toThrow(
      /was not found/,
    );
    const list = (await h.workspace.adapter.listVibes()) as { data: unknown[] };
    expect(list.data).toEqual([]);
  });

  it('refuses without a confirmation, leaving the vibe in place', async () => {
    const stdinTTY = process.stdin.isTTY;
    const stdoutTTY = process.stdout.isTTY;
    (process.stdin as { isTTY?: unknown }).isTTY = false;
    (process.stdout as { isTTY?: unknown }).isTTY = false;
    try {
      const created = data<{ display_number: string }>(
        await h.workspace.adapter.logVibe({ content: 'Logged by mistake.', type: 'note' }),
      );

      await vibeDeleteCommand(created.display_number, { json: false });

      expect(process.exitCode).toBe(1);
      expect(h.err.join('\n')).toContain('Refusing to delete vibe');
      expect(await h.workspace.adapter.getVibe(created.display_number)).toBeTruthy();
    } finally {
      (process.stdin as { isTTY?: unknown }).isTTY = stdinTTY;
      (process.stdout as { isTTY?: unknown }).isTTY = stdoutTTY;
    }
  });

  it('does not reuse the deleted vibe number for the next one', async () => {
    const first = data<{ display_number: string }>(
      await h.workspace.adapter.logVibe({ content: 'First.', type: 'note' }),
    );
    await vibeDeleteCommand(first.display_number, { json: true, yes: true });

    const second = data<{ display_number: string }>(
      await h.workspace.adapter.logVibe({ content: 'Second.', type: 'note' }),
    );
    expect(second.display_number).not.toBe(first.display_number);
  });
});

describe('vibe log and vibe update refuse the idea type', () => {
  it('vibe log rejects idea and points at `orbitmap idea add`', async () => {
    h.respondWith('vibe-show');

    await vibeLogCommand({ json: false, content: 'What if…', type: 'idea' });

    h.assertRefused('orbitmap idea add');
  });

  it('vibe update rejects idea too', async () => {
    h.respondWith('vibe-show');

    await vibeUpdateCommand(`VB-${CODE}`, { json: false, type: 'idea' });

    h.assertRefused('orbitmap idea add');
  });

  it.each(['discovery', 'exploration', 'fix'])('vibe log still accepts the vibe-only type %s', async (type) => {
    h.respondWith('vibe-show');

    await vibeLogCommand({ json: true, content: 'Found it.', type });

    expect(process.exitCode ?? 0).toBe(0);
    expect(h.sent().method).toBe('POST');
    expect(h.sent().body).toMatchObject({ type });
  });
});
