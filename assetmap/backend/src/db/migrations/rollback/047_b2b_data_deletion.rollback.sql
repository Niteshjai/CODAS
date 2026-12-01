-- Rollback for 047_b2b_data_deletion.sql. DESTRUCTIVE: drops the record of data deletions made
-- when consents were revoked or expired.
--
-- Exports the table to CSV in backup_dir first (keep it: it is the evidence that data was deleted).
-- Queued requests in the export have NOT been carried out; after rollback nothing deletes that
-- data, so process them (or re-apply 047) before relying on the rollback.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/047_b2b_data_deletion.rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set deletions_file :backup_dir '/b2b_data_deletion_requests_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.data_deletion_requests NO FORCE ROW LEVEL SECURITY;
\o :deletions_file
COPY (SELECT * FROM b2b.data_deletion_requests ORDER BY org_id, requested_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported :deletions_file
SELECT count(*) AS queued FROM b2b.data_deletion_requests WHERE status = 'queued';

DROP TABLE IF EXISTS b2b.data_deletion_requests;
DELETE FROM _migrations_tracker WHERE filename = '047_b2b_data_deletion.sql';
COMMIT;
