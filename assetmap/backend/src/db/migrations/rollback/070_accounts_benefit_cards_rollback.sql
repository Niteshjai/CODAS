-- Rollback for 070_accounts_benefit_cards.sql. DESTRUCTIVE: drops the "Not for me" choices and the
-- suggestion counts. The export keeps the rows as stored (user ids, card ids, times; no PII). Export first, always.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/070_accounts_benefit_cards_rollback.sql

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set dismissals_file :backup_dir '/accounts_benefit_dismissals_' :ts '.csv'
\set events_file :backup_dir '/accounts_benefit_events_' :ts '.csv'

BEGIN;
\o :dismissals_file
COPY (SELECT * FROM accounts.benefit_dismissals ORDER BY dismissed_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :events_file
COPY (SELECT * FROM accounts.benefit_events ORDER BY first_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported 070 data to :backup_dir

DROP TABLE IF EXISTS accounts.benefit_events;
DROP TABLE IF EXISTS accounts.benefit_dismissals;

DELETE FROM _migrations_tracker WHERE filename = '070_accounts_benefit_cards.sql';
COMMIT;
