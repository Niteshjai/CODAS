-- Rollback for 057_user_erasure_saga.sql. Drops the saga state table (an erasure in flight loses
-- its progress: finish or inspect them first with `npm run erasure:status`) and the
-- deletion_requested_at column (a user that was mid-erasure becomes loggable-in again; their
-- partially erased data stays partially erased). The audit_action value USER_DELETION_REQUESTED
-- cannot be removed from the enum and is left in place (harmless).
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f assetmap/backend/src/db/migrations/rollback/057_user_erasure_saga_rollback.sql

BEGIN;
DROP TABLE IF EXISTS identity.user_erasures;
ALTER TABLE identity.users DROP COLUMN IF EXISTS deletion_requested_at;
DELETE FROM public._migrations_tracker WHERE filename = '057_user_erasure_saga.sql';
COMMIT;
