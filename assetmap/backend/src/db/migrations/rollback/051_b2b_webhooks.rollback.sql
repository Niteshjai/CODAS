-- Rollback for 051_b2b_webhooks.sql. DESTRUCTIVE: drops webhook endpoints (their encrypted signing
-- secrets), events, deliveries, the attempt log and key-expiry notices, and removes queued webhook
-- jobs. Restores the 009 webhook tables from schema b2b_legacy to public.
--
-- Exports every dropped table, and the webhook jobs, to CSV in backup_dir first. Secrets stay
-- encrypted in the export.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/051_b2b_webhooks.rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set endpoints_file  :backup_dir '/b2b_webhook_endpoints_' :ts '.csv'
\set events_file     :backup_dir '/b2b_webhook_events_' :ts '.csv'
\set deliveries_file :backup_dir '/b2b_webhook_deliveries_' :ts '.csv'
\set attempts_file   :backup_dir '/b2b_webhook_delivery_attempts_' :ts '.csv'
\set notices_file    :backup_dir '/b2b_key_expiry_notices_' :ts '.csv'
\set jobs_file       :backup_dir '/b2b_job_queue_webhooks_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.webhook_endpoints NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.webhook_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.webhook_deliveries NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.webhook_delivery_attempts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.key_expiry_notices NO FORCE ROW LEVEL SECURITY;
\o :endpoints_file
COPY (SELECT * FROM b2b.webhook_endpoints ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :events_file
COPY (SELECT * FROM b2b.webhook_events ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :deliveries_file
COPY (SELECT * FROM b2b.webhook_deliveries ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :attempts_file
COPY (SELECT * FROM b2b.webhook_delivery_attempts ORDER BY org_id, attempted_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :notices_file
COPY (SELECT * FROM b2b.key_expiry_notices ORDER BY org_id, sent_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :jobs_file
COPY (SELECT * FROM b2b.job_queue WHERE kind = 'webhook_delivery' ORDER BY org_id, enqueued_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported webhook tables to :backup_dir

DELETE FROM b2b.job_queue WHERE kind = 'webhook_delivery';
ALTER TABLE b2b.job_queue DROP CONSTRAINT IF EXISTS job_queue_kind_check;
ALTER TABLE b2b.job_queue ADD CONSTRAINT job_queue_kind_check CHECK (kind IN ('assessment', 'estate_report'));

DROP TABLE IF EXISTS b2b.key_expiry_notices;
DROP TABLE IF EXISTS b2b.webhook_delivery_attempts;
DROP TABLE IF EXISTS b2b.webhook_deliveries;
DROP TABLE IF EXISTS b2b.webhook_events;
DROP TABLE IF EXISTS b2b.webhook_endpoints;

DO $$
BEGIN
  IF to_regclass('b2b_legacy.b2b_webhook_endpoints') IS NOT NULL THEN
    ALTER TABLE b2b_legacy.b2b_webhook_endpoints SET SCHEMA public;
  END IF;
  IF to_regclass('b2b_legacy.b2b_webhook_deliveries') IS NOT NULL THEN
    ALTER TABLE b2b_legacy.b2b_webhook_deliveries SET SCHEMA public;
  END IF;
END $$;
DROP SCHEMA IF EXISTS b2b_legacy;
DELETE FROM _migrations_tracker WHERE filename = '051_b2b_webhooks.sql';
COMMIT;
