/**
 * Shared helpers for the Agent API consumer contract tests (CLI / Node side).
 *
 * These tests verify that the OrbitMap CLI (a thin Node client over the hosted
 * Agent API, `/api/agent/*`) keeps parsing the response shapes the provider
 * actually returns. They run entirely against the **vendored golden fixtures**
 * in `tests/contract/fixtures/` — no network, no credentials.
 *
 * The goldens are normalized response bodies recorded from the hosted API and
 * refreshed by maintainers as a versioned artifact. They are pinned here to a
 * specific `schema_version`; a provider-side breaking change bumps that version
 * and turns these tests red.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Pinned contract version
// ---------------------------------------------------------------------------
// Bumping this is a deliberate maintainer action: pull the new fixtures artifact
// from the hosted API, diff the goldens, update the consumer
// field mappings in field-contracts.test.ts, then re-pin. A mismatch between
// this constant and the vendored manifest fails the build loudly (see
// fixtures-integrity.test.ts).
export const PINNED_SCHEMA_VERSION = '10.25.0';

// The golden RULE CASES (fixtures/rules/) are a second, separate set: own manifest, own
// schema_version, independent of the Agent one above. They pin rules (refusal codes, guidance
// text, authored log entries), not response bodies; rules-replay-files.test.ts replays them. Bump
// deliberately after a refresh, like the Agent pin.
export const RULES_SCHEMA_VERSION = '1.0.0';

export const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const MANIFEST_PATH = join(FIXTURES_DIR, 'manifest.json');
export const RULES_DIR = join(FIXTURES_DIR, 'rules');
const RULES_MANIFEST_PATH = join(RULES_DIR, 'manifest.json');

// Placeholder tokens the provider's normalizer substitutes for volatile values.
// Treat these as patterns, never as literal expected substrings.
export const PLACEHOLDERS = [
  '<id>',
  '<timestamp>',
  '<number>',
  '<code>',
  '<slug>',
  '<redacted>',
  '<path>',
  '<url>',
] as const;

export interface ManifestEntry {
  name: string;
  file: string;
  method: string;
  path: string;
  status: number;
  sha256: string;
}

export interface Manifest {
  schema_version: string;
  description: string;
  placeholders: string[];
  fixtures: ManifestEntry[];
}

export function loadManifest(): Manifest {
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest;
}

/**
 * Load a golden response envelope by its manifest `name`.
 *
 * Returns the full response body (the envelope), e.g. `{ data: {...} }` or
 * `{ error: {...} }` — exactly what the HTTP layer receives.
 */
export function loadGolden(name: string): Record<string, unknown> {
  const entry = loadManifest().fixtures.find((e) => e.name === name);
  if (!entry) throw new Error(`No golden fixture named ${name} in manifest`);
  return JSON.parse(readFileSync(join(FIXTURES_DIR, entry.file), 'utf8'));
}

/** Raw bytes of a golden file, for sha256 verification. */
export function goldenBytes(file: string): Buffer {
  return readFileSync(join(FIXTURES_DIR, file));
}

/** sha256 hex of a golden file. */
export function sha256(file: string): string {
  return createHash('sha256').update(goldenBytes(file)).digest('hex');
}

/** Every *.json sitting next to the manifest. */
export function goldenJsonFiles(): string[] {
  return readdirSync(FIXTURES_DIR).filter((f) => f.endsWith('.json'));
}

/**
 * Return the unwrapped `data` payload of a success golden — what the CLI
 * command layer reads as `response.data`. Falls back to the whole body.
 */
export function goldenData(name: string): unknown {
  const body = loadGolden(name);
  return 'data' in body ? body.data : body;
}

/** Manifest names of success goldens (HTTP < 400). */
export function successNames(): string[] {
  return loadManifest().fixtures.filter((e) => e.status < 400).map((e) => e.name);
}

/** Manifest names of error goldens (HTTP >= 400). */
export function errorNames(): string[] {
  return loadManifest().fixtures.filter((e) => e.status >= 400).map((e) => e.name);
}

/**
 * Walk a dotted path of object keys / array indices, throwing on a missing key.
 * `data.agent.slug`, `data[0].display_number`, `data.tasks[0].id`.
 */
export function resolvePath(obj: unknown, path: string): unknown {
  const segments = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const seg of segments) {
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx >= cur.length) {
        throw new Error(`index ${seg} out of range (len ${cur.length})`);
      }
      cur = cur[idx];
    } else if (cur && typeof cur === 'object') {
      if (!(seg in (cur as Record<string, unknown>))) {
        throw new Error(`missing key '${seg}'`);
      }
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      throw new Error(`expected object/array at '${seg}', got ${typeof cur}`);
    }
  }
  return cur;
}

/** Yield every [key, value] pair anywhere in a nested object/array. */
export function* walk(obj: unknown): Generator<[string, unknown]> {
  if (Array.isArray(obj)) {
    for (const item of obj) yield* walk(item);
  } else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      yield [k, v];
      yield* walk(v);
    }
  }
}

// ---------------------------------------------------------------------------
// Rule-case set (fixtures/rules/)
// ---------------------------------------------------------------------------

export interface RulesManifestEntry {
  name: string;
  file: string;
  rule: string;
  verdict: string;
  sha256: string;
}

export interface RulesManifest {
  schema_version: string;
  description: string;
  placeholders: string[];
  fixtures: RulesManifestEntry[];
}

export function loadRulesManifest(): RulesManifest {
  return JSON.parse(readFileSync(RULES_MANIFEST_PATH, 'utf8')) as RulesManifest;
}

/** sha256 hex of a rule-case file. */
export function rulesSha256(file: string): string {
  return createHash('sha256').update(readFileSync(join(RULES_DIR, file))).digest('hex');
}

/** Every *.json sitting next to the rules manifest. */
export function rulesJsonFiles(): string[] {
  return readdirSync(RULES_DIR).filter((f) => f.endsWith('.json'));
}
