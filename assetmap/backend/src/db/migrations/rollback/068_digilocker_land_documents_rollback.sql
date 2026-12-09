-- Rollback for 068_digilocker_land_documents.sql. DESTRUCTIVE: drops the users' DigiLocker
-- connections and the encrypted URIs of matched land documents. The parcels keep
-- digilocker_doc_available; users reconnect DigiLocker to fetch the documents again. Export first.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/068_digilocker_land_documents_rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set connections_file :backup_dir '/digilocker_connections_' :ts '.csv'
\set land_file :backup_dir '/land_records_digilocker_uri_' :ts '.csv'

BEGIN;
\o :connections_file
COPY (SELECT * FROM legacy.digilocker_connections ORDER BY user_id) TO STDOUT WITH (FORMAT csv, HEADER);
\o :land_file
COPY (SELECT id, digilocker_doc_uri_enc FROM accounts.land_records WHERE digilocker_doc_uri_enc IS NOT NULL ORDER BY id) TO STDOUT WITH (FORMAT csv, HEADER);
\o
DROP TABLE IF EXISTS legacy.digilocker_connections;
ALTER TABLE accounts.land_records DROP COLUMN IF EXISTS digilocker_doc_uri_enc;
DELETE FROM public._migrations_tracker WHERE filename = '068_digilocker_land_documents.sql';
COMMIT;
