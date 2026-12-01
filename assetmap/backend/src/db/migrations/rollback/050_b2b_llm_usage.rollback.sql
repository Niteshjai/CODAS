-- Rollback for 050_b2b_llm_usage.sql. DESTRUCTIVE: drops the LLM usage ledger (token counts per
-- organisation; no prompts or responses are stored) and unregisters the LLM vendors.
--
-- Exports the ledger to CSV in backup_dir first (it is usage evidence for billing). The vendors are
-- only removed if no vendor call references them; otherwise they stay registered.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/050_b2b_llm_usage.rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set usage_file :backup_dir '/b2b_llm_usage_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.llm_usage NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.vendor_calls NO FORCE ROW LEVEL SECURITY;
\o :usage_file
COPY (SELECT * FROM b2b.llm_usage ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported :usage_file

DROP TABLE IF EXISTS b2b.llm_usage;
DELETE FROM b2b.vendors v WHERE v.name IN ('anthropic', 'mock_llm')
   AND NOT EXISTS (SELECT 1 FROM b2b.vendor_calls c WHERE c.vendor = v.name);
ALTER TABLE b2b.vendor_calls FORCE ROW LEVEL SECURITY;
DELETE FROM _migrations_tracker WHERE filename = '050_b2b_llm_usage.sql';
COMMIT;
