/**
 * Field-level consumer contract.
 *
 * The CLI is a thin client: the adapter returns the raw body, and the command layer
 * (`src/commands/*`) reads specific fields out of it. Field drift in the provider only
 * bites where a command **reads a key**. These tests pin exactly those reads against
 * the golden fixtures.
 *
 * The table itself lives in `./field-contracts.ts` so both consumer runs can drive it:
 * the static fixture check here, and the LocalAdapter run in `commands.test.ts`, which
 * asserts the same paths resolve in the envelopes the local backend produces.
 */
import { describe, it, expect } from 'vitest';
import { FIELD_CONTRACTS } from './field-contracts.js';
import { goldenData, loadGolden, loadManifest, resolvePath, walk } from './fixtures.js';
import { DOCUMENT_FRIENDLY_ERRORS } from '../../src/commands/doc-errors.js';
import { OrbitMapAPIError, type ApiErrorBody } from '../../src/errors.js';

describe('field-existence contract', () => {
  it.each(FIELD_CONTRACTS.map((c) => [`${c[0]}:${c[1]}`, ...c] as const))(
    '%s',
    (_id, fixture, path, readBy) => {
      const body = loadGolden(fixture);
      try {
        resolvePath(body, path);
      } catch (err) {
        expect.fail(
          `Contract break: ${readBy} reads ${path} but it is absent from ` +
            `golden ${fixture} (${(err as Error).message}).`,
        );
      }
    },
  );
});

// ---------------------------------------------------------------------------
// display_number prefix contract
// ---------------------------------------------------------------------------

const DISPLAY_NUMBER_RE = /^(TS|IS|ID|VB|IN|MS)-<code>$/;

// ---------------------------------------------------------------------------
// instructions sibling contract (API 10.4.0)
// ---------------------------------------------------------------------------
// A status transition on PATCH /intents/{id} carries server-composed agent
// instructions as a top-level SIBLING of `data` — never inside it. The text
// arrives fully rendered (`Instructions (…):` header at column 0, body
// two-space-indented) and `intent update` emits it byte-for-byte: the
// emit-instructions hook greps stdout for that exact header, so the shape of
// the golden IS the contract.

