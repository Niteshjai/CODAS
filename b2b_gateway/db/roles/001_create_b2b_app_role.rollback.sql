-- Rollback for 001_create_b2b_app_role.sql: removes the b2b_app role.
--
-- Before running: point the gateway back at its previous DATABASE_URL, or it loses its
-- connection. b2b_app owns no objects (migrations run as the admin role), so this only revokes
-- privileges and drops the role; no data is touched.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f b2b_gateway/db/roles/001_create_b2b_app_role.rollback.sql
--
-- The role exists cluster-wide: if it was granted privileges in other databases, run the
-- DROP OWNED step in each of them first, or DROP ROLE fails with "privileges for database ...".

\set ON_ERROR_STOP on

SELECT 'DROP OWNED BY b2b_app'
 WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'b2b_app') \gexec

DROP ROLE IF EXISTS b2b_app;
