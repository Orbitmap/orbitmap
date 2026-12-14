-- OrbitMap shared Postgres workspace — initial schema (ADR 0005).
-- Applied by `migrate()` in src/adapters/postgres/migrations.ts, which sets
-- workspace.schema_version; never edit a released migration — add the next numbered one.
--
-- One database = one workspace. People only (no agents table); the agent tool is an optional
-- free-text `client` label next to every actor FK. Documents keep a full version
-- history and link to areas, no link = workspace-wide. No orbits.
-- Field set mirrors the CLI files mode (src/adapters/local/types.ts) so the
-- same adapter contract and src/rules/ apply.
--
-- Conventions
--   * schema: every object lives in schema `orbitmap`, never `public` (a database may already
--     have its own `users`/`tasks`). migrate() creates the schema itself (refusing one that
--     already exists and is not an empty schema of the migrating login) and runs this file with
--     search_path = pg_catalog, pg_temp: EVERY OrbitMap name below is qualified `orbitmap.` and
--     the schema is never on the path, so nothing in it can shadow a built-in. New migrations
--     must do the same. Requires PostgreSQL >= 13 (gen_random_uuid() is built in — no extension).
--     After each migration the runner appends the lockdown snippet (LOCKDOWN_SQL in
--     migrations.ts): PUBLIC and the Supabase API roles lose everything in the schema, and
--     default privileges give members SELECT/INSERT/UPDATE on tables created later (a later
--     migration must REVOKE what a new table must not have, e.g. UPDATE on an append-only one).
--   * ids: uuid; the CLI supplies uuid v7 (time-ordered, like the cloud); default v4 as fallback.
--   * entity codes: random 6 chars from the cloud charset, like files mode and the cloud
--     (`TS-a2b3c4`); the table implies the prefix. Uniqueness ACROSS kinds (a bare code must
--     stay unambiguous) is enforced by the entity_codes registry, inserted first in the same
--     transaction; a unique violation (23505) means: draw a new code. The domain also accepts
--     legacy files-mode codes (`000001`) in case a files workspace is ever imported.
--   * enums: text + CHECK, not CREATE TYPE — a new value is a one-line migration.
--   * timestamps: timestamptz from the DATABASE clock (DEFAULT clock_timestamp(); updated_at =
--     clock_timestamp() in the UPDATE — read after the workspace lock, ADR 0005 §5; the log
--     order is work_logs.id, not the timestamp), never from a client — team members' clocks differ and close gates order by
--     time. A log write must NOT bump the target's updated_at (API semantics).
--   * identity = the database login: each person has their own Postgres
--     role (users.db_role), so nobody can write as someone else. current_actor() maps
--     session_user to users.id; BEFORE triggers stamp every actor column from it (a value the
--     client sends is overwritten), and an AFTER trigger appends each change to `changes`.
--     Only the agent-tool label is client-declared:
--       SET LOCAL orbitmap.client = 'claude-code';   -- at the start of a write transaction
--   * actor columns: `<role>_by uuid REFERENCES orbitmap.users` + `<role>_client text NULL`.
--   * locking (ONE model): every adapter write op is one READ COMMITTED transaction that first
--     takes pg_advisory_xact_lock(<orbitmap namespace>, 0) — the workspace-wide analogue of
--     the files-mode .lock — so gates, the content guard, claims and VERSION_CONFLICT checks
--     run serialised exactly as in files mode. lock_timeout maps to LOCK_TIMEOUT. Read-only
--     commands run in one READ ONLY REPEATABLE READ transaction (consistent multi-query view).
--   * deletes: RESTRICT everywhere except vibes and pure link tables; nothing in the product
--     hard-deletes planning entities (cancel/archive instead).
--   * schema version lives in workspace.schema_version; the CLI owns migrations.
--     workspace.min_cli_schema is the oldest CLI schema level that may still use the database,
--     so an additive migration does not force the whole team to update at once. A migration
--     declares its compatibility with header lines the runner reads (ADR 0005 decision 6), each
--     written at the start of a line as `-- @<flag>`; a migration without a flag is strict in
--     that direction (this one is strict both ways):
--       @older-cli-ok        a CLI that does not know the migration may keep using the database
--       @older-database-ok   a CLI that ships the migration still works on a database without it

-- Entity code domain: 6 chars of abcdefghjkmnpqrstuvwxyz23456789 (no 0/o/1/l/i).
CREATE DOMAIN orbitmap.entity_code AS text
  CHECK (VALUE ~ '^[a-z0-9]{6}$');   -- new codes use only a-hjkmnp-z2-9 (CLI generator)

-- ── 1. workspace (exactly one row) ─────────────────────────────────────────
CREATE TABLE orbitmap.workspace (
  singleton       boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  workspace_id    uuid        NOT NULL DEFAULT gen_random_uuid(),
  name            text        NOT NULL,
  slug            text        NOT NULL,
  description     text        NOT NULL DEFAULT '',
  settings        jsonb       NOT NULL DEFAULT '{}',
  default_area_id uuid,       -- FK added after areas exists
  schema_version  integer     NOT NULL,
  member_role     text        NOT NULL,   -- this database's member role (see "Roles" below)
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The oldest CLI schema level that may use this database. Maintained by the runner after
  -- every migration; members cannot write it (see the column grants below).
  min_cli_schema  integer     NOT NULL DEFAULT 1
);
-- The row exists from the first migration (name/slug are placeholders until `init` names the
-- workspace) so schema_version always has a home; migrate() sets it to the applied level.
-- migrate() hands the member role name over as the transaction-local setting orbitmap.member_role.
INSERT INTO orbitmap.workspace (name, slug, schema_version, member_role)
VALUES ('workspace', 'workspace', 1, current_setting('orbitmap.member_role'));

