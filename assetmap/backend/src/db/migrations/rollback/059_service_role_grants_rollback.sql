-- Rollback for 059_service_role_grants.sql: leaves the grants as they were after 058 (055's and
-- 056's grants stay). Drops the svc_<service>_access RLS policies (a restricted login then sees no
-- rows in RLS tables: switch those processes back to the owner login first), the public type and
-- function grants, the extra platform.audit_logs privileges and the b2b_user_consents exception.
-- Login roles created by `npm run db:service-logins` are not touched.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f assetmap/backend/src/db/migrations/rollback/059_service_role_grants_rollback.sql

BEGIN;

DO $rb$
DECLARE
  svc text;
  rl text;
  r record;
BEGIN
  FOREACH svc IN ARRAY ARRAY['identity', 'accounts', 'spend', 'legacy', 'family', 'commerce'] LOOP
    rl := 'svc_' || svc;
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rl);

    FOR r IN SELECT tablename FROM pg_policies WHERE schemaname = svc AND policyname = 'svc_' || svc || '_access' LOOP
      EXECUTE format('DROP POLICY %I ON %I.%I', 'svc_' || svc || '_access', svc, r.tablename);
    END LOOP;

    FOR r IN SELECT t.oid::regtype::text AS typ FROM pg_type t
              WHERE t.typnamespace = 'public'::regnamespace AND t.typtype IN ('e', 'd') LOOP
      EXECUTE format('REVOKE USAGE ON TYPE %s FROM %I', r.typ, rl);
    END LOOP;
    FOR r IN
      SELECT DISTINCT p.oid::regprocedure::text AS fn
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal AND p.pronamespace = 'public'::regnamespace
         AND (c.relnamespace = to_regnamespace(svc) OR c.relnamespace = to_regnamespace('platform'))
    LOOP
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM %I', r.fn, rl);
    END LOOP;
    IF to_regprocedure('public.uuid_generate_v4()') IS NOT NULL THEN
      EXECUTE format('REVOKE EXECUTE ON FUNCTION public.uuid_generate_v4() FROM %I', rl);
    END IF;
    EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', rl);

    IF to_regclass('platform.audit_logs') IS NOT NULL THEN
      EXECUTE format('REVOKE SELECT (id) ON platform.audit_logs FROM %I', rl);
      IF svc <> 'identity' THEN
        EXECUTE format('REVOKE SELECT ON platform.audit_logs FROM %I', rl);
      END IF;
    END IF;
  END LOOP;

  IF to_regclass('public.b2b_user_consents') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_identity') THEN
    REVOKE SELECT (user_id), DELETE ON public.b2b_user_consents FROM svc_identity;
  END IF;
END
$rb$;

DELETE FROM public._migrations_tracker WHERE filename = '059_service_role_grants.sql';
COMMIT;
