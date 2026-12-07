-- Rollback for 041_b2b_tenancy.sql. DESTRUCTIVE: drops organisations, environments and members.
--
-- Roll back 042 (and any later b2b migration) first. Exports every table to CSV in backup_dir
-- before dropping. Member emails stay encrypted in the export. The b2b_app role is left in place
-- (remove it with b2b_gateway/db/roles/001_create_b2b_app_role.rollback.sql).
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/041_b2b_tenancy.rollback.sql
--
-- (\copy does not expand psql variables, so exports use \o <file> with COPY ... TO STDOUT.)

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT count(*) > 0 AS has_later_tables FROM pg_tables
 WHERE schemaname = 'b2b' AND tablename NOT IN ('organizations', 'org_environments', 'org_roles', 'org_members') \gset
\if :has_later_tables
  DO $$ BEGIN RAISE EXCEPTION 'Other b2b tables still exist: roll back the later migrations first'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set orgs_file    :backup_dir '/b2b_organizations_' :ts '.csv'
\set envs_file    :backup_dir '/b2b_org_environments_' :ts '.csv'
\set members_file :backup_dir '/b2b_org_members_' :ts '.csv'

-- Export and drop run in ONE transaction. FORCE ROW LEVEL SECURITY applies to the table owner, so
-- without a tenant set an owner that is not a superuser would export zero rows and then drop the
-- data. NO FORCE (owners then bypass RLS) is undone by the ROLLBACK if anything fails, and
-- row_security = off makes any query RLS would still filter fail instead of returning nothing.
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.org_members NO FORCE ROW LEVEL SECURITY;
\o :orgs_file
COPY (SELECT * FROM b2b.organizations ORDER BY created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :envs_file
COPY (SELECT * FROM b2b.org_environments ORDER BY org_id) TO STDOUT WITH (FORMAT csv, HEADER);
\o :members_file
COPY (SELECT * FROM b2b.org_members ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported :orgs_file :envs_file :members_file

DROP TABLE IF EXISTS b2b.org_members;
DROP TABLE IF EXISTS b2b.org_environments;
DROP TABLE IF EXISTS b2b.org_roles;
DROP TABLE IF EXISTS b2b.organizations;
DROP FUNCTION IF EXISTS b2b.keep_an_owner();
DROP FUNCTION IF EXISTS b2b.create_org_environments();
DROP FUNCTION IF EXISTS b2b.touch_updated_at();
DROP FUNCTION IF EXISTS b2b.current_org_id();
DROP FUNCTION IF EXISTS b2b.current_environment();
DROP TYPE IF EXISTS b2b.org_role;
DROP TYPE IF EXISTS b2b.environment;
DROP TYPE IF EXISTS b2b.org_status;
REVOKE ALL ON SCHEMA b2b FROM b2b_app;
DROP SCHEMA IF EXISTS b2b;
DELETE FROM _migrations_tracker WHERE filename = '041_b2b_tenancy.sql';
COMMIT;
