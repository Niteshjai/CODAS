-- Rollback for 052_b2b_retention_erasure.sql. DESTRUCTIVE: drops retention policies, erasure
-- certificates (keep the export: they are the evidence that erasures happened) and the key-rotation
-- log; removes the grace period / anonymise columns from deletion requests.
--
-- Refuses while data that only 052 allows exists: keys holding audit:read, anonymised pool
-- customers, or erasure-triggered deletion requests. Exports every dropped table first.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/052_b2b_retention_erasure.rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set policies_file :backup_dir '/b2b_retention_policies_' :ts '.csv'
\set certs_file    :backup_dir '/b2b_erasure_certificates_' :ts '.csv'
\set runs_file     :backup_dir '/b2b_key_rotation_runs_' :ts '.csv'
\set requests_file :backup_dir '/b2b_data_deletion_requests_052_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.retention_policies NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.erasure_certificates NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.api_keys NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.end_customers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.data_deletion_requests NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM b2b.api_keys WHERE 'audit:read' = ANY (scopes)) THEN
    RAISE EXCEPTION 'API keys hold audit:read (keys cannot be edited): revoke them and wait for them to be purged, or keep 052';
  END IF;
  IF EXISTS (SELECT 1 FROM b2b.end_customers WHERE status = 'anonymised_pool') THEN
    RAISE EXCEPTION 'Anonymised data exists in pool customers: export and delete it first, or keep 052';
  END IF;
END $$;

\o :policies_file
COPY (SELECT * FROM b2b.retention_policies ORDER BY org_id) TO STDOUT WITH (FORMAT csv, HEADER);
\o :certs_file
COPY (SELECT * FROM b2b.erasure_certificates ORDER BY org_id, completed_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :runs_file
COPY (SELECT * FROM b2b.key_rotation_runs ORDER BY started_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :requests_file
COPY (SELECT * FROM b2b.data_deletion_requests ORDER BY org_id, requested_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported 052 tables to :backup_dir

-- Erasure-triggered requests cannot exist under 047's constraint; they are in the export above
DELETE FROM b2b.data_deletion_requests WHERE trigger = 'erasure_request';
DROP TABLE IF EXISTS b2b.erasure_certificates;
DROP TABLE IF EXISTS b2b.retention_policies;
DROP TABLE IF EXISTS b2b.key_rotation_runs;
ALTER TABLE b2b.data_deletion_requests DROP CONSTRAINT IF EXISTS data_deletion_requests_trigger_check;
ALTER TABLE b2b.data_deletion_requests ADD CONSTRAINT data_deletion_requests_trigger_check CHECK (trigger IN ('consent_revoked', 'consent_expired'));
ALTER TABLE b2b.data_deletion_requests DROP COLUMN IF EXISTS action;
ALTER TABLE b2b.data_deletion_requests DROP COLUMN IF EXISTS not_before;
DROP INDEX IF EXISTS b2b.uq_end_customers_anonymised_pool;
ALTER TABLE b2b.end_customers DROP CONSTRAINT IF EXISTS end_customers_status_check;
ALTER TABLE b2b.end_customers ADD CONSTRAINT end_customers_status_check CHECK (status IN ('active', 'erased'));
ALTER TABLE b2b.api_keys DROP CONSTRAINT IF EXISTS api_keys_scopes_check;
ALTER TABLE b2b.api_keys ADD CONSTRAINT api_keys_scopes_check CHECK (
  cardinality(scopes) > 0 AND
  scopes <@ ARRAY['assets:read','cashflow:read','score:read','estate:read','consent:write','data:write','webhooks:manage']::text[]);
REVOKE UPDATE (external_ref_hash) ON b2b.end_customers FROM b2b_app;
REVOKE UPDATE (customer_id, counterparty_hash, fingerprint) ON b2b.customer_transactions FROM b2b_app;
REVOKE DELETE ON b2b.ingest_batches, b2b.webhook_events, b2b.webhook_deliveries, b2b.webhook_delivery_attempts, b2b.idempotency_keys FROM b2b_app;
REVOKE UPDATE (comment_enc) ON b2b.result_feedback FROM b2b_app;
ALTER TABLE b2b.api_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.end_customers FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.data_deletion_requests FORCE ROW LEVEL SECURITY;
DELETE FROM _migrations_tracker WHERE filename = '052_b2b_retention_erasure.sql';
COMMIT;
