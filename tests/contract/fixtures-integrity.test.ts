/**
 * Integrity of the vendored golden-fixtures artifact.
 *
 * These tests guard the artifact itself — before any per-endpoint contract is
 * checked. They are the early-warning signal: a consumer pins a
 * `schema_version` and fails loudly when the pulled artifact does not match.
 */
import { describe, it, expect } from 'vitest';
import {
  FIXTURES_DIR,
  PINNED_SCHEMA_VERSION,
  PLACEHOLDERS,
  RULES_DIR,
  RULES_SCHEMA_VERSION,
  goldenJsonFiles,
  loadManifest,
  loadRulesManifest,
  rulesJsonFiles,
  rulesSha256,
  sha256,
} from './fixtures.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

describe('golden fixtures integrity', () => {
  it('vendored schema_version matches the pin', () => {
    // A provider-side breaking change bumps schema_version; this assertion then
    // fails on purpose, forcing a deliberate review + re-pin.
    const manifest = loadManifest();
    expect(
      manifest.schema_version,
      `Contract schema_version drift: vendored fixtures are ` +
        `${manifest.schema_version} but this repo is pinned to ` +
        `${PINNED_SCHEMA_VERSION}. Take the new fixtures ` +
        `from the app (maintainers), diff the goldens, update ` +
        `consumer field mappings, then bump PINNED_SCHEMA_VERSION.`,
    ).toBe(PINNED_SCHEMA_VERSION);
  });

  it('every manifest fixture is present and unmodified (sha256)', () => {
    const manifest = loadManifest();
    for (const entry of manifest.fixtures) {
      const path = join(FIXTURES_DIR, entry.file);
      expect(existsSync(path), `Missing vendored golden: ${entry.file}`).toBe(true);
      expect(
        sha256(entry.file),
        `Golden ${entry.file} sha256 mismatch — vendored copy was modified or ` +
          `is stale. Re-pull the fixtures artifact.`,
      ).toBe(entry.sha256);
    }
  });

  it('no unexpected golden files outside the manifest', () => {
    const declared = new Set(loadManifest().fixtures.map((e) => e.file));
    declared.add('manifest.json');
    const extra = goldenJsonFiles().filter((f) => !declared.has(f));
    expect(extra, `Unexpected golden files not in manifest: ${extra.join(', ')}`).toEqual([]);
  });

  it('manifest declares exactly the placeholder vocabulary the tests assume', () => {
    const manifest = loadManifest();
    expect([...manifest.placeholders].sort()).toEqual([...PLACEHOLDERS].sort());
  });
});

// The rule-case set is its own contract (separate manifest + schema_version); the same
// pin-and-verify discipline applies so a stale or edited vendored case fails before any replay.
describe('golden rule cases integrity', () => {
  it('vendored rules schema_version matches the pin', () => {
    const manifest = loadRulesManifest();
    expect(
      manifest.schema_version,
      `Rules schema_version drift: vendored rule cases are ${manifest.schema_version} but this ` +
        `repo is pinned to ${RULES_SCHEMA_VERSION}. Take the new fixtures from the app (maintainers), ` +
        `review the replay, then bump RULES_SCHEMA_VERSION.`,
    ).toBe(RULES_SCHEMA_VERSION);
  });

  it('every rule case is present and unmodified (sha256)', () => {
    for (const entry of loadRulesManifest().fixtures) {
      const path = join(RULES_DIR, entry.file);
      expect(existsSync(path), `Missing vendored rule case: ${entry.file}`).toBe(true);
      expect(
        rulesSha256(entry.file),
        `Rule case ${entry.file} sha256 mismatch — vendored copy was modified or is stale.`,
      ).toBe(entry.sha256);
    }
  });

  it('no unexpected rule files outside the manifest', () => {
    const declared = new Set(loadRulesManifest().fixtures.map((e) => e.file));
    declared.add('manifest.json');
    const extra = rulesJsonFiles().filter((f) => !declared.has(f));
    expect(extra, `Unexpected rule files not in manifest: ${extra.join(', ')}`).toEqual([]);
  });

  it('manifest declares exactly the placeholder vocabulary the tests assume', () => {
    expect([...loadRulesManifest().placeholders].sort()).toEqual([...PLACEHOLDERS].sort());
  });
});
