-- Rollback for 045_b2b_customers_consent.sql. DESTRUCTIVE: drops institution end customers and
-- their consent records.
--
-- Roll back 046 and 047 first. Exports both tables to CSV in backup_dir before dropping (keep the
-- consent export: it is the record of what each customer consented to). Customer references are
-- stored only as keyed hashes, so the export contains no raw identifiers.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/045_b2b_customers_consent.rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_regclass('b2b.ingest_batches') IS NOT NULL OR to_regclass('b2b.data_deletion_requests') IS NOT NULL AS has_later \gset
\if :has_later
  DO $$ BEGIN RAISE EXCEPTION 'Roll back 047_b2b_data_deletion and 046_b2b_customer_data first'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set customers_file :backup_dir '/b2b_end_customers_' :ts '.csv'
\set consents_file  :backup_dir '/b2b_consent_records_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.end_customers NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.consent_records NO FORCE ROW LEVEL SECURITY;
\o :customers_file
COPY (SELECT * FROM b2b.end_customers ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :consents_file
COPY (SELECT * FROM b2b.consent_records ORDER BY org_id, recorded_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported :customers_file and :consents_file

DROP TABLE IF EXISTS b2b.consent_records;
DROP TABLE IF EXISTS b2b.end_customers;
DROP FUNCTION IF EXISTS b2b.consent_records_guard();
DELETE FROM _migrations_tracker WHERE filename = '045_b2b_customers_consent.sql';
COMMIT;
