-- Rollback for 042_b2b_audit_log.sql. DESTRUCTIVE: drops the institution audit log.
--
-- It first exports both tables to CSV in backup_dir (keep these: the audit trail may be subject
-- to retention obligations). Roll back later migrations first.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/042_b2b_audit_log.rollback.sql
--
-- (\copy does not expand psql variables, so exports use \o <file> with COPY ... TO STDOUT.)

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the audit log is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set events_file :backup_dir '/b2b_audit_events_' :ts '.csv'
\set heads_file  :backup_dir '/b2b_audit_chain_heads_' :ts '.csv'

-- Export and drop run in ONE transaction. FORCE ROW LEVEL SECURITY applies to the table owner, so
-- without a tenant set an owner that is not a superuser would export zero rows and then drop the
-- data. NO FORCE (owners then bypass RLS) is undone by the ROLLBACK if anything fails, and
-- row_security = off makes any query RLS would still filter fail instead of returning nothing.
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.audit_events NO FORCE ROW LEVEL SECURITY;
\o :events_file
COPY (SELECT * FROM b2b.audit_events ORDER BY org_id, seq) TO STDOUT WITH (FORMAT csv, HEADER);
\o :heads_file
COPY (SELECT * FROM b2b.audit_chain_heads ORDER BY org_id) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported :events_file and :heads_file

DROP TABLE IF EXISTS b2b.audit_events;
DROP TABLE IF EXISTS b2b.audit_chain_heads;
DROP FUNCTION IF EXISTS b2b.audit_events_immutable();
DELETE FROM _migrations_tracker WHERE filename = '042_b2b_audit_log.sql';
COMMIT;
