-- Rollback for 069_commerce_waitlist.sql. DESTRUCTIVE: drops the launch waitlist. The export keeps
-- the rows as stored (addresses stay encrypted, decrypt with ENCRYPTION_KEY). Export first, always.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/069_commerce_waitlist_rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set waitlist_file :backup_dir '/commerce_waitlist_signups_' :ts '.csv'

BEGIN;
\o :waitlist_file
COPY (SELECT * FROM commerce.waitlist_signups ORDER BY created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported 069 data to :backup_dir

DROP TABLE IF EXISTS commerce.waitlist_signups;

DELETE FROM _migrations_tracker WHERE filename = '069_commerce_waitlist.sql';
COMMIT;
