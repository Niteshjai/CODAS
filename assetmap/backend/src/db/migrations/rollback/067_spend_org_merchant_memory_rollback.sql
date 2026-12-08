-- Rollback for 067_spend_org_merchant_memory.sql. DESTRUCTIVE but of learned preferences only: drops
-- the organisations' merchant memory. Classification falls back to the rules and the global map; a
-- reviewer's reclassification of a statement row is stored with the statement (b2b.statement_overrides,
-- migration 066) and is not affected. Export first, always.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/067_spend_org_merchant_memory_rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set memory_file :backup_dir '/spend_org_merchant_memory_' :ts '.csv'

BEGIN;
\o :memory_file
COPY (SELECT * FROM spend.org_merchant_memory ORDER BY org_id, environment, updated_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported 067 data to :backup_dir

DROP TABLE IF EXISTS spend.org_merchant_memory;

DELETE FROM _migrations_tracker WHERE filename = '067_spend_org_merchant_memory.sql';
COMMIT;