-- ── 2. users ───────────────────────────────────────────────────────────────
CREATE TABLE orbitmap.users (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  number         integer     NOT NULL UNIQUE GENERATED ALWAYS AS IDENTITY,  -- the contract's integer user_id / assigned_user_id (ADR 0005 §4)
  name           text        NOT NULL,
  email         text        NOT NULL,
  db_role        text        NOT NULL UNIQUE,   -- the person's Postgres login role
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  deactivated_at timestamptz            -- kept for history; never deleted
);
CREATE UNIQUE INDEX users_email_uniq ON orbitmap.users (lower(email));

-- ── Function conventions ───────────────────────────────────────────────────
-- EVERY function pins `SET search_path = pg_catalog, pg_temp` (pg_temp explicitly LAST) and
-- schema-qualifies every OrbitMap object it touches: without that, a member could shadow
-- `users`/`changes` with a TEMP table (pg_temp is searched first for relations) and hijack the
-- SECURITY DEFINER functions. New functions in later migrations must do the same.

-- The person behind this connection. Refuses unknown or deactivated logins.
CREATE FUNCTION orbitmap.current_actor() RETURNS uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor uuid;
BEGIN
  SELECT u.id INTO actor FROM orbitmap.users u WHERE u.db_role = session_user AND u.deactivated_at IS NULL;
  IF actor IS NULL THEN
    RAISE EXCEPTION 'login % is not an active OrbitMap user in this workspace', session_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN actor;
END $$;

-- The agent tool named by this transaction, if any (client-declared label). Untrusted input:
-- capped, control characters (escape sequences, newlines) stripped, trimmed, at most 64 chars.
CREATE FUNCTION orbitmap.current_client() RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT nullif(left(btrim(regexp_replace(left(coalesce(current_setting('orbitmap.client', true), ''), 1024),
                                          '[\u0001-\u001f\u007f-\u009f]', '', 'g')), 64), '')
$$;

-- BEFORE trigger: actor and time columns are the database's, never the client's.
-- Args: created-by column, created-client column, updated-by column, updated-client column,
-- created-at column, updated-at column ('' = the table has none).
--   INSERT: every named column is stamped (actor from the login, times from clock_timestamp()).
--   UPDATE: the created-* columns (and created_at) are restored from OLD — immutable; the
--           updated-* columns and updated_at are stamped. `id` is immutable too (restored).
-- Whatever a member writes into these columns is overwritten (silently corrected).
CREATE FUNCTION orbitmap.stamp_actor() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  patch jsonb := '{}';
  actor uuid := orbitmap.current_actor();
  client text := orbitmap.current_client();
  ts timestamptz := clock_timestamp();
  old_row jsonb;
  i int;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF TG_ARGV[0] <> '' THEN patch := patch || jsonb_build_object(TG_ARGV[0], actor); END IF;
    IF TG_ARGV[1] <> '' THEN patch := patch || jsonb_build_object(TG_ARGV[1], client); END IF;
    IF TG_ARGV[4] <> '' THEN patch := patch || jsonb_build_object(TG_ARGV[4], ts); END IF;
  ELSE
    old_row := to_jsonb(OLD);
    IF old_row ? 'id' THEN patch := patch || jsonb_build_object('id', old_row -> 'id'); END IF;
    FOR i IN 0..1 LOOP
      IF TG_ARGV[i] <> '' THEN patch := patch || jsonb_build_object(TG_ARGV[i], old_row -> TG_ARGV[i]); END IF;
    END LOOP;
    IF TG_ARGV[4] <> '' THEN patch := patch || jsonb_build_object(TG_ARGV[4], old_row -> TG_ARGV[4]); END IF;
  END IF;
  IF TG_ARGV[2] <> '' THEN patch := patch || jsonb_build_object(TG_ARGV[2], actor); END IF;
  IF TG_ARGV[3] <> '' THEN patch := patch || jsonb_build_object(TG_ARGV[3], client); END IF;
  IF TG_ARGV[5] <> '' THEN patch := patch || jsonb_build_object(TG_ARGV[5], ts); END IF;
  NEW := jsonb_populate_record(NEW, patch);
  RETURN NEW;
END $$;

