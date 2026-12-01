-- Creates the database role the institution API (b2b_gateway) connects as.
--
-- Why: row-level security is ignored for superusers, for roles with BYPASSRLS and for a table's
-- owner. Today every service connects as the admin role, so no RLS policy is enforced. The
-- gateway must connect as a role that is none of those, so tenant isolation is enforced by
-- Postgres and not only by application code.
--
-- Run once per environment, as the admin role (the one migrations run as):
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
--        -v b2b_app_password="$B2B_APP_PASSWORD" \
--        -f b2b_gateway/db/roles/001_create_b2b_app_role.sql
-- Then give the gateway B2B_APP_DATABASE_URL=postgresql://b2b_app:<password>@<host>/<db>.
-- The password comes from the secrets manager / environment; never commit it.
--
-- Safe to re-run: it re-asserts the role's attributes and sets the password again (rotation).
-- Table privileges are NOT granted here: each Phase 1+ migration grants exactly what the gateway
-- needs on the tables it creates (least privilege), so new tables are never readable by default.
-- Azure Flexible Server: the admin is not a true superuser but can create roles (CREATEROLE).
-- Rollback: 001_create_b2b_app_role.rollback.sql

\set ON_ERROR_STOP on

\if :{?b2b_app_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass the password with -v b2b_app_password=... (from your secrets manager)'; END $$;
\endif

SELECT 'CREATE ROLE b2b_app LOGIN'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'b2b_app') \gexec

-- No superuser, no RLS bypass, cannot create databases or roles, no inherited privileges
ALTER ROLE b2b_app WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
SELECT format('ALTER ROLE b2b_app PASSWORD %L', :'b2b_app_password') \gexec

-- Bound the blast radius of a runaway query or a leaked connection
ALTER ROLE b2b_app SET statement_timeout = '15s';
ALTER ROLE b2b_app SET idle_in_transaction_session_timeout = '30s';

GRANT CONNECT ON DATABASE :"DBNAME" TO b2b_app;
GRANT USAGE ON SCHEMA public TO b2b_app;
-- The gateway reads the migration tracker for its schema_version health check
GRANT SELECT ON TABLE _migrations_tracker TO b2b_app;

SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit
  FROM pg_roles WHERE rolname = 'b2b_app';
