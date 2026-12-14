-- Counter numbers of every kind in one workspace.
-- @older-cli-ok
-- @older-database-ok
--
-- A files workspace made by CLI 0.20.1 or older counts per kind, so it holds TS-000001, IS-000001
-- and IN-000001 side by side, and moving it here must keep those numbers. The registry's key on
-- `code` alone lets only one of them in.
--
-- A leading 0 identifies a counter number: counters are base 36, padded with zeros to six
-- characters, while random codes are drawn from a charset without 0
-- (abcdefghjkmnpqrstuvwxyz23456789). So random codes stay unique across kinds, as a bare code
-- must be unambiguous, and counter numbers are unique per kind, through UNIQUE (code, kind), which
-- the entity tables reference.
--
-- Compatible both ways: codes are claimed with `ON CONFLICT DO NOTHING` without a conflict target,
-- which works with either index. Only moving a files workspace needs this level.
ALTER TABLE orbitmap.entity_codes DROP CONSTRAINT entity_codes_pkey;
ALTER TABLE orbitmap.entity_codes ALTER COLUMN code SET NOT NULL;
CREATE UNIQUE INDEX entity_codes_random_uniq ON orbitmap.entity_codes (code) WHERE code::text NOT LIKE '0%';
