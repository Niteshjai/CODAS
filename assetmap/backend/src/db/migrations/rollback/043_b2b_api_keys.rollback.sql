-- Rollback for 043_b2b_api_keys.sql. DESTRUCTIVE: drops every institution API key (they all
-- stop working) and the rate-limit overrides.
--
-- Roll back 044 first. Exports both tables to CSV in backup_dir before dropping (keys are stored
-- only as hashes; signing secrets stay encrypted in the export).
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/043_b2b_api_keys.rollback.sql
--
-- (\copy does not expand psql variables, so exports use \o <file> with COPY ... TO STDOUT.)

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_regclass('b2b.idempotency_keys') IS NOT NULL AS has_later \gset
\if :has_later
  DO $$ BEGIN RAISE EXCEPTION 'Roll back 044_b2b_idempotency first'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set keys_file     :backup_dir '/b2b_api_keys_' :ts '.csv'
\set policies_file :backup_dir '/b2b_rate_limit_policies_' :ts '.csv'
-- Export and drop run in ONE transaction. FORCE ROW LEVEL SECURITY applies to the table owner, so
-- without a tenant set an owner that is not a superuser would export zero rows and then drop the
-- data. NO FORCE (owners then bypass RLS) is undone by the ROLLBACK if anything fails, and
-- row_security = off makes any query RLS would still filter fail instead of returning nothing.
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.api_keys NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.rate_limit_policies NO FORCE ROW LEVEL SECURITY;
\o :keys_file
COPY (SELECT * FROM b2b.api_keys ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :policies_file
COPY (SELECT * FROM b2b.rate_limit_policies ORDER BY org_id) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported :keys_file and :policies_file

DROP TABLE IF EXISTS b2b.rate_limit_policies;
DROP TABLE IF EXISTS b2b.api_key_index;
DROP TABLE IF EXISTS b2b.api_keys;
DROP FUNCTION IF EXISTS b2b.resolve_api_key(text);
DROP FUNCTION IF EXISTS b2b.index_api_key();
DROP FUNCTION IF EXISTS b2b.api_keys_immutable_identity();
DELETE FROM _migrations_tracker WHERE filename = '043_b2b_api_keys.sql';
COMMIT;
