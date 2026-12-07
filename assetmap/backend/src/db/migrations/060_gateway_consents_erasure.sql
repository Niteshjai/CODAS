-- 060: the B2B gateway deletes its own public.b2b_user_consents rows when an account is erased.
--
-- Until now identity's erasure saga deleted them (migration 059's documented exception: svc_identity
-- got SELECT (user_id) and DELETE on public.b2b_user_consents, and src/identity/userErasure.ts ran
-- the DELETE). The gateway now consumes identity.user_erasure_requested itself (plus a periodic
-- sweep for users that no longer exist, via identity's /internal/identity/users/exists), so identity
-- no longer touches the table and the last ownership-baseline violation is gone.
--
-- This revokes the exception. Idempotent; a no-op where the table or the role does not exist.
-- Rollback: rollback/060_gateway_consents_erasure_rollback.sql (restores the grant).

DO $mig$
BEGIN
  IF to_regclass('public.b2b_user_consents') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_identity') THEN
    REVOKE SELECT (user_id), DELETE ON public.b2b_user_consents FROM svc_identity;
    -- also any table-level privilege that slipped in some other way
    REVOKE ALL ON public.b2b_user_consents FROM svc_identity;
  END IF;
END
$mig$;
