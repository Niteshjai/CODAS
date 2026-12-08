-- Rollback for 064_b2b_statement_integrity.sql. DESTRUCTIVE but of derived data only: drops the stored
-- integrity results. Statements, rows and analyses stay. Everything dropped can be recomputed by
-- analysing the statements again, but a reviewer's work would be lost if a later phase stores it here:
-- export first, always.
--
-- Exports the dropped data to CSV in backup_dir first. result_enc stays encrypted in the export (field
-- keys): keep the keyring that wrote it and store the export encrypted with restricted access.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/064_b2b_statement_integrity_rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set integrity_file :backup_dir '/b2b_statement_integrity_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.statement_integrity NO FORCE ROW LEVEL SECURITY;

\o :integrity_file
COPY (SELECT * FROM b2b.statement_integrity ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported 064 data to :backup_dir

DROP TABLE IF EXISTS b2b.statement_integrity;

DELETE FROM _migrations_tracker WHERE filename = '064_b2b_statement_integrity.sql';
COMMIT;
