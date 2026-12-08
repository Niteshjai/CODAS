-- Rollback for 065_b2b_statement_api.sql. DESTRUCTIVE: drops the stored statement sets and their
-- member lists, the application date of statements, the sets_deleted counter of the deletion records
-- and the statement plan inclusions, and narrows the job kind, webhook event and meter constraints back
-- to their 064 values. Statements, rows, analyses and integrity results stay. A set can be recomputed
-- by creating it again, but export first, always.
--
-- Exports the dropped data to CSV in backup_dir first. result_enc stays encrypted in the export (field
-- keys): keep the keyring that wrote it and store the export encrypted with restricted access.
--
-- Refuses while statement_set_analyse jobs are queued or running (let them finish) and while webhook
-- endpoints are subscribed to the Phase 4 events (endpoints cannot be edited here: remove those events
-- from them first). Rows the narrower constraints could not hold are deleted after the export: usage
-- rows of the three statement meters, webhook events of the two new types (with their deliveries) and
-- the jobs of the new kind.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/065_b2b_statement_api_rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set sets_file :backup_dir '/b2b_statement_sets_' :ts '.csv'
\set members_file :backup_dir '/b2b_statement_set_members_' :ts '.csv'
\set app_dates_file :backup_dir '/b2b_statements_application_date_' :ts '.csv'
\set usage_file :backup_dir '/b2b_usage_daily_statement_meters_' :ts '.csv'
\set events_file :backup_dir '/b2b_webhook_events_statement_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.statement_sets NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_set_members NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_deletions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.webhook_endpoints NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.webhook_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.webhook_deliveries NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.usage_daily NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM b2b.job_queue WHERE kind = 'statement_set_analyse' AND state IN ('queued', 'running')) THEN
    RAISE EXCEPTION 'statement_set_analyse jobs are still queued or running: let them finish, or keep 065';
  END IF;
  IF EXISTS (SELECT 1 FROM b2b.webhook_endpoints WHERE status <> 'deleted' AND event_types && ARRAY['statement.analysis_completed', 'statement_set.analysis_completed']::text[]) THEN
    RAISE EXCEPTION 'Webhook endpoints are subscribed to statement.analysis_completed / statement_set.analysis_completed: remove those events from them first, or keep 065';
  END IF;
END $$;

\o :sets_file
COPY (SELECT * FROM b2b.statement_sets ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :members_file
COPY (SELECT * FROM b2b.statement_set_members ORDER BY org_id, set_id, position) TO STDOUT WITH (FORMAT csv, HEADER);
\o :app_dates_file
COPY (SELECT id, org_id, environment, application_date FROM b2b.statements WHERE application_date IS NOT NULL ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :usage_file
COPY (SELECT * FROM b2b.usage_daily WHERE meter IN ('statements', 'statement_pages', 'statement_ocr_pages') ORDER BY org_id, day) TO STDOUT WITH (FORMAT csv, HEADER);
\o :events_file
COPY (SELECT * FROM b2b.webhook_events WHERE type IN ('statement.analysis_completed', 'statement_set.analysis_completed') ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported 065 data to :backup_dir

DROP TABLE IF EXISTS b2b.statement_set_members;
DROP TABLE IF EXISTS b2b.statement_sets;
ALTER TABLE b2b.statements DROP COLUMN IF EXISTS application_date;
ALTER TABLE b2b.statement_deletions DROP COLUMN IF EXISTS sets_deleted;

-- Rows of the new kinds / events / meters would violate the narrower constraints
DELETE FROM b2b.job_queue WHERE kind = 'statement_set_analyse';
DELETE FROM b2b.job_queue j USING b2b.webhook_deliveries d, b2b.webhook_events e
 WHERE j.kind = 'webhook_delivery' AND j.resource_id = d.id AND d.event_id = e.id AND e.type IN ('statement.analysis_completed', 'statement_set.analysis_completed');
DELETE FROM b2b.webhook_events WHERE type IN ('statement.analysis_completed', 'statement_set.analysis_completed');   -- deliveries and attempts cascade
DELETE FROM b2b.usage_daily WHERE meter IN ('statements', 'statement_pages', 'statement_ocr_pages');

ALTER TABLE b2b.job_queue DROP CONSTRAINT IF EXISTS job_queue_kind_check;
ALTER TABLE b2b.job_queue ADD CONSTRAINT job_queue_kind_check CHECK (kind IN ('assessment', 'estate_report', 'webhook_delivery', 'statement_process', 'statement_analyse'));

ALTER TABLE b2b.webhook_endpoints DROP CONSTRAINT IF EXISTS webhook_endpoints_event_types_check;
ALTER TABLE b2b.webhook_endpoints ADD CONSTRAINT webhook_endpoints_event_types_check CHECK (cardinality(event_types) > 0 AND event_types <@
  ARRAY['assessment.completed', 'estate_report.completed', 'consent.revoked', 'data.refreshed', 'key.expiring']::text[]);

ALTER TABLE b2b.usage_daily DROP CONSTRAINT IF EXISTS usage_daily_meter_check;
ALTER TABLE b2b.usage_daily ADD CONSTRAINT usage_daily_meter_check CHECK (meter IN ('api_calls', 'api_errors', 'assessments', 'estate_reports', 'llm_tokens', 'vendor_calls'));

ALTER TABLE b2b.plans
  DROP COLUMN IF EXISTS monthly_statements, DROP COLUMN IF EXISTS monthly_statement_pages, DROP COLUMN IF EXISTS monthly_statement_ocr_pages,
  DROP COLUMN IF EXISTS overage_per_statement_paise, DROP COLUMN IF EXISTS overage_per_100_pages_paise, DROP COLUMN IF EXISTS overage_per_ocr_page_paise;

ALTER TABLE b2b.statements FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.statement_deletions FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.webhook_endpoints FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.webhook_events FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.webhook_deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.usage_daily FORCE ROW LEVEL SECURITY;

DELETE FROM _migrations_tracker WHERE filename = '065_b2b_statement_api.sql';
COMMIT;
