-- Rollback for 062_b2b_statements.sql. DESTRUCTIVE: drops stored bank statements (encrypted files,
-- extracts, parsed rows), the deletion records and the statement settings, and narrows the consent
-- purpose / data scope, API key scope and job kind constraints back to their 052/051 values.
--
-- Exports every dropped table to CSV in backup_dir first. File contents, narrations and payment
-- references stay encrypted in the export (statement_blobs.ciphertext under per-file data keys,
-- narration_enc / reference_enc under the field keys): keep the keyring that wrote them, and store
-- the export encrypted with restricted access.
--
-- Refuses while data that only 062 allows exists: consents for bank_statement_analysis or covering
-- the statements scope, API keys holding statements:read / statements:write (keys cannot be edited:
-- revoke them and wait for them to be purged), or queued statement_process jobs. Consents are
-- append-only records of what was agreed, so they are never rewritten here.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/062_b2b_statements_rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set settings_file  :backup_dir '/b2b_statement_settings_' :ts '.csv'
\set statements_file :backup_dir '/b2b_statements_' :ts '.csv'
\set blobs_file     :backup_dir '/b2b_statement_blobs_' :ts '.csv'
\set txns_file      :backup_dir '/b2b_statement_transactions_' :ts '.csv'
\set deletions_file :backup_dir '/b2b_statement_deletions_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.statement_settings NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_blobs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_transactions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_deletions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.consent_records NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.api_keys NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM b2b.consent_records WHERE purpose = 'bank_statement_analysis' OR 'statements' = ANY (data_scopes)) THEN
    RAISE EXCEPTION 'Consent records for bank_statement_analysis / the statements scope exist (they are append-only): keep 062';
  END IF;
  IF EXISTS (SELECT 1 FROM b2b.api_keys WHERE scopes && ARRAY['statements:read', 'statements:write']::text[]) THEN
    RAISE EXCEPTION 'API keys hold statements:read / statements:write (keys cannot be edited): revoke them and wait for them to be purged, or keep 062';
  END IF;
  IF EXISTS (SELECT 1 FROM b2b.job_queue WHERE kind = 'statement_process' AND state IN ('queued', 'running')) THEN
    RAISE EXCEPTION 'statement_process jobs are still queued or running: let them finish, or keep 062';
  END IF;
END $$;

\o :settings_file
COPY (SELECT * FROM b2b.statement_settings ORDER BY org_id, environment) TO STDOUT WITH (FORMAT csv, HEADER);
\o :statements_file
COPY (SELECT * FROM b2b.statements ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :blobs_file
COPY (SELECT * FROM b2b.statement_blobs ORDER BY org_id, statement_id, kind, page_no, chunk_no) TO STDOUT WITH (FORMAT csv, HEADER);
\o :txns_file
COPY (SELECT * FROM b2b.statement_transactions ORDER BY org_id, statement_id, page_no, row_no) TO STDOUT WITH (FORMAT csv, HEADER);
\o :deletions_file
COPY (SELECT * FROM b2b.statement_deletions ORDER BY org_id, deleted_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported 062 tables to :backup_dir

DROP TABLE IF EXISTS b2b.statement_transactions;
DROP TABLE IF EXISTS b2b.statement_blobs;
DROP TABLE IF EXISTS b2b.statements;
DROP TABLE IF EXISTS b2b.statement_deletions;
DROP TABLE IF EXISTS b2b.statement_settings;

-- Finished and failed statement jobs of 062 would violate the narrower kind constraint
DELETE FROM b2b.job_queue WHERE kind = 'statement_process';
ALTER TABLE b2b.job_queue DROP CONSTRAINT IF EXISTS job_queue_kind_check;
ALTER TABLE b2b.job_queue ADD CONSTRAINT job_queue_kind_check CHECK (kind IN ('assessment', 'estate_report', 'webhook_delivery'));

ALTER TABLE b2b.api_keys DROP CONSTRAINT IF EXISTS api_keys_scopes_check;
ALTER TABLE b2b.api_keys ADD CONSTRAINT api_keys_scopes_check CHECK (
  cardinality(scopes) > 0 AND
  scopes <@ ARRAY['assets:read','cashflow:read','score:read','estate:read','consent:write','data:write','webhooks:manage','audit:read']::text[]);

ALTER TABLE b2b.consent_records DROP CONSTRAINT IF EXISTS consent_records_data_scopes_check;
ALTER TABLE b2b.consent_records ADD CONSTRAINT consent_records_data_scopes_check CHECK (
  cardinality(data_scopes) > 0 AND
  data_scopes <@ ARRAY['accounts','investments','insurance','liabilities','property','transactions']::text[]);
ALTER TABLE b2b.consent_records DROP CONSTRAINT IF EXISTS consent_records_purpose_check;
ALTER TABLE b2b.consent_records ADD CONSTRAINT consent_records_purpose_check CHECK (
  purpose IN ('credit_assessment', 'wealth_advisory', 'estate_planning', 'insurance_advisory'));

ALTER TABLE b2b.consent_records FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.api_keys FORCE ROW LEVEL SECURITY;
DELETE FROM _migrations_tracker WHERE filename = '062_b2b_statements.sql';
COMMIT;
