-- Rollback for 066_b2b_statement_review.sql. DESTRUCTIVE: drops the reviewers' work (signal outcomes, their
-- notes and the overrides, with the encrypted notes), the signal index, the row positions and the analysis
-- revision columns, and removes the statements:* console permissions. Statements, rows, analyses and
-- integrity results stay (an analysis that includes overrides keeps its numbers; recompute it by analysing
-- the statement again if the overrides must no longer count). Export first, always.
--
-- Exports the dropped data to CSV in backup_dir first. note_enc stays encrypted in the export (field keys):
-- keep the keyring that wrote it and store the export encrypted with restricted access.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/066_b2b_statement_review_rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set reviews_file :backup_dir '/b2b_statement_signal_reviews_' :ts '.csv'
\set overrides_file :backup_dir '/b2b_statement_overrides_' :ts '.csv'
\set signals_file :backup_dir '/b2b_statement_signals_' :ts '.csv'
\set positions_file :backup_dir '/b2b_statement_row_positions_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.statement_signal_reviews NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_overrides NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_signals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_transactions NO FORCE ROW LEVEL SECURITY;

\o :reviews_file
COPY (SELECT * FROM b2b.statement_signal_reviews ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :overrides_file
COPY (SELECT * FROM b2b.statement_overrides ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :signals_file
COPY (SELECT * FROM b2b.statement_signals ORDER BY org_id, first_seen_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :positions_file
COPY (SELECT id, org_id, environment, statement_id, page_no, row_no, y_top, y_bottom FROM b2b.statement_transactions WHERE y_top IS NOT NULL ORDER BY org_id, statement_id, page_no, row_no) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported 066 data to :backup_dir

DROP TABLE IF EXISTS b2b.statement_signal_reviews;
DROP TABLE IF EXISTS b2b.statement_overrides;
DROP TABLE IF EXISTS b2b.statement_signals;
ALTER TABLE b2b.statement_transactions DROP CONSTRAINT IF EXISTS statement_txns_ypos_check;
ALTER TABLE b2b.statement_transactions DROP COLUMN IF EXISTS y_top, DROP COLUMN IF EXISTS y_bottom;
ALTER TABLE b2b.statement_transactions FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_analyses DROP COLUMN IF EXISTS revision, DROP COLUMN IF EXISTS included_override_ids;

ALTER TABLE b2b.org_roles NO FORCE ROW LEVEL SECURITY;
UPDATE b2b.org_roles SET permissions = ARRAY(SELECT p FROM unnest(permissions) p WHERE p NOT IN ('statements:view', 'statements:upload', 'statements:review'));
ALTER TABLE b2b.org_roles FORCE ROW LEVEL SECURITY;

DELETE FROM _migrations_tracker WHERE filename = '066_b2b_statement_review.sql';
COMMIT;
