# Consumer Contract Tests — OrbitMap Agent API (CLI / Node)

The OrbitMap CLI is a thin Node client over the hosted OrbitMap Agent API
(`/api/agent/*`). `OrbitMapClient.request()` returns the **raw response body** (it does not
unwrap `data`), and each command in `src/commands/*` reads specific fields out of
it. So response-shape drift in the provider only breaks us where a **command
reads a field**. These tests pin exactly that surface, offline, against the
provider's published goldens.

## Layout

| Path | What it does |
|------|--------------|
| `fixtures/` | Vendored golden artifact: 101 normalized response bodies + `manifest.json`, pinned to a `schema_version`. Recorded answers of the hosted API, refreshed by maintainers. |
| `fixtures/rules/` | Vendored golden RULE CASES (106 files + its own `manifest.json`, `schema_version` 1.0.0, independent of the Agent set): a storage-neutral state plus one request, and the app's refusal code, guidance text and authored log entries. |
| `fixtures.ts` | `PINNED_SCHEMA_VERSION`, `RULES_SCHEMA_VERSION` (pins `fixtures/rules/`), fixture loaders, path/walk helpers. |
| `rules-replay-files.test.ts` | Replays every rule case end to end on a fresh files workspace through the LocalAdapter (the store-agnostic driver `rules-replay-store.ts` + the files `ReplayTarget` in `rules-replay-files-target.ts`; `rules-replay-store-guard.test.ts` keeps the driver free of files-store imports, so a Postgres target only adds a target); the allowed differences (transition-line wording, actor name, no demo) are listed with a reason. |
| `fixtures-integrity.test.ts` | Fails loudly on `schema_version` drift; verifies every fixture's sha256 against the manifest (both sets); rejects unexpected/unlisted goldens. |
| `envelope.test.ts` | The three response-envelope shapes + the billing 402/429 flat-error divergence, exercised through the real `OrbitMapClient.request`. |
| `field-contracts.test.ts` | Every field the command layer reads must exist in the golden it parses; `display_number` prefix contract; the orbit `items`/`summary` divergence. |
| `commands.test.ts` | The real command functions parse the goldens end to end (table + `--json`), **once per adapter**: mocked-fetch CloudAdapter and LocalAdapter on a tmpdir workspace. |
| `field-contracts.ts` | The `FIELD_CONTRACTS` table itself, shared by the fixture check and the LocalAdapter run. |
| `local-harness.ts` | Throwaway local workspace + one seeder per golden (seeds through the adapter's own write surface). |
| `normalise.ts` | The value normaliser: collapses uuids/timestamps/entity numbers/identity text to tokens on both sides, plus the declared-divergence mechanism. |
| `local-unsupported.test.ts` | The surfaces files mode does not offer (`docs/files-format.md`, "Not in files mode"), asserted to fail with `NOT_SUPPORTED_IN_LOCAL_MODE` (never skipped). |

## Dual-adapter runs

Each case in `commands.test.ts` is declared once and executed against both adapters:

- **cloud** — `fetch` mocked with the golden; `--json` asserts byte equality.
- **local** — `ORBITMAP_MODE=local` + `ORBITMAP_WORKSPACE=<tmpdir>`; `fetch` throws if
  called; `--json` compares both envelopes through `normalise.ts`, so key sets, nesting,
  enums, nullability, counts and `display_number` prefixes are asserted while server-only
  values are tokenised. Every `FIELD_CONTRACTS` path for that fixture must also resolve
  in the local envelope.

Local mode legitimately differs from the provider in a handful of fields; each one is
declared as a `Divergence` (path + reason) on the case and dropped from **both** sides,
so it is reviewable instead of invisible. Fixtures are never edited.

## Running

```sh
npm ci
npx vitest run tests/contract     # offline, no credentials
```

These run in CI on every push/PR (`.github/workflows/ci.yml`).

## When a provider change lands (schema_version bump)

1. A maintainer copies the new goldens here from the hosted app.
2. Review the golden diff and update the field mappings in
   `FIELD_CONTRACTS` in `field-contracts.ts` if any read changed.
3. Bump `PINNED_SCHEMA_VERSION` in `fixtures.ts` (and `RULES_SCHEMA_VERSION` when the
   `rules/` set's own version moved).
4. `npx vitest run tests/contract`.

## Known divergences (pinned, not bugs in these tests)

- **Billing 402/429**: the provider returns a flat
  `{ error: "<string>", message }` instead of the standard envelope. The CLI's
  `isApiErrorBody()` rejects it, so `request()` degrades to a generic
  `HTTP_ERROR` and drops the billing message. Pinned in `envelope.test.ts`.
- **`orbit items`**: `src/commands/orbit.ts` reads `data.items[]` + `data.summary`,
  but the provider returns a flat `data.{tasks,issues,vibes,documents}`. The
  command reads keys the provider never sends. Pinned in `field-contracts.test.ts`.
