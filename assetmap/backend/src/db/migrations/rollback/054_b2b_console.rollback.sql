-- Rollback for 054_b2b_console.sql. DESTRUCTIVE: drops console sessions, invites, branding and
-- every member's console credentials (members must enrol again after re-applying 054).
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v backup_dir=/secure/backups \
--        -f assetmap/backend/src/db/migrations/rollback/054_b2b_console.rollback.sql
--
-- The credentials export holds password hashes and encrypted authenticator secrets: store it like
-- any other secret material, and delete it once it is no longer needed.

\set ON_ERROR_STOP on
\if :{?backup_dir}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Pass -v backup_dir=<directory> so the data is exported before it is dropped'; END $$;
\endif

SELECT to_char(NOW(), 'YYYYMMDD"T"HH24MISS') AS ts \gset
\set creds_file    :backup_dir '/b2b_member_credentials_' :ts '.csv'
\set invites_file  :backup_dir '/b2b_member_invites_' :ts '.csv'
\set sessions_file :backup_dir '/b2b_console_sessions_' :ts '.csv'
\set branding_file :backup_dir '/b2b_org_branding_' :ts '.csv'

-- One transaction: see 043's rollback for why FORCE RLS is lifted before exporting
BEGIN;
SET LOCAL row_security = off;
ALTER TABLE b2b.org_members NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.member_invites NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.console_sessions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.org_branding NO FORCE ROW LEVEL SECURITY;
\o :creds_file
COPY (SELECT id, org_id, password_hash, totp_secret_enc, totp_last_step, recovery_code_hashes, failed_logins, locked_until, password_changed_at
        FROM b2b.org_members WHERE password_hash IS NOT NULL ORDER BY org_id, id) TO STDOUT WITH (FORMAT csv, HEADER);
\o :invites_file
COPY (SELECT * FROM b2b.member_invites ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :sessions_file
COPY (SELECT id, org_id, member_id, created_at, last_seen_at, expires_at, revoked_at, source_ip FROM b2b.console_sessions ORDER BY org_id, created_at) TO STDOUT WITH (FORMAT csv, HEADER);
\o :branding_file
COPY (SELECT org_id, primary_color, email_sender_name, encode(logo, 'base64') AS logo_base64, logo_content_type, logo_sha256, updated_by, updated_at
        FROM b2b.org_branding ORDER BY org_id) TO STDOUT WITH (FORMAT csv, HEADER);
\o
\echo exported console tables to :backup_dir

DROP FUNCTION IF EXISTS b2b.console_login_candidates(text);
DROP FUNCTION IF EXISTS b2b.resolve_console_session(text);
DROP FUNCTION IF EXISTS b2b.resolve_member_invite(text);
-- The lookup indexes hold only hashes and ids derivable from the exported tables
DROP TRIGGER IF EXISTS org_members_console_login_index ON b2b.org_members;
DROP TABLE IF EXISTS b2b.console_login_index;
DROP TABLE IF EXISTS b2b.console_session_index;
DROP TABLE IF EXISTS b2b.member_invite_index;
DROP TABLE IF EXISTS b2b.console_sessions;
DROP TABLE IF EXISTS b2b.member_invites;
DROP TABLE IF EXISTS b2b.org_branding;
DROP INDEX IF EXISTS b2b.idx_org_members_email_hash;
ALTER TABLE b2b.org_members DROP CONSTRAINT IF EXISTS org_members_credentials_paired;
ALTER TABLE b2b.org_members
  DROP COLUMN IF EXISTS password_hash,
  DROP COLUMN IF EXISTS totp_secret_enc,
  DROP COLUMN IF EXISTS totp_last_step,
  DROP COLUMN IF EXISTS recovery_code_hashes,
  DROP COLUMN IF EXISTS failed_logins,
  DROP COLUMN IF EXISTS locked_until,
  DROP COLUMN IF EXISTS password_changed_at;
DROP FUNCTION IF EXISTS b2b.index_console_login();
DROP FUNCTION IF EXISTS b2b.index_console_session();
DROP FUNCTION IF EXISTS b2b.index_member_invite();
DROP FUNCTION IF EXISTS b2b.console_token_immutable();
ALTER TABLE b2b.org_members FORCE ROW LEVEL SECURITY;
DELETE FROM _migrations_tracker WHERE filename = '054_b2b_console.sql';
COMMIT;
