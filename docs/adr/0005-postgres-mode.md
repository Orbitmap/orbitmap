# ADR 0005 — Postgres mode: one rule layer over a second store

**Status:** accepted, implemented
**Amends:** [ADR 0001](0001-local-mode.md) (the account-free adapter gets a second store),
[ADR 0002](0002-project-scoped-config.md) (a third `mode` value), [ADR 0003](0003-rules-layer.md)
decision 3 (the golden cases are replayed on a second store).

## Context

The CLI is open source and free. Files mode is a solo mode; the cloud is the hosted product. A
team that wants to share one workspace without OrbitMap accounts needs a third option: its own
Postgres database, reached directly by the CLI with each person's own credentials. The workflow
must behave as in the cloud, but the database is not a copy of the hosted service's schema: one
database serves one team, so billing, subscriptions, organisations, auth and notifications have no
place in it.

Files mode already passed the app's golden rule cases (ADR 0003) through the entity modules in
`src/adapters/local/entities/`, which reach storage through `ctx.store`. That seam was not clean:
the entity modules parsed Markdown body sections as data, hard-coded the single local identity,
ran many writes outside the workspace lock, and leaked file paths through the interface.

## Decision

1. **A third mode, `postgres`.** One database = one workspace: no workspace or account columns,
   a one-row `workspace` table. The CLI connects directly — no OrbitMap server in between — and
   the cloud's own database is never reached directly. Any PostgreSQL 13 or newer works, a
   Supabase-hosted one included. OrbitMap's objects live in their own `orbitmap` schema, so a
   database that already holds other tables can host a workspace, and nothing is exposed through
   `public` (Supabase serves `public` over its REST API).
   - `mode: "postgres"` in the project config selects it. The project config also holds a
     non-secret `database` key (host + database name) that picks the matching entry in
     `~/.orbitmap/credentials.json` (written `0600`);
     `ORBITMAP_DATABASE_URL` overrides it, but must name the same database unless
     `ORBITMAP_ALLOW_DATABASE_MISMATCH=1` (one exported for another team would write there). The URL is never written to a committable file and
     never printed — errors mask it; `context`/`doctor` show host and person only.
   - TLS with certificate verification by default; `sslmode=` or `sslrootcert=` in the URL
     override it (a local Docker Postgres has no TLS; RDS needs its CA bundle).
2. **One rule layer, two stores.** `src/rules/` and the entity modules stay the only domain
   code for account-free modes. `ctx.store` becomes a storage-neutral interface; the files
   store and `PgStore` implement it, and `LocalAdapter` (the name predates Postgres mode) runs on
   either. Making the seam real came first and changed no command results:
   - work logs are read and appended per record (`readWorkLog(target)`, `appendWorkLog(…)`),
     whatever the file layout underneath;
   - content is a record field (task description, issue description and resolution, intent
     outcome, mission description, idea and vibe content), not a Markdown body section the
     entity code parses — the files store keeps writing the same Markdown;
   - the current person is a field of the context, not a constant;
   - every adapter method runs inside one `store.transaction('read' | 'write', fn)`;
   - no paths through the interface (store lifecycle methods own scaffold and migrate);
   - the rules replay harness seeds through the interface, not by editing files.
