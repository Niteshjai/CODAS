-- Rollback for 060_gateway_consents_erasure.sql: gives svc_identity back the 059 exception
-- (SELECT (user_id), DELETE on public.b2b_user_consents). Only useful together with the old
-- src/identity/userErasure.ts that deletes those rows during account erasure.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f assetmap/backend/src/db/migrations/rollback/060_gateway_consents_erasure_rollback.sql

BEGIN;

DO $rb$
BEGIN
  IF to_regclass('public.b2b_user_consents') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_identity') THEN
    GRANT SELECT (user_id), DELETE ON public.b2b_user_consents TO svc_identity;
  END IF;
END
$rb$;

DELETE FROM public._migrations_tracker WHERE filename = '060_gateway_consents_erasure.sql';

COMMIT;
