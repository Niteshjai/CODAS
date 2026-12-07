-- Rollback for 046_b2b_customer_data.sql. DESTRUCTIVE: drops the customer financial data that
-- institutions pushed (accounts, transactions, ingestion batches).
--
-- Roll back 047 first. Exports all three tables to CSV in backup_dir before dropping. The export
-- holds pseudonymous customer financial data (values, dates, categories; no account numbers or
-- narrations): store it encrypted, restrict access, and delete it when no longer needed.
--
-- The `data:write` API key scope stays allowed if any key holds it (keys cannot be edited);
-- otherwise the scope constraint goes back to its 043 form.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/046_b2b_customer_data.rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_regclass('b2b.data_deletion_requests') IS NOT NULL AS has_later \gset
\if :has_later
  DO $$ BEGIN RAISE EXCEPTION 'Roll back 047_b2b_data_deletion first'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set batches_file  :backup_dir '/b2b_ingest_batches_' :ts '.csv'
\set accounts_file :backup_dir '/b2b_customer_accounts_' :ts '.csv'
\set txns_file     :backup_dir '/b2b_customer_transactions_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.ingest_batches NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.customer_accounts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.customer_transactions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.api_keys NO FORCE ROW LEVEL SECURITY;
\o :batches_file
COPY (SELECT * FROM b2b.ingest_batches ORDER BY org_id, received_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :accounts_file
COPY (SELECT * FROM b2b.customer_accounts ORDER BY org_id, customer_id) TO STDOUT WITH (FORMAT csv, HEADER);
\o :txns_file
COPY (SELECT * FROM b2b.customer_transactions ORDER BY org_id, customer_id, booked_on) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported :batches_file :accounts_file :txns_file

DROP TABLE IF EXISTS b2b.customer_transactions;
DROP TABLE IF EXISTS b2b.customer_accounts;
DROP TABLE IF EXISTS b2b.ingest_batches;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM b2b.api_keys WHERE 'data:write' = ANY (scopes)) THEN
    RAISE NOTICE 'Some API keys hold data:write: the scope stays allowed';
  ELSE
    ALTER TABLE b2b.api_keys DROP CONSTRAINT IF EXISTS api_keys_scopes_check;
    ALTER TABLE b2b.api_keys ADD CONSTRAINT api_keys_scopes_check CHECK (
      cardinality(scopes) > 0 AND
      scopes <@ ARRAY['assets:read','cashflow:read','score:read','estate:read','consent:write','webhooks:manage']::text[]);
  END IF;
END $$;
ALTER TABLE b2b.api_keys FORCE ROW LEVEL SECURITY;

DELETE FROM _migrations_tracker WHERE filename = '046_b2b_customer_data.sql';
COMMIT;
