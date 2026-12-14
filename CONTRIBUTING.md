# Contributing to the OrbitMap CLI

Bug reports, fixes and small improvements are welcome. Everyone taking part follows the
[code of conduct](CODE_OF_CONDUCT.md). For a larger change, open an issue first so we
can agree on the direction before you spend time on it.

## Build and test

You need Node.js 20.19+ or 22.12+ and git (the test toolchain needs them; the published CLI runs on Node.js 20 or newer).

```bash
npm ci
npm run verify                        # build + the whole test suite: what CI runs
npx vitest run tests/<file>.test.ts   # one file, while you work
node dist/index.js <command>          # run the CLI you built
```

The tests never touch the network or your own `~/.orbitmap`. The Postgres tests are separate:
`npm run test:pg` starts a throwaway Docker PostgreSQL (or uses `ORBITMAP_TEST_DATABASE_URL`).

## How the code is laid out

- `src/index.ts` registers the commands; each command (`src/commands/`) talks only to a
  `WorkspaceAdapter` and never asks which mode it runs in.
- `CloudAdapter` (`src/adapters/cloud.ts`) is a thin client of the hosted API: the rules are the
  server's.
- `LocalAdapter` (`src/adapters/local/`) serves the two account-free modes over a store: Markdown
  files (`LocalStore`) or your own Postgres (`PgStore`, `src/adapters/postgres/`, schema in
  `migrations/`).
- The rules those two modes enforce live in `src/rules/`, which knows nothing about storage.
- The agent skills and the block `init` writes into `CLAUDE.md` / `AGENTS.md` come from one file,
  `src/agent-instructions.ts`.

More in [docs/architecture.md](docs/architecture.md); decisions are in [docs/adr/](docs/adr/); the
files-mode format is in [docs/files-format.md](docs/files-format.md).

## Contract fixtures

`tests/contract/fixtures/` holds answers recorded from the hosted OrbitMap API, and
`tests/contract/fixtures/rules/` holds the hosted app's verdicts on status changes (refusal codes,
guidance texts, log entries). They are what keeps the CLI, and the files and Postgres modes, in
step with the hosted service. Maintainers refresh them when the service changes; each set has a
`manifest.json` with a `schema_version` and a sha256 per file, and a test fails on any edit.

- A pull request never edits, adds or removes a fixture.
- A command that reads a new response field pins it in `tests/contract/field-contracts.test.ts`
  against the existing fixtures.
- If your change seems to need a fixture that does not exist, or a rule to behave differently from
  the recorded verdict, open an issue first: the fixture has to come from the hosted service.

## Pull requests

1. Branch from `main` and open the pull request against `main`.
2. Add a test for a behaviour nothing protects yet, and run `npm run verify`.
3. Update `README.md` and `docs/` when a command's behaviour changes.
4. Sign off your commits (below). CI checks it.

## Developer Certificate of Origin

We ask for a sign-off instead of a contributor agreement. It says you wrote the change, or may submit
it, under the project's licence: the full text is at <https://developercertificate.org>.

```bash
git commit -s                         # adds "Signed-off-by: Your Name <you@example.com>"
git commit --amend -s --no-edit       # forgot it on the last commit
git rebase --signoff main             # forgot it on the whole branch
```

The e-mail address must be the one your commits use.

## Licence

Contributions are licensed under [Apache-2.0](LICENSE). The name and the logo are not part of the
licence: see [TRADEMARKS.md](TRADEMARKS.md).

## Releasing (maintainers)

1. Change `version` in `package.json` (`npm version <x.y.z> --no-git-tag-version`) and merge it to `main`.
2. Tag that commit `v<x.y.z>` and push the tag.

The release workflow checks that the tag matches `package.json`, runs the tests and publishes to npm
with provenance. No npm token is stored: npm trusts this repository's `release.yml`.