describe('intent-update instructions sibling', () => {
  it('sits beside data, not inside it, as { rule, text }', () => {
    const body = loadGolden('intent-update') as {
      data: Record<string, unknown>;
      instructions?: { rule: unknown; text: unknown };
    };
    expect(body.instructions, 'intent-update golden lost the instructions sibling').toBeDefined();
    expect('instructions' in body.data, 'instructions moved inside data').toBe(false);
    expect(typeof body.instructions!.rule).toBe('string');
    expect(typeof body.instructions!.text).toBe('string');
  });

  it('text keeps the rendered-section shape the hook greps for', () => {
    const body = loadGolden('intent-update') as { instructions: { text: string } };
    const text = body.instructions.text;
    expect(text.startsWith('Instructions (')).toBe(true);
    const bodyLines = text.split('\n').slice(1);
    expect(bodyLines.length, 'instructions text has no body under the header').toBeGreaterThan(0);
    for (const line of bodyLines) {
      expect(
        line === '' || line.startsWith('  '),
        `instructions body line not two-space-indented: ${JSON.stringify(line)}`,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// task_close_check / intent_close_blocked instructions contract (API 10.8.0)
// ---------------------------------------------------------------------------
// Two rule keys ride the same `instructions` channel pinned above for
// `phase_validation`: `task_close_check` on a success envelope (a task status update
// into in_review/done with close-out gaps), and `intent_close_blocked` on an ERROR
// envelope (the refusal carrier — a sibling of `error`, not of `data`). Both arrive
// fully rendered; the CLI's job is strictly to pass the bytes through.

describe('task-update-status-close instructions sibling', () => {
  it('sits beside data, as { rule: task_close_check, text }', () => {
    const body = loadGolden('task-update-status-close') as {
      data: Record<string, unknown>;
      instructions?: { rule: unknown; text: unknown };
    };
    expect(body.instructions, 'golden lost the instructions sibling').toBeDefined();
    expect('instructions' in body.data, 'instructions moved inside data').toBe(false);
    expect(body.instructions!.rule).toBe('task_close_check');
    expect(typeof body.instructions!.text).toBe('string');
  });

  it('text keeps the rendered-section shape the hook greps for', () => {
    const body = loadGolden('task-update-status-close') as { instructions: { text: string } };
    const text = body.instructions.text;
    expect(text.startsWith('Instructions (')).toBe(true);
    const bodyLines = text.split('\n').slice(1);
    expect(bodyLines.length).toBeGreaterThan(0);
    for (const line of bodyLines) {
      expect(
        line === '' || line.startsWith('  '),
        `instructions body line not two-space-indented: ${JSON.stringify(line)}`,
      ).toBe(true);
    }
  });
});

describe('error-422-intent-close-open-items instructions sibling (refusal carrier)', () => {
  it('sits beside error, as { rule: intent_close_blocked, text }', () => {
    const body = loadGolden('error-422-intent-close-open-items') as {
      error: Record<string, unknown>;
      instructions?: { rule: unknown; text: unknown };
    };
    expect(body.instructions, 'golden lost the instructions sibling').toBeDefined();
    expect('instructions' in body.error, 'instructions moved inside error').toBe(false);
    expect(body.instructions!.rule).toBe('intent_close_blocked');
    expect(typeof body.instructions!.text).toBe('string');
  });

  it('carries the open_items list the instructions text restates in prose', () => {
    const body = loadGolden('error-422-intent-close-open-items') as {
      error: { open_items?: unknown };
    };
    expect(Array.isArray(body.error.open_items)).toBe(true);
    expect((body.error.open_items as unknown[]).length).toBeGreaterThan(0);
  });

  it('text keeps the rendered-section shape the hook greps for', () => {
    const body = loadGolden('error-422-intent-close-open-items') as {
      instructions: { text: string };
    };
    const text = body.instructions.text;
    expect(text.startsWith('Instructions (')).toBe(true);
    const bodyLines = text.split('\n').slice(1);
    expect(bodyLines.length).toBeGreaterThan(0);
    for (const line of bodyLines) {
      expect(
        line === '' || line.startsWith('  '),
        `instructions body line not two-space-indented: ${JSON.stringify(line)}`,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// context instructions sibling (API 10.17.0) — OPTIONAL
// ---------------------------------------------------------------------------
// Unlike the instructions pinned above (composed on a status transition, always
// present on that specific response), `GET /context`'s `instructions` sibling rides
// the same `{ rule, text }` channel but is genuinely optional: the server sends it
// only when it has something to say (today: `first_intent`, an empty-workspace
// nudge on a workspace with no missions/intents yet). `context.ts` reads it as
// `response.instructions?.text` / `?.rule` for exactly that reason — see
// `ContextResponse['instructions']`. The golden happens to capture the case where
// the server DOES send it, so this pin still fails loudly if a re-vendor drops the
// sibling or reshapes it, even though a bare-context response without it remains
// valid and unpinned here.

describe('context instructions sibling (optional)', () => {
  it('sits beside data, not inside it, as { rule, text } when the server sends one', () => {
    const body = loadGolden('context') as {
      data: Record<string, unknown>;
      instructions?: { rule: unknown; text: unknown };
    };
    expect(body.instructions, 'context golden lost the instructions sibling').toBeDefined();
    expect('instructions' in body.data, 'instructions moved inside data').toBe(false);
    expect(body.instructions!.rule).toBe('first_intent');
    expect(typeof body.instructions!.text).toBe('string');
  });

  it('text keeps the rendered-section shape context.ts prints verbatim', () => {
    const body = loadGolden('context') as { instructions: { text: string } };
    const text = body.instructions.text;
    expect(text.startsWith('Instructions (')).toBe(true);
    const bodyLines = text.split('\n').slice(1);
    expect(bodyLines.length, 'instructions text has no body under the header').toBeGreaterThan(0);
    for (const line of bodyLines) {
      expect(
        line === '' || line.startsWith('  '),
        `instructions body line not two-space-indented: ${JSON.stringify(line)}`,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Document write surface (API 10.10.0)
// ---------------------------------------------------------------------------
// The document routes went from read-only-with-goldens to a full write surface. Three
// things are pinned by name here rather than by the generic path table above, because
// each is a VALUE the CLI branches on, not just a key it reads.

describe('document write acknowledgement', () => {
  // `doc-import` / `doc-update` / `doc-patch` refuse to report success when the server's
  // own acknowledgement says the write did not land (WRITE_NOT_ACKNOWLEDGED). That check
  // is only meaningful while the provider actually sends a boolean: a golden whose
  // `imported`/`updated` turned into a truthy string or vanished would make the guard
  // unreachable and quietly restore reporting success off the version number alone.
  const ACKNOWLEDGED: Array<[string, string]> = [
    ['document-create', 'imported'],
    ['document-confirm-upload', 'imported'],
    ['document-update', 'updated'],
    ['document-patch', 'updated'],
    ['document-confirm-update-upload', 'updated'],
    ['document-visibility', 'updated'],
    // API 10.14.0: the metadata route acknowledges like every other document write, and
    // `doc-meta` refuses to report success without it.
    ['document-metadata', 'updated'],
    // API 10.15.0: the status route acknowledges the same way, and `doc-status` refuses
    // to report success without it.
    ['document-status', 'updated'],
  ];

  it.each(ACKNOWLEDGED)('%s reports %s as a real boolean', (fixture, key) => {
    const data = goldenData(fixture) as Record<string, unknown>;
    expect(typeof data[key], `${fixture}.${key} is no longer a boolean`).toBe('boolean');
    expect(data[key], `${fixture}.${key} golden must be the happy path`).toBe(true);
  });

  it('the version a write reports is a number, not a string', () => {
    for (const fixture of [
      'document-create',
      'document-update',
      'document-patch',
      'document-update-upload-url',
      'document-confirm-update-upload',
      // The metadata write reports the version it did NOT bump — `doc-meta` prints it to
      // say so, which only works while it stays a number.
      'document-metadata',
      // Same promise from the status write (10.15.0): `doc-status` prints the untouched version.
      'document-status',
    ]) {
      const data = goldenData(fixture) as { version: unknown };
      expect(typeof data.version, `${fixture}.version`).toBe('number');
    }
  });

  // `document_id` is documented as the document's UUID on every one of these, even when
  // the caller addressed the document by slug. That identity is NOT assertable from this
  // artifact: the provider's normaliser substitutes placeholders BY KEY NAME
  // (`document_id` always becomes `<id>`, whatever the value),
  // so a server that echoed the caller's slug would still produce `<id>` here. Only the
  // key's presence is contractual on this side; the value belongs to a provider test.
  it('every write envelope names the document it wrote', () => {
    for (const fixture of [
      'document-create',
      'document-update',
      'document-patch',
      'document-upload-url',
      'document-confirm-upload',
      'document-update-upload-url',
      'document-confirm-update-upload',
      'document-share',
      'document-unshare',
      'document-visibility',
      'document-metadata',
      'document-status',
    ]) {
      const data = goldenData(fixture) as Record<string, unknown>;
      expect(typeof data.document_id, `${fixture}.document_id`).toBe('string');
    }
  });
});

describe('document share/unshare scope', () => {
  // `scope` is new on BOTH share and unshare and is always present. It is the only signal
  // that a detach RE-SCOPED the document to the workspace — which also drops that share's
  // per-agent restrictions — and `docUnshareCommand` prints a different sentence for it.
  // Losing the field would not fail any command; it would make the CLI go quiet about a
  // visibility change it just caused, which is the failure mode worth a named test.
  it('share answers scope=area alongside the shared marker and the allowlist', () => {
    const data = goldenData('document-share') as Record<string, unknown>;
    expect(data.shared).toBe(true);
    expect(data.scope, 'a share always leaves the document area-scoped').toBe('area');
    expect(Array.isArray(data.restricted_to_agents)).toBe(true);
  });

  it('unshare answers the scope the document has AFTER the detach', () => {
    const data = goldenData('document-unshare') as Record<string, unknown>;
    expect(data.unshared).toBe(true);
    expect(['workspace', 'area']).toContain(data.scope);
    // The golden captures the last-area detach — the case the CLI must speak up about.
    expect(data.scope, 'the last-area detach must report the workspace re-scope').toBe(
      'workspace',
    );
  });

  // Visibility names the same list differently from share. This is the provider's own
  // asymmetry (share → `restricted_to_agents`, visibility → `agent_ids`), pinned so nobody "fixes" the field table to match the other route.
  // NOTE: `docVisibilityCommand` in src/commands/doc-share.ts currently reads
  // `response.data.restricted_to_agents.length` on its text branch, which this golden says
  // is never sent — a real bug, outside the scope of this contract test.
  it('visibility answers agent_ids, share answers restricted_to_agents', () => {
    const visibility = goldenData('document-visibility') as Record<string, unknown>;
    expect(Array.isArray(visibility.agent_ids)).toBe(true);
    expect('restricted_to_agents' in visibility).toBe(false);

    const share = goldenData('document-share') as Record<string, unknown>;
    expect(Array.isArray(share.restricted_to_agents)).toBe(true);
    expect('agent_ids' in share).toBe(false);
  });
});

describe('document refusal vocabulary', () => {
  // Every code the document commands can be refused with. `doc-errors.ts` replaces the
  // server sentence with a friendlier one keyed on the CANONICAL code, so a provider
  // rename silently drops the CLI back to the raw wire text — which for these refusals is
  // precisely the "wrong slug" lie the intent set out to kill.
  const REFUSALS: Array<[string, string, number]> = [
    ['error-403-document-not-reachable', 'DOCUMENT_NOT_REACHABLE', 403],
    ['error-403-document-not-writable', 'DOCUMENT_NOT_WRITABLE', 403],
    ['error-409-last-area-detach', 'LAST_AREA_DETACH', 409],
    ['error-503-storage-write-failed', 'STORAGE_WRITE_FAILED', 503],
    ['error-404-not-shared', 'NOT_SHARED', 404],
    ['error-422-cross-workspace', 'CROSS_WORKSPACE', 422],
    // API 10.15.0: lifecycle refusals.
    ['error-409-document-archived', 'DOCUMENT_ARCHIVED', 409],
    ['error-422-document-metadata-empty', 'DOCUMENT_METADATA_EMPTY', 422],
  ];

  it.each(REFUSALS)('%s carries code %s at status %d', (fixture, code, status) => {
    const body = loadGolden(fixture) as { error: Record<string, unknown> };
    expect(body.error.code).toBe(code);
    expect(body.error.status).toBe(status);
    expect((body.error.message as string).length).toBeGreaterThan(0);
  });

  it.each(REFUSALS)('%s (%s) has a friendly translation in doc-errors.ts', (_fixture, code) => {
    expect(
      DOCUMENT_FRIENDLY_ERRORS[code],
      `${code} is served but printDocumentError has no text for it`,
    ).toBeTruthy();
  });

  it('the not-writable 403 folds its role payload into details', () => {
    const body = loadGolden('error-403-document-not-writable') as unknown as ApiErrorBody;
    const error = OrbitMapAPIError.fromResponse(body);
    expect(error.canonicalCode).toBe('DOCUMENT_NOT_WRITABLE');
    expect(error.status).toBe(403);
    expect(error.details?.required_role).toBe('editor');
    expect(error.details?.current_role).toBe('viewer');
    expect(typeof error.details?.suggestion).toBe('string');
  });

  // The 409 is a CONFIRMABLE refusal: the server names the flag that gets past it, and the
  // CLI exposes it as `--confirm-workspace-scope`. If the server stopped naming it, the
  // refusal would read as a dead end.
  it('the last-area 409 names the confirmation that retries past it', () => {
    const body = loadGolden('error-409-last-area-detach') as { error: { message: string } };
    expect(body.error.message).toContain('confirm_workspace_scope');
    expect(DOCUMENT_FRIENDLY_ERRORS.LAST_AREA_DETACH).toContain('--confirm-workspace-scope');
  });
});

describe('display_number prefix contract', () => {
  it.each(loadManifest().fixtures.map((e) => e.name))(
    '%s keeps the TS-/IS-/ID-/VB-/IN-/MS- prefix wherever display_number appears',
    (name) => {
      const body = loadGolden(name);
      const values = [...walk(body)].filter(([k]) => k === 'display_number').map(([, v]) => v);
      for (const value of values) {
        expect(
          DISPLAY_NUMBER_RE.test(value as string),
          `${name}: display_number ${JSON.stringify(value)} lost its prefix`,
        ).toBe(true);
      }
    },
  );
});