3. **One locking model, per adapter method.** Every adapter write method is one
   `READ COMMITTED` transaction that first takes a namespaced `pg_advisory_xact_lock` on the
   workspace — the analogue of the files `.lock` — so gates, the content guard, task claims and
   `VERSION_CONFLICT` checks run serialised exactly as in files mode. Every adapter read method
   is one `READ ONLY REPEATABLE READ` transaction. The transaction travels in
   `AsyncLocalStorage` (as the files store's `withLock` does) and every query goes through it; a query
   outside it is a bug (it would miss its own writes or deadlock a small pool). A `read` opened
   inside a `write` joins it; a `write` opened inside a `read` is a programming error and throws.
   - Pooler-safe: `lock_timeout` (→ `LOCK_TIMEOUT`), `idle_in_transaction_session_timeout` and
     `orbitmap.client` are set with `SET LOCAL` in each transaction; only transaction-level
     advisory locks are used; no named prepared statements, and no session-level `SET`: what runs outside a transaction
     carries `SET LOCAL search_path` in the same statement batch. PgBouncer/Supavisor pool per user,
     so `session_user` stays correct behind them.
4. **Identity is the database login.** Each person has their own Postgres role
   (`users.db_role`). `BEFORE` triggers stamp every actor column from `session_user`, so a client
   cannot write as someone else; an `AFTER` trigger appends before/after values to `changes`.
   The only client-declared value is the agent-tool label (`SET LOCAL orbitmap.client`, taken
   from the resolved `agent` setting). Roles are identity, not permissions: every member has the
   same rights, and what someone changes with raw SQL is out of OrbitMap's scope — but not who
   did it or when: the triggers force the actor pairs and the timestamps on insert and keep the
   created ones on update, every function — and every CLI transaction — pins
   `search_path = pg_catalog, pg_temp` with qualified names, catalog calls included (no
   temp-table or `public` overload shadowing), log and version ids come from their sequence
   whatever the client sends, and members cannot touch `schema_version` or hard-delete
   documents. Link tables and workspace settings are audited in `changes` too.
   - Membership is a per-workspace role (`orbitmap_m_` + a random suffix, recorded in
     `workspace.member_role`), not a cluster-wide one: the schema's objects are granted to that
     role only, PUBLIC and the Supabase API roles get nothing (also for tables later migrations
     add), and two workspaces on one server stay apart. Restricting `CONNECT` to members is left
     to the operator — `migrate` prints the SQL, because revoking it on a shared database can
     lock other applications out.
   - A copy of the database on the same server carries the same `workspace.member_role`. The server's
     `pg_shdepend` catalog shows that a role holds rights in another database, so nothing has to be
     recorded: `team add|remove` refuse while the role is shared, and `orbitmap db own-role` moves the
     database it runs in to a fresh role. Explicit, because nothing tells the copy from
     the original, and an operator's own SQL may name the role.
   - `team remove` refuses while the person could take access back. That includes the person who created
     the owner's login on managed PostgreSQL 16+: the server gives them an ADMIN membership in it that
     nobody there can revoke. Deactivating them with a warning was rejected: the workspace would
     report a removal that does not hold.
   - In the contract a person is `assigned_user_id`, an integer: `users` gets a stable integer
     identity column for it beside its uuid. There are no agents: `assigned_agent_id` is always
     `null`, and assigning to an agent is refused with `NOT_SUPPORTED_IN_LOCAL_MODE`.
5. **The database clock, the log sequence.** Order comes from the log's sequence id, assigned
   under the workspace lock — that is what the gates read (`readLogSinceLastStatusChange`).
   Timestamps come from the database clock, read after the lock (`clock_timestamp()`), so they
   are comparable across people whose laptop clocks differ; the CLI never sends them. A
   work-log write does not bump its target's `updated_at` (API semantics).
6. **The CLI owns the schema.** Migrations ship in the package (`migrations/NNNN_*.sql`) and
   `workspace.schema_version` records the applied level. Migrating is explicit only:
   `orbitmap db migrate` (and `init` on an empty database) runs it as one transaction holding a
   migration advisory lock and the workspace lock — DDL is transactional in Postgres. A CLI
   never migrates on connect. A level difference refuses only when a migration in between is not
   compatible: each migration declares in its header whether older CLIs may keep using the database
   (`-- @older-cli-ok`; the runner keeps the oldest accepted level in `workspace.min_cli_schema`) and
   whether a CLI that ships it works without it (`-- @older-database-ok`). Strict is the default.
   Refusing means a hint: run `orbitmap db migrate` (or ask the owner), or update the CLI. A role that cannot migrate is refused before any SQL runs.
   `db migrate` also restores the member role, its grants and the memberships of active people when
   they are missing (roles are not part of `pg_dump`); `src/adapters/postgres/member-access.ts` holds that list of rights and a
   test compares it with what the migrations grant.
   Only the owner of the `orbitmap` schema migrates — exactly that role, not a role that merely
   inherits it (a superuser connects as the owner, or with `options=-c role=<owner>` in the URL) — and a pre-existing `orbitmap` schema
   owned by anyone else is refused, so nobody can plant objects for a privileged migration to
   run. Creating the member role needs `CREATEROLE`; without it `migrate` changes nothing and prints
   the SQL for a database admin. Codes are random 6-char codes like the cloud and files mode,
   unique across kinds through an `entity_codes` registry that every entity table references by
   a `(code, kind)` foreign key (insert, redraw on conflict). Enums are `text` + `CHECK`.
7. **What each mode supports.** Postgres adds what a team needs and files mode cannot hold
   safely: document version history (`changelog` becomes meaningful) and documents linked to
   areas (`doc-import --scope`, `doc-share`, `doc-unshare`). Files mode keeps refusing these.
   Orbits are refused in both, with the hint to use an intent. Refusals keep the existing
   `NOT_SUPPORTED_IN_LOCAL_MODE` code — the skills and the contract know it, and "local" there
   means "not the cloud" — but the message names the actual mode.
8. **The `pg` driver is the third runtime dependency** (beside `commander` and `yaml`), imported
   lazily on the first Postgres connection, so files and cloud users pay nothing at startup.
9. **Parity is proven on Postgres too.** The same vendored golden rule cases are replayed on
   `PgStore`, beside the files replay. Postgres tests run against a Docker
   Postgres (`npm run test:pg`) and in CI as a service; when no database is reachable locally
   they print a visible skip notice — never a silent green. The Postgres replay declares the same
   transition-line wording difference as files mode, plus one of its own: no demo mission
   (`init` / `db migrate` seed none — it is first-run marketing content that the cloud seeds only
   through the onboarding scan; the cloud's own fallback `first_intent` guidance applies). New tasks
   are unassigned, as in a cloud team account.

10. **A files workspace moves into Postgres through `init`.** There is no separate command. The work
    is read from a temporary copy (opening an old workspace upgrades its layout in place), checked as
    a whole, and written in one transaction that keeps numbers, links and dates. Dates are the hard
    part: the triggers stamp them, so the transaction disables the stamping triggers, and only those,
    with `ALTER TABLE … DISABLE TRIGGER`, enables them again and checks that every trigger is on
    before it commits. That needs the schema owner, so only the owner can move work. The change
    trail stays on. Moved workspaces are recorded by `workspace_id` in
    `workspace.settings.imported_workspaces`, which every clone of the project can see through the
    database. Older files workspaces count per kind (`TS-000001` and `IS-000001`), so migration 0002
    makes counter numbers unique per kind, while random codes stay unique across kinds.

## Alternatives rejected

- **A copy of the hosted service's schema.** Billing, subscriptions and organisation structure make no
  sense for one team, and the cloud's tables carry RLS and tenancy that a direct connection
  cannot use.
- **A separate `PgAdapter` with SQL per adapter method.** About 80 methods to re-derive, and
  parity re-proven from zero instead of inherited from the files mode replay.
- **A self-hosted OrbitMap server between the CLI and the database.** A server is a deployment a
  small team does not want to run; a direct connection needs nothing but the database.
- **The CLI starting a local Postgres.** Dropped early; a solo user has
  files mode.
- **Identity declared in config.** Anyone could write as anyone; the database login costs one
  role per person and keeps attribution honest even against a hand-edited config.
- **Per-row or optimistic locking only.** Gates read several rows (an intent and all its items);
  without one workspace lock two people could close and reopen around each other. Team
  workspaces are small, so one lock per write is cheap.
- **One transaction per command.** Commands must not branch on the mode and call several adapter
  methods; the adapter method is the unit both stores can honour.
- **Client timestamps.** Clock skew between laptops would make the times of two people's
  entries incomparable.
- **Migrating on connect.** One member's CLI update would silently change the whole team's
  database.
- **Importing through the store's own methods.** The triggers would give every record the date of the
  import, and each record costs several round trips.
- **Importing with `session_replication_role = replica`.** It needs a superuser, which managed
  databases do not give.
- **A setting that tells the triggers to keep the dates they are given.** It would let every member
  forge dates for good, for a one-time job.
- **Skipping records that cannot be imported.** It loses work without a word; the move is refused with
  the whole list instead.

## Consequences

- The store seam touched most entity modules but left every files-mode result unchanged. Files
  mode gained real write transactions as a side effect, so `LOCK_TIMEOUT` is possible on commands
  that never hit it before.
- An unknown `mode` is a hard error (`UNSUPPORTED_MODE`). A teammate on a very old CLI that
  predates that check falls through to the cloud on a Postgres project; the user guide requires
  every member to run a CLI with Postgres mode.
- A rule change in the app has two replays to pass in the CLI: files and Postgres.
- Every member needs a Postgres login. Managed providers (Neon, RDS, Supabase) often restrict
  `CREATEROLE`; `orbitmap db migrate` and `orbitmap team add` then print the SQL for the database
  admin instead of failing.
- Attribution cannot be forged with SQL, so seeding a test database with chosen timestamps (the
  golden-case replay) is a test-only path: the schema owner disables the triggers there.
- The security boundary is the database: anyone with write access can bypass the CLI with SQL.
  The user guide says what the login protects (attribution) and what it does not (rules, rights).
- The schema starts with `migrations/0001_init.sql`; every later change is a new numbered migration.
- The cloud data model and the Agent API contract are unchanged.
