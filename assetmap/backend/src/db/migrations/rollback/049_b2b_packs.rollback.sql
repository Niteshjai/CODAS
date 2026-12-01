-- Rollback for 049_b2b_packs.sql. DESTRUCTIVE: drops lending assessments, estate reports, the
-- feedback/dispute records and the job queue.
--
-- Roll back 050 first. Exports every table to CSV in backup_dir before dropping. Results stay
-- field-encrypted in the export (result_enc, comment_enc); scores, bands and reason codes are in
-- clear, so store the export encrypted and restrict access. Queued jobs in the export never ran.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/049_b2b_packs.rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_regclass('b2b.llm_usage') IS NOT NULL AS has_later \gset
\if :has_later
  DO $$ BEGIN RAISE EXCEPTION 'Roll back 050_b2b_llm_usage first'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set assessments_file :backup_dir '/b2b_assessments_' :ts '.csv'
\set reports_file     :backup_dir '/b2b_estate_reports_' :ts '.csv'
\set feedback_file    :backup_dir '/b2b_result_feedback_' :ts '.csv'
\set jobs_file        :backup_dir '/b2b_job_queue_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.assessments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.estate_reports NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.result_feedback NO FORCE ROW LEVEL SECURITY;
\o :assessments_file
COPY (SELECT * FROM b2b.assessments ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :reports_file
COPY (SELECT * FROM b2b.estate_reports ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :feedback_file
COPY (SELECT * FROM b2b.result_feedback ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :jobs_file
COPY (SELECT * FROM b2b.job_queue ORDER BY org_id, enqueued_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported :assessments_file :reports_file :feedback_file :jobs_file

DROP FUNCTION IF EXISTS b2b.claim_next_job(TEXT, INTEGER, INTEGER);
DROP TABLE IF EXISTS b2b.job_org_cursor;
DROP TABLE IF EXISTS b2b.job_queue;
DROP TABLE IF EXISTS b2b.result_feedback;
DROP TABLE IF EXISTS b2b.estate_reports;
DROP TABLE IF EXISTS b2b.assessments;
DELETE FROM _migrations_tracker WHERE filename = '049_b2b_packs.sql';
COMMIT;