-- ── entity_codes (cross-kind uniqueness of codes, ENFORCED) ─────────────────
-- Every entity table carries a constant generated `kind` and a composite FK
-- (code, kind) -> entity_codes(code, kind): a row cannot exist, nor change its code, without
-- a registry row of its own kind, and `code` is unique across kinds (the registry's key).
CREATE TABLE orbitmap.entity_codes (
  code orbitmap.entity_code PRIMARY KEY,
  kind text        NOT NULL CHECK (kind IN ('task','issue','idea','vibe','intent','mission')),
  UNIQUE (code, kind)
);

-- ── 3. areas ───────────────────────────────────────────────────────────────
CREATE TABLE orbitmap.areas (
  id                          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                        text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name                        text        NOT NULL,
  description                 text        NOT NULL DEFAULT '',
  git_url                     text,
  default_branch              text        NOT NULL DEFAULT 'main',
  agent_instructions_template text,
  settings                    jsonb       NOT NULL DEFAULT '{}',
  created_by                  uuid        NOT NULL REFERENCES orbitmap.users,
  created_at                  timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at                  timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE orbitmap.workspace
  ADD CONSTRAINT workspace_default_area_fk FOREIGN KEY (default_area_id) REFERENCES orbitmap.areas;

-- ── 4. missions ────────────────────────────────────────────────────────────
CREATE TABLE orbitmap.missions (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code           orbitmap.entity_code NOT NULL UNIQUE,
  kind text GENERATED ALWAYS AS ('mission') STORED NOT NULL,
  name           text        NOT NULL,
  status         text        NOT NULL DEFAULT 'new'
                 CHECK (status IN ('new','active','completed','cancelled','archived')),
  outcome        text,
  description    text        NOT NULL DEFAULT '',
  start_date     date,
  end_date       date,
  sort_order     integer     NOT NULL DEFAULT 0,
  created_by     uuid        NOT NULL REFERENCES orbitmap.users,
  created_client text,
  updated_by     uuid        NOT NULL REFERENCES orbitmap.users,
  updated_client text,
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);
ALTER TABLE orbitmap.missions ADD CONSTRAINT missions_code_registry
  FOREIGN KEY (code, kind) REFERENCES orbitmap.entity_codes (code, kind);
-- At most one active mission (files-mode / cloud rule).
CREATE UNIQUE INDEX missions_one_active ON orbitmap.missions ((true)) WHERE status = 'active';

-- ── 5. intents ─────────────────────────────────────────────────────────────
CREATE TABLE orbitmap.intents (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code             orbitmap.entity_code NOT NULL UNIQUE,
  kind text GENERATED ALWAYS AS ('intent') STORED NOT NULL,
  name             text        NOT NULL,
  status           text        NOT NULL DEFAULT 'new'
                   CHECK (status IN ('new','design','plan','build','in_review','done','cancelled')),
  outcome          text        NOT NULL DEFAULT '',   -- the outcomes list (files: the body)
  design           text,
  plan             text,
  mission_id       uuid        REFERENCES orbitmap.missions,
  mission_position integer,
  roadmap_priority text        NOT NULL DEFAULT 'parking lot'
                   CHECK (roadmap_priority IN ('parking lot','candidate','roadmap','mission','done')),
  assigned_user_id uuid        REFERENCES orbitmap.users,
  created_by       uuid        NOT NULL REFERENCES orbitmap.users,
  created_client   text,
  updated_by       uuid        NOT NULL REFERENCES orbitmap.users,
  updated_client   text,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE orbitmap.intents ADD CONSTRAINT intents_code_registry
  FOREIGN KEY (code, kind) REFERENCES orbitmap.entity_codes (code, kind);
CREATE INDEX intents_mission_idx ON orbitmap.intents (mission_id);
CREATE INDEX intents_status_idx  ON orbitmap.intents (status);

-- ── 6. intent_areas ────────────────────────────────────────────────────────
CREATE TABLE orbitmap.intent_areas (
  intent_id uuid NOT NULL REFERENCES orbitmap.intents ON DELETE CASCADE,
  area_id   uuid NOT NULL REFERENCES orbitmap.areas,
  PRIMARY KEY (intent_id, area_id)
);
CREATE INDEX intent_areas_area_idx ON orbitmap.intent_areas (area_id);

-- ── 7. tasks ───────────────────────────────────────────────────────────────
CREATE TABLE orbitmap.tasks (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code               orbitmap.entity_code NOT NULL UNIQUE,
  kind text GENERATED ALWAYS AS ('task') STORED NOT NULL,
  area_id            uuid        NOT NULL REFERENCES orbitmap.areas,
  title              text        NOT NULL,
  description        text        NOT NULL DEFAULT '',
  status             text        NOT NULL DEFAULT 'backlog'
                     CHECK (status IN ('backlog','todo','in_progress','in_review',
                                       'review_changes','done','blocked','cancelled')),
  priority           text        NOT NULL DEFAULT 'medium'
                     CHECK (priority IN ('critical','high','medium','low')),
  intent_id          uuid        REFERENCES orbitmap.intents,
  mission_id         uuid        REFERENCES orbitmap.missions,
  mission_position   integer,
  assigned_user_id   uuid        REFERENCES orbitmap.users,
  branch_name        text,
  delivery_status    text        CHECK (delivery_status IN ('on_branch','merged','released')),
  estimated_effort   text,
  sort_order         integer     NOT NULL DEFAULT 0,
  agent_instructions text,
  created_by         uuid        NOT NULL REFERENCES orbitmap.users,
  created_client     text,
  updated_by         uuid        NOT NULL REFERENCES orbitmap.users,
  updated_client     text,
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- An item hangs off an intent OR is pinned directly to a mission, never both.
  parent_task_id     uuid        REFERENCES orbitmap.tasks,
  -- Kept for parity: the cloud and the golden rule cases still have parent tasks
  -- (parent-completion gate); drop together with the cloud's removal.
  CHECK (intent_id IS NULL OR mission_id IS NULL),
  CHECK (parent_task_id IS DISTINCT FROM id)
);
ALTER TABLE orbitmap.tasks ADD CONSTRAINT tasks_code_registry
  FOREIGN KEY (code, kind) REFERENCES orbitmap.entity_codes (code, kind);
-- "Next task" pick (rule 8, cli src/adapters/local/rules.ts) runs inside the write lock:
-- candidates are `todo` tasks of the area, unassigned or assigned to the caller, ordered by
-- sort_order, created_at; the pick, the status change and its status_change log are one
-- transaction, so two people never claim the same task.
CREATE INDEX tasks_area_status_idx ON orbitmap.tasks (area_id, status, sort_order);
CREATE INDEX tasks_intent_idx      ON orbitmap.tasks (intent_id);
CREATE INDEX tasks_mission_idx     ON orbitmap.tasks (mission_id);
CREATE INDEX tasks_assignee_idx    ON orbitmap.tasks (assigned_user_id);
CREATE INDEX tasks_parent_idx      ON orbitmap.tasks (parent_task_id);

-- ── 8. task_relationships ──────────────────────────────────────────────────
CREATE TABLE orbitmap.task_relationships (
  task_id         uuid NOT NULL REFERENCES orbitmap.tasks ON DELETE CASCADE,
  related_task_id uuid NOT NULL REFERENCES orbitmap.tasks ON DELETE CASCADE,
  type            text NOT NULL CHECK (type IN ('depends_on','related')),
  PRIMARY KEY (task_id, related_task_id, type),
  CHECK (task_id <> related_task_id)
);
CREATE INDEX task_relationships_related_idx ON orbitmap.task_relationships (related_task_id);

-- ── 9. issues ──────────────────────────────────────────────────────────────
CREATE TABLE orbitmap.issues (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code              orbitmap.entity_code NOT NULL UNIQUE,
  kind text GENERATED ALWAYS AS ('issue') STORED NOT NULL,
  area_id           uuid        REFERENCES orbitmap.areas,      -- NULL = workspace-level issue
  title             text        NOT NULL,
  description       text        NOT NULL DEFAULT '',
  status            text        NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','backlog','investigating','resolved','wont_fix','duplicate')),
  severity          text        NOT NULL DEFAULT 'medium'
                    CHECK (severity IN ('critical','high','medium','low')),
  delivery_status   text        CHECK (delivery_status IN ('on_branch','merged','released')),
  intent_id         uuid        REFERENCES orbitmap.intents,
  mission_id        uuid        REFERENCES orbitmap.missions,
  mission_position  integer,
  related_task_id   uuid        REFERENCES orbitmap.tasks,
  resolved_task_id  uuid        REFERENCES orbitmap.tasks,
  resolution        text,                               -- files: `## Resolution`
  metadata          jsonb       NOT NULL DEFAULT '{}',
  assigned_user_id  uuid        REFERENCES orbitmap.users,
  reported_by       uuid        NOT NULL REFERENCES orbitmap.users,
  reported_client   text,
  resolved_by       uuid        REFERENCES orbitmap.users,
  resolved_at       timestamptz,
  resolved_client   text,
  updated_by        uuid        NOT NULL REFERENCES orbitmap.users,
  updated_client    text,
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (intent_id IS NULL OR mission_id IS NULL),
  -- delivery_status only with or on top of `resolved` (API 10.12.0); cleared on reopen.
  CHECK (delivery_status IS NULL OR status = 'resolved')
);
ALTER TABLE orbitmap.issues ADD CONSTRAINT issues_code_registry
  FOREIGN KEY (code, kind) REFERENCES orbitmap.entity_codes (code, kind);
CREATE INDEX issues_area_status_idx ON orbitmap.issues (area_id, status);
CREATE INDEX issues_intent_idx      ON orbitmap.issues (intent_id);
CREATE INDEX issues_mission_idx     ON orbitmap.issues (mission_id);

-- ── 10. ideas ──────────────────────────────────────────────────────────────
CREATE TABLE orbitmap.ideas (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code             orbitmap.entity_code NOT NULL UNIQUE,
  kind text GENERATED ALWAYS AS ('idea') STORED NOT NULL,
  title            text,                               -- ideas may be content-only
  content          text        NOT NULL DEFAULT '',
  status           text        NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','accepted','used','rejected')),
  priority         text        NOT NULL DEFAULT 'medium'
                   CHECK (priority IN ('critical','high','medium','low')),
  mission_id       uuid        REFERENCES orbitmap.missions,
  mission_position integer,
  assigned_user_id uuid        REFERENCES orbitmap.users,
  metadata         jsonb       NOT NULL DEFAULT '{}',
  created_by       uuid        NOT NULL REFERENCES orbitmap.users,
  created_client   text,
  updated_by       uuid        NOT NULL REFERENCES orbitmap.users,
  updated_client   text,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (btrim(content) <> '')                         -- content is required; title optional
);
ALTER TABLE orbitmap.ideas ADD CONSTRAINT ideas_code_registry
  FOREIGN KEY (code, kind) REFERENCES orbitmap.entity_codes (code, kind);
CREATE INDEX ideas_mission_idx ON orbitmap.ideas (mission_id);

-- ── 11. idea_areas ─────────────────────────────────────────────────────────
CREATE TABLE orbitmap.idea_areas (
  idea_id uuid NOT NULL REFERENCES orbitmap.ideas ON DELETE CASCADE,
  area_id uuid NOT NULL REFERENCES orbitmap.areas,
  PRIMARY KEY (idea_id, area_id)
);
CREATE INDEX idea_areas_area_idx ON orbitmap.idea_areas (area_id);

-- ── 12. vibes ──────────────────────────────────────────────────────────────
CREATE TABLE orbitmap.vibes (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code       orbitmap.entity_code NOT NULL UNIQUE,
  kind text GENERATED ALWAYS AS ('vibe') STORED NOT NULL,
  area_id    uuid        NOT NULL REFERENCES orbitmap.areas,
  type       text        NOT NULL DEFAULT 'note'
             CHECK (type IN ('note','code_change','decision','discovery','idea','exploration','fix')),
  title      text,
  content    text        NOT NULL,
  metadata   jsonb       NOT NULL DEFAULT '{}',
  task_id    uuid        REFERENCES orbitmap.tasks ON DELETE SET NULL,
  author_id  uuid        NOT NULL REFERENCES orbitmap.users,
  client     text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE orbitmap.vibes ADD CONSTRAINT vibes_code_registry
  FOREIGN KEY (code, kind) REFERENCES orbitmap.entity_codes (code, kind);
CREATE INDEX vibes_area_created_idx ON orbitmap.vibes (area_id, created_at DESC);
CREATE INDEX vibes_task_idx         ON orbitmap.vibes (task_id);

-- ── 13. work_logs ──────────────────────────────────────────────────────────
-- Append-only. Exactly one target, like the cloud.
CREATE TABLE orbitmap.work_logs (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id    uuid        REFERENCES orbitmap.tasks,
  intent_id  uuid        REFERENCES orbitmap.intents,
  mission_id uuid        REFERENCES orbitmap.missions,
  issue_id   uuid        REFERENCES orbitmap.issues,
  type       text        NOT NULL
             CHECK (type IN ('note','code_change','decision','blocker',          -- caller-written
                             'status_change','outcomes_change','membership_change')), -- system-written
  content    text        NOT NULL CHECK (btrim(content) <> ''),
  metadata   jsonb,                                   -- e.g. {from, to} on status_change
  author_id  uuid        NOT NULL REFERENCES orbitmap.users,
  client     text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT work_logs_one_target CHECK (num_nonnulls(task_id, intent_id, mission_id, issue_id) = 1)
);
CREATE INDEX work_logs_task_idx    ON orbitmap.work_logs (task_id, id)    WHERE task_id    IS NOT NULL;
CREATE INDEX work_logs_intent_idx  ON orbitmap.work_logs (intent_id, id)  WHERE intent_id  IS NOT NULL;
CREATE INDEX work_logs_mission_idx ON orbitmap.work_logs (mission_id, id) WHERE mission_id IS NOT NULL;
CREATE INDEX work_logs_issue_idx   ON orbitmap.work_logs (issue_id, id)   WHERE issue_id   IS NOT NULL;

-- ── 14. documents ──────────────────────────────────────────────────────────
CREATE TABLE orbitmap.documents (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  slug           text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  title          text        NOT NULL,
  type           text        NOT NULL DEFAULT 'other'
                 CHECK (type IN ('spec','architecture','api','guide','decision','changelog','other')),
  status         text        NOT NULL DEFAULT 'published'
                 CHECK (status IN ('draft','published','archived')),
  version        integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  content        text        NOT NULL,               -- current version, denormalised for reads
  context        text,                               -- `when_to_use` in the API
  source_path    text,
  created_by     uuid        NOT NULL REFERENCES orbitmap.users,
  created_client text,
  updated_by     uuid        NOT NULL REFERENCES orbitmap.users,
  updated_client text,
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at     timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Optimistic concurrency, replaces the files-mode .lock + base_version check:
--   UPDATE documents SET content=$c, version=version+1, ... WHERE id=$id AND version=$base
--   → 0 rows = VERSION_CONFLICT; in the same transaction INSERT INTO document_versions.
-- Import inserts version 1 into document_versions too.

-- ── 15. document_versions ──────────────────────────────────────────────────
-- kind 'content' = a new body (version bumps); 'lifecycle' = metadata/status change with an
-- optional changelog and no new body (the cloud's document-version semantics).
CREATE TABLE orbitmap.document_versions (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id uuid        NOT NULL REFERENCES orbitmap.documents ON DELETE RESTRICT,  -- history is never cascaded away
  version     integer     NOT NULL CHECK (version >= 1),
  kind        text        NOT NULL DEFAULT 'content' CHECK (kind IN ('content','lifecycle')),
  title       text        NOT NULL,
  content     text,                                   -- NULL for lifecycle rows
  changelog   text,
  author_id   uuid        NOT NULL REFERENCES orbitmap.users,
  client      text,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind = 'content') = (content IS NOT NULL))
);
CREATE UNIQUE INDEX document_versions_content_uniq
  ON orbitmap.document_versions (document_id, version) WHERE kind = 'content';

-- ── 16. document_areas ─────────────────────────────────────────────────────
-- No row for a document = workspace-wide (cloud semantics; `--scope workspace`).
CREATE TABLE orbitmap.document_areas (
  document_id uuid NOT NULL REFERENCES orbitmap.documents ON DELETE CASCADE,
  area_id     uuid NOT NULL REFERENCES orbitmap.areas,
  PRIMARY KEY (document_id, area_id)
);
CREATE INDEX document_areas_area_idx ON orbitmap.document_areas (area_id);

-- ── 17. changes (every change shows the person and the agent tool) ──────────
-- Append-only, written by trigger; the actor comes from the login (current_actor()).
-- People changes (users: add, remove, restore) are recorded too, under entity 'users'. An
-- administrator may run the SQL `team add` prints with a login that is no OrbitMap person (a
-- superuser, the provider's console): such a change has no actor_id, and its login is kept in
-- the diff as `by_login`. Every other entity always has an actor.
-- The cloud keeps the same shape: old/new per changed field.
--   insert: diff = {}                              (the row itself is the new state)
--   update: diff = {"col": {"old": …, "new": …}}   for every changed column
--   delete: diff = the whole old row               (a delete loses nothing — for documents too,
--                                                   `content` included)
-- documents.content is left out of insert/update diffs: its history is document_versions.
--
-- Link tables (no id of their own) are recorded under their own table name:
--   entity    = the link table ('intent_areas', 'idea_areas', 'task_relationships', 'document_areas')
--   entity_id = the OWNING entity's id (intent_id / idea_id / task_id / document_id)
--   insert / delete: diff = the whole link row, e.g. {"intent_id": …, "area_id": …}
--   update (key change): diff = {"col": {"old": …, "new": …}}
-- The `workspace` row is recorded as entity 'workspace', entity_id = workspace_id, for updates of
-- name/slug/description/settings/default_area_id (not schema_version: the migration runner is
-- no OrbitMap user).
-- Retention: kept forever unless workspace.settings.changes_retention_days is set; pruning
-- is an owner-run CLI command (the cloud prunes after 90 days).
CREATE TABLE orbitmap.changes (
  id        bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity    text        NOT NULL,             -- table name
  entity_id uuid        NOT NULL,
  action    text        NOT NULL CHECK (action IN ('insert','update','delete')),
  diff      jsonb       NOT NULL DEFAULT '{}',
  actor_id  uuid        REFERENCES orbitmap.users,
  client    text,
  at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT changes_actor_known CHECK (actor_id IS NOT NULL OR entity = 'users')
);
CREATE INDEX changes_entity_idx ON orbitmap.changes (entity, entity_id, id);
CREATE INDEX changes_actor_idx  ON orbitmap.changes (actor_id, at DESC);

-- Optional trigger argument: the id column (default 'id'; the workspace row uses 'workspace_id').
CREATE FUNCTION orbitmap.record_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor   uuid := orbitmap.current_actor();
  skipped text[] := ARRAY['updated_at','updated_by','updated_client']
                    || CASE WHEN TG_TABLE_NAME = 'documents' THEN ARRAY['content'] ELSE ARRAY[]::text[] END;
  diff    jsonb := '{}';
  row_id  uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT coalesce(jsonb_object_agg(n.key, jsonb_build_object('old', o.value, 'new', n.value)), '{}')
      INTO diff
    FROM jsonb_each(to_jsonb(NEW)) n JOIN jsonb_each(to_jsonb(OLD)) o USING (key)
    WHERE n.value IS DISTINCT FROM o.value AND n.key <> ALL (skipped);
    -- documents: a content-only edit still records that the content changed (old/new omitted).
    -- (via jsonb: PL/pgSQL does not short-circuit, and other tables have no `content`)
    IF TG_TABLE_NAME = 'documents'
       AND to_jsonb(NEW)->'content' IS DISTINCT FROM to_jsonb(OLD)->'content' THEN
      diff := diff || jsonb_build_object('content',
                jsonb_build_object('version', to_jsonb(NEW)->'version'));
    END IF;
    IF diff = '{}' THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'DELETE' THEN
    -- a deleted document keeps its content in the trail (the only copy besides document_versions)
    diff := to_jsonb(OLD) - ARRAY['updated_at','updated_by','updated_client'];
  END IF;
  row_id := (CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END ->> coalesce(TG_ARGV[0], 'id'))::uuid;
  INSERT INTO orbitmap.changes (entity, entity_id, action, diff, actor_id, client)
  VALUES (TG_TABLE_NAME, row_id, lower(TG_OP), diff, actor, orbitmap.current_client());
  RETURN coalesce(NEW, OLD);
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['areas','missions','intents','tasks','issues','ideas','vibes','documents'] LOOP
    EXECUTE format('CREATE TRIGGER %I_changes AFTER INSERT OR UPDATE OR DELETE ON orbitmap.%I
                    FOR EACH ROW EXECUTE FUNCTION orbitmap.record_change()', t, t);
  END LOOP;
END $$;
-- Link rows: AFTER trigger, same actor check as every other write. TG_ARGV[0] = the column
-- naming the owning entity (see the representation above).
CREATE FUNCTION orbitmap.record_link_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor uuid := orbitmap.current_actor();
  diff  jsonb;
  row_id uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    diff := to_jsonb(NEW);
  ELSIF TG_OP = 'DELETE' THEN
    diff := to_jsonb(OLD);
  ELSE
    SELECT coalesce(jsonb_object_agg(n.key, jsonb_build_object('old', o.value, 'new', n.value)), '{}')
      INTO diff
    FROM jsonb_each(to_jsonb(NEW)) n JOIN jsonb_each(to_jsonb(OLD)) o USING (key)
    WHERE n.value IS DISTINCT FROM o.value;
    IF diff = '{}' THEN RETURN NEW; END IF;
  END IF;
  row_id := (CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END ->> TG_ARGV[0])::uuid;
  INSERT INTO orbitmap.changes (entity, entity_id, action, diff, actor_id, client)
  VALUES (TG_TABLE_NAME, row_id, lower(TG_OP), diff, actor, orbitmap.current_client());
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER intent_areas_changes       AFTER INSERT OR UPDATE OR DELETE ON orbitmap.intent_areas       FOR EACH ROW EXECUTE FUNCTION orbitmap.record_link_change('intent_id');
CREATE TRIGGER idea_areas_changes         AFTER INSERT OR UPDATE OR DELETE ON orbitmap.idea_areas         FOR EACH ROW EXECUTE FUNCTION orbitmap.record_link_change('idea_id');
CREATE TRIGGER task_relationships_changes AFTER INSERT OR UPDATE OR DELETE ON orbitmap.task_relationships FOR EACH ROW EXECUTE FUNCTION orbitmap.record_link_change('task_id');
CREATE TRIGGER document_areas_changes     AFTER INSERT OR UPDATE OR DELETE ON orbitmap.document_areas     FOR EACH ROW EXECUTE FUNCTION orbitmap.record_link_change('document_id');

-- People rows (see the representation above): the actor is the login's OrbitMap person if it
-- is one, otherwise none, and the login goes into the diff as `by_login`.
CREATE FUNCTION orbitmap.record_person_change() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor uuid;
  diff  jsonb := '{}';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT coalesce(jsonb_object_agg(n.key, jsonb_build_object('old', o.value, 'new', n.value)), '{}')
      INTO diff
    FROM jsonb_each(to_jsonb(NEW)) n JOIN jsonb_each(to_jsonb(OLD)) o USING (key)
    WHERE n.value IS DISTINCT FROM o.value;
    IF diff = '{}' THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'DELETE' THEN
    diff := to_jsonb(OLD);
  END IF;
  SELECT u.id INTO actor FROM orbitmap.users u WHERE u.db_role = session_user AND u.deactivated_at IS NULL;
  IF actor IS NULL THEN
    diff := diff || jsonb_build_object('by_login', session_user::text);
  END IF;
  INSERT INTO orbitmap.changes (entity, entity_id, action, diff, actor_id, client)
  VALUES ('users', coalesce(NEW.id, OLD.id), lower(TG_OP), diff, actor, orbitmap.current_client());
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER users_changes AFTER INSERT OR UPDATE OR DELETE ON orbitmap.users
  FOR EACH ROW EXECUTE FUNCTION orbitmap.record_person_change();

-- The workspace row. `UPDATE OF <columns>` leaves out schema_version/member_role/min_cli_schema,
-- which only the migration runner (not an OrbitMap user) changes.
CREATE TRIGGER workspace_changes AFTER UPDATE OF name, slug, description, settings, default_area_id
  ON orbitmap.workspace FOR EACH ROW EXECUTE FUNCTION orbitmap.record_change('workspace_id');

-- Retention of the audit trail is the owner's call: a member must not be able to shorten it
-- (or remove the key). Other settings keys stay free for members.
CREATE FUNCTION orbitmap.guard_workspace() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.settings -> 'changes_retention_days' IS DISTINCT FROM OLD.settings -> 'changes_retention_days'
     AND NOT pg_has_role(session_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = 'orbitmap.workspace'::regclass), 'USAGE') THEN
    RAISE EXCEPTION 'only the workspace owner may change settings.changes_retention_days'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER workspace_guard BEFORE UPDATE OF settings ON orbitmap.workspace
  FOR EACH ROW EXECUTE FUNCTION orbitmap.guard_workspace();

-- Identity ids belong to the database. Members can write `OVERRIDING SYSTEM VALUE` (no privilege
-- is needed for it), which would let them reorder the log, pre-claim future ids (a later normal
-- insert would then collide) or use negative ones. This BEFORE INSERT trigger replaces whatever
-- the statement said with the table's own sequence. SECURITY DEFINER because members hold no
-- USAGE on the sequences. (A default-path insert consumes two values: ids ascend, not gapless.)
CREATE FUNCTION orbitmap.force_identity_id() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.id := nextval(pg_get_serial_sequence(format('%I.%I', TG_TABLE_SCHEMA, TG_TABLE_NAME), 'id'));
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION orbitmap.force_identity_id() FROM PUBLIC;
CREATE TRIGGER work_logs_id         BEFORE INSERT ON orbitmap.work_logs         FOR EACH ROW EXECUTE FUNCTION orbitmap.force_identity_id();
CREATE TRIGGER document_versions_id BEFORE INSERT ON orbitmap.document_versions FOR EACH ROW EXECUTE FUNCTION orbitmap.force_identity_id();

-- ── Actor and time stamping (BEFORE triggers; see stamp_actor) ─────────────
-- args: created_by, created_client, updated_by, updated_client, created_at, updated_at
CREATE TRIGGER areas_actor     BEFORE INSERT OR UPDATE ON orbitmap.areas     FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('created_by','','','','created_at','updated_at');
CREATE TRIGGER missions_actor  BEFORE INSERT OR UPDATE ON orbitmap.missions  FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('created_by','created_client','updated_by','updated_client','created_at','updated_at');
CREATE TRIGGER intents_actor   BEFORE INSERT OR UPDATE ON orbitmap.intents   FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('created_by','created_client','updated_by','updated_client','created_at','updated_at');
CREATE TRIGGER tasks_actor     BEFORE INSERT OR UPDATE ON orbitmap.tasks     FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('created_by','created_client','updated_by','updated_client','created_at','updated_at');
CREATE TRIGGER issues_actor    BEFORE INSERT OR UPDATE ON orbitmap.issues    FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('reported_by','reported_client','updated_by','updated_client','created_at','updated_at');
CREATE TRIGGER ideas_actor     BEFORE INSERT OR UPDATE ON orbitmap.ideas     FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('created_by','created_client','updated_by','updated_client','created_at','updated_at');
CREATE TRIGGER documents_actor BEFORE INSERT OR UPDATE ON orbitmap.documents FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('created_by','created_client','updated_by','updated_client','created_at','updated_at');
CREATE TRIGGER vibes_actor     BEFORE INSERT OR UPDATE ON orbitmap.vibes     FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('author_id','client','','','created_at','updated_at');
-- Append-only tables: members have no UPDATE right, so INSERT is the only path.
CREATE TRIGGER work_logs_actor BEFORE INSERT ON orbitmap.work_logs FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('author_id','client','','','created_at','');
CREATE TRIGGER document_versions_actor BEFORE INSERT ON orbitmap.document_versions FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_actor('author_id','client','','','created_at','');

-- issues.resolved_by/_client/_at: who closed an issue (resolved, wont_fix or duplicate). Stamped
-- when an issue moves INTO a closing status (or from one closing status to another: the person
-- who re-decided it), kept while the status stays (a later edit cannot re-attribute the
-- decision), cleared on reopen — as in files mode.
CREATE FUNCTION orbitmap.stamp_resolver() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status IN ('resolved', 'wont_fix', 'duplicate') THEN
    IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN
      NEW.resolved_by := OLD.resolved_by; NEW.resolved_client := OLD.resolved_client; NEW.resolved_at := OLD.resolved_at;
    ELSE
      NEW.resolved_by := orbitmap.current_actor(); NEW.resolved_client := orbitmap.current_client();
      NEW.resolved_at := clock_timestamp();
    END IF;
  ELSE
    NEW.resolved_by := NULL; NEW.resolved_client := NULL; NEW.resolved_at := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER issues_resolver BEFORE INSERT OR UPDATE ON orbitmap.issues FOR EACH ROW EXECUTE FUNCTION orbitmap.stamp_resolver();

-- ── Roles and privileges ───────────────────────────────────────────────────
-- Everything lives in schema `orbitmap`; the workspace owner (who runs migrations) owns it.
-- The member role is PER DATABASE (workspace.member_role, `orbitmap_m_` + 16 random hex, drawn
-- when the workspace is created; never derived from the database name, so a dropped and
-- recreated database can not inherit the old role's members). migrate() creates the role BEFORE
-- this file runs (refusing a name that already exists) or refuses with
-- POSTGRES_ROLE_BOOTSTRAP_REQUIRED and the SQL for a DBA, and passes the name in the
-- transaction-local setting orbitmap.member_role. The lockdown snippet the runner appends after
-- every migration revokes PUBLIC / anon / authenticated / service_role and sets the default
-- privileges for later tables.
-- Adding a person (what `orbitmap team add` runs):
--   CREATE ROLE anna LOGIN PASSWORD '…';  GRANT <member_role> TO anna;
--   INSERT INTO orbitmap.users (name, email, db_role) VALUES ('Anna', 'anna@…', 'anna');
-- Removing a person (memberRemovalSql() in migrations.ts builds this; run all of it as the owner):
--   ALTER ROLE anna NOLOGIN;                                  -- no new sessions
--   REVOKE <member_role> FROM anna;                           -- no table access, even in open sessions
--   UPDATE orbitmap.users SET deactivated_at = clock_timestamp() WHERE db_role = 'anna';
--   SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'anna';
--   (users rows are never deleted: history keeps pointing at them.)
-- CONNECT on the database is NOT revoked from PUBLIC automatically (it could lock other
-- applications out of a shared database); migrate()/checkSchema() return the SQL as a notice
-- while PUBLIC can still connect. The schema privileges below keep workspaces apart regardless.
DO $$
DECLARE
  member text := current_setting('orbitmap.member_role');
BEGIN
  -- Members: use the schema (never CREATE in it).
  EXECUTE format('GRANT USAGE ON SCHEMA orbitmap TO %I', member);
  EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA orbitmap TO %I', member);
  -- documents: no DELETE (the product archives; a delete would also lose history)
  EXECUTE format('GRANT INSERT, UPDATE ON orbitmap.documents TO %I', member);
  EXECUTE format('GRANT INSERT, UPDATE, DELETE ON orbitmap.areas, orbitmap.missions, orbitmap.intents,
                  orbitmap.intent_areas, orbitmap.tasks, orbitmap.task_relationships, orbitmap.issues,
                  orbitmap.ideas, orbitmap.idea_areas, orbitmap.vibes, orbitmap.document_areas TO %I', member);
  -- append-only: members add, never change or remove
  EXECUTE format('GRANT INSERT ON orbitmap.work_logs, orbitmap.document_versions, orbitmap.entity_codes TO %I', member);
  -- workspace: only what members legitimately change — never name/slug/schema_version/
  -- member_role/min_cli_schema
  EXECUTE format('GRANT UPDATE (settings, default_area_id) ON orbitmap.workspace TO %I', member);
  -- users and changes: read-only for members (users managed by the owner; changes by trigger).
  -- The functions the triggers call as the member. record_change/record_link_change/
  -- force_identity_id are SECURITY DEFINER and fired as triggers, so they need no grant.
  EXECUTE format('GRANT EXECUTE ON FUNCTION orbitmap.current_actor(), orbitmap.current_client(),
                  orbitmap.stamp_actor(), orbitmap.stamp_resolver(), orbitmap.guard_workspace() TO %I', member);
END $$;
