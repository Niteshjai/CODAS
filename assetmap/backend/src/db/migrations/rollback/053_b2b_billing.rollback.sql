-- Rollback for 053_b2b_billing.sql. DESTRUCTIVE: drops the usage meter, plan assignments, the plan
-- catalogue and billing profiles. Usage is the basis for statements and invoices: keep the export.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/053_b2b_billing.rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set usage_file    :backup_dir '/b2b_usage_daily_' :ts '.csv'
\set orgplans_file :backup_dir '/b2b_org_plans_' :ts '.csv'
\set plans_file    :backup_dir '/b2b_plans_' :ts '.csv'
\set profiles_file :backup_dir '/b2b_billing_profiles_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.usage_daily NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.org_plans NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.billing_profiles NO FORCE ROW LEVEL SECURITY;
\o :usage_file
COPY (SELECT * FROM b2b.usage_daily ORDER BY org_id, environment, day, meter, dimension) TO STDOUT WITH (FORMAT csv, HEADER);
\o :orgplans_file
COPY (SELECT * FROM b2b.org_plans ORDER BY org_id) TO STDOUT WITH (FORMAT csv, HEADER);
\o :plans_file
COPY (SELECT * FROM b2b.plans ORDER BY code) TO STDOUT WITH (FORMAT csv, HEADER);
\o :profiles_file
COPY (SELECT * FROM b2b.billing_profiles ORDER BY org_id) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported billing tables to :backup_dir

DROP TABLE IF EXISTS b2b.usage_daily;
DROP TABLE IF EXISTS b2b.org_plans;
DROP TABLE IF EXISTS b2b.billing_profiles;
DROP TABLE IF EXISTS b2b.plans;
DELETE FROM _migrations_tracker WHERE filename = '053_b2b_billing.sql';
COMMIT;
