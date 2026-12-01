-- Rollback for 048_b2b_sandbox_vendor_guard.sql. DESTRUCTIVE: drops the vendor registry and the
-- vendor-call ledger. After rollback nothing stops sandbox code paths from calling real vendors at
-- the database level (the gateway's application checks remain).
--
-- Exports both tables to CSV in backup_dir first (the ledger is usage evidence for billing).
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/048_b2b_sandbox_vendor_guard.rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set vendors_file :backup_dir '/b2b_vendors_' :ts '.csv'
\set calls_file   :backup_dir '/b2b_vendor_calls_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.vendors NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.vendor_calls NO FORCE ROW LEVEL SECURITY;
\o :vendors_file
COPY (SELECT * FROM b2b.vendors ORDER BY name) TO STDOUT WITH (FORMAT csv, HEADER);
\o :calls_file
COPY (SELECT * FROM b2b.vendor_calls ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported :vendors_file and :calls_file

DROP TABLE IF EXISTS b2b.vendor_calls;
DROP TABLE IF EXISTS b2b.vendors;
DROP FUNCTION IF EXISTS b2b.vendor_calls_guard();
DELETE FROM _migrations_tracker WHERE filename = '048_b2b_sandbox_vendor_guard.sql';
COMMIT;
