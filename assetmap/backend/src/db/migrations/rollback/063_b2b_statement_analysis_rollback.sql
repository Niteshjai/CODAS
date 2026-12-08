-- Rollback for 063_b2b_statement_analysis.sql. DESTRUCTIVE but of derived data only: drops the stored
-- analyses, the classification columns of statement_transactions (category, flags, counterparty hash,
-- encrypted merchant) and the two statement settings added by 063. The parsed rows, files and 062
-- settings stay. Everything dropped can be recomputed by analysing the statements again, but a
-- reviewer's work would be lost if a later phase stores it here: export first, always.
--
-- Exports the dropped data to CSV in backup_dir first. result_enc and merchant_enc stay encrypted in the
-- export (field keys): keep the keyring that wrote them and store the export encrypted with restricted access.
--
-- Refuses while statement_analyse jobs are queued or running (let them finish). Statements in the
-- analysing / analysed statuses are set back to parsed (their rows are intact).
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/063_b2b_statement_analysis_rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set analyses_file :backup_dir '/b2b_statement_analyses_' :ts '.csv'
\set classification_file :backup_dir '/b2b_statement_transaction_classification_' :ts '.csv'
\set settings_file :backup_dir '/b2b_statement_settings_063_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.statement_analyses NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_transactions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_settings NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statements NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM b2b.job_queue WHERE kind = 'statement_analyse' AND state IN ('queued', 'running')) THEN
    RAISE EXCEPTION 'statement_analyse jobs are still queued or running: let them finish, or keep 063';
  END IF;
END $$;

\o :analyses_file
COPY (SELECT * FROM b2b.statement_analyses ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :classification_file
COPY (SELECT id, org_id, environment, statement_id, category, subcategory, category_group, confidence, classified_by, needs_review, flags, counterparty_hash, merchant_enc
        FROM b2b.statement_transactions WHERE category IS NOT NULL ORDER BY org_id, statement_id, page_no, row_no) TO STDOUT WITH (FORMAT csv, HEADER);
\o :settings_file
COPY (SELECT org_id, environment, low_balance_threshold_paise, count_possible_own_transfers_as_income FROM b2b.statement_settings ORDER BY org_id, environment) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported 063 data to :backup_dir

DROP TABLE IF EXISTS b2b.statement_analyses;

ALTER TABLE b2b.statement_transactions
  DROP COLUMN IF EXISTS category, DROP COLUMN IF EXISTS subcategory, DROP COLUMN IF EXISTS category_group, DROP COLUMN IF EXISTS confidence,
  DROP COLUMN IF EXISTS classified_by, DROP COLUMN IF EXISTS needs_review, DROP COLUMN IF EXISTS flags, DROP COLUMN IF EXISTS counterparty_hash,
  DROP COLUMN IF EXISTS merchant_enc;

ALTER TABLE b2b.statement_settings
  DROP COLUMN IF EXISTS low_balance_threshold_paise, DROP COLUMN IF EXISTS count_possible_own_transfers_as_income;

-- Statements in the analysis statuses go back to parsed (their rows are intact); failed ones keep their code
UPDATE b2b.statements SET status = 'parsed', updated_at = NOW() WHERE status IN ('analysing', 'analysed');
ALTER TABLE b2b.statements DROP CONSTRAINT IF EXISTS statements_status_check;
ALTER TABLE b2b.statements ADD CONSTRAINT statements_status_check CHECK (status IN ('received', 'processing', 'parsed', 'needs_manual_review', 'failed'));

-- Finished and failed analysis jobs would violate the narrower kind constraint
DELETE FROM b2b.job_queue WHERE kind = 'statement_analyse';
ALTER TABLE b2b.job_queue DROP CONSTRAINT IF EXISTS job_queue_kind_check;
ALTER TABLE b2b.job_queue ADD CONSTRAINT job_queue_kind_check CHECK (kind IN ('assessment', 'estate_report', 'webhook_delivery', 'statement_process'));

ALTER TABLE b2b.statement_transactions FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statements FORCE ROW LEVEL SECURITY;
DELETE FROM _migrations_tracker WHERE filename = '063_b2b_statement_analysis.sql';
COMMIT;
