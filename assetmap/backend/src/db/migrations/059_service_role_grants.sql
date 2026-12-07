-- 059: Microservices phase M7 (part B): complete the per-service database roles.
-- See assetmap/docs/microservices-plan.md (phase M7, "Schemas and compatibility views").
-- Rollback: rollback/059_service_role_grants_rollback.sql
--
-- After this migration a login that is a member of svc_<service> reaches only what that service
-- legitimately needs, so the service boundary is enforced by Postgres and not only by the
-- ownership ratchet test. The login roles themselves are created by an operator
-- (`npm run db:service-logins`); no passwords live in migrations. The all-in-one process keeps its
-- owner login, which is unaffected by any of this.
--
-- Per svc_<service> role (055 and 056 already granted the first three; they are repeated so the
-- file stands on its own and is idempotent):
--   1. USAGE on its own schema, ALL on the tables, views and sequences in it, and default
--      privileges for objects the migration owner creates there later.
--   2. A permissive row-level-security policy "svc_<service>_access" (USING true) on every table of
--      its schema that has RLS enabled. The isolation policies on those tables key on
--      current_setting('app.current_user_id'), which no service ever sets: they have only ever
--      been bypassed because the app logs in as the table owner. A non-owner login would see no
--      rows (or fail on the unset setting), so the service roles get an explicit allow-all policy.
--      Policies are OR-ed, so other roles (b2b_app, ...) keep the isolation policies. A future
--      migration that enables RLS on a service table must add the same policy (a test checks it).
--   3. USAGE on schema public and on every enum/domain type in it (audit_action, consent_status,
--      estate_status, fi_type, ...), EXECUTE on the public trigger functions its tables use and on
--      uuid_generate_v4() (column default of platform.audit_logs).
--   4. platform.audit_logs: INSERT plus SELECT (id) (the models do INSERT ... RETURNING id), and
--      for svc_identity and svc_accounts the whole-table SELECT (identity's log viewer and activity
--      feed, accounts' /api/reports/audit-log). No UPDATE or DELETE: the immutability trigger
--      stays the second line of defence.
--   5. Its own outbox_events / inbox_events (granted by 055; the table ALL in step 1 covers them).
--   6. Nothing on any other service schema: every other service schema, schema b2b / b2b_legacy and
--      the public tables are revoked explicitly (a no-op unless something granted them earlier).
--
-- Known exception, removed in phase M8: svc_identity may DELETE FROM public.b2b_user_consents
-- (SELECT on user_id for the WHERE clause), because identity's erasure saga still deletes the
-- gateway's consent rows (src/platform/ownershipBaseline.json).
--
-- Nothing in the code creates objects at runtime or uses LISTEN/NOTIFY or temp tables, so no
-- service role gets CREATE on its schema. Sequences: only spend.spend_alert_log_id_seq exists
-- (covered by ALL ON ALL SEQUENCES); pg_advisory_xact_lock needs no grant.

DO $mig$
DECLARE
  svc text;
  other text;
  rl text;
  r record;
  svcs text[] := ARRAY['identity', 'accounts', 'spend', 'legacy', 'family', 'commerce'];
BEGIN
  FOREACH svc IN ARRAY svcs LOOP
    rl := 'svc_' || svc;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rl) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', rl);
    END IF;

    -- 1. own schema
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', svc, rl);
    EXECUTE format('GRANT ALL ON ALL TABLES IN SCHEMA %I TO %I', svc, rl);
    EXECUTE format('GRANT ALL ON ALL SEQUENCES IN SCHEMA %I TO %I', svc, rl);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT ALL ON TABLES TO %I', svc, rl);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT ALL ON SEQUENCES TO %I', svc, rl);

    -- 2. allow-all RLS policy for the service role on its RLS-enabled tables
    FOR r IN
      SELECT c.relname FROM pg_class c
       WHERE c.relnamespace = to_regnamespace(svc) AND c.relkind IN ('r', 'p') AND c.relrowsecurity
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', 'svc_' || svc || '_access', svc, r.relname);
      EXECUTE format('CREATE POLICY %I ON %I.%I AS PERMISSIVE FOR ALL TO %I USING (true) WITH CHECK (true)',
                     'svc_' || svc || '_access', svc, r.relname, rl);
    END LOOP;

    -- 3. public: schema, shared types, trigger functions
    EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', rl);
    FOR r IN
      SELECT t.oid::regtype::text AS typ FROM pg_type t
       WHERE t.typnamespace = 'public'::regnamespace AND t.typtype IN ('e', 'd')
    LOOP
      EXECUTE format('GRANT USAGE ON TYPE %s TO %I', r.typ, rl);
    END LOOP;
    FOR r IN
      SELECT DISTINCT p.oid::regprocedure::text AS fn
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal AND p.pronamespace = 'public'::regnamespace
         AND (c.relnamespace = to_regnamespace(svc) OR c.relnamespace = to_regnamespace('platform'))
    LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', r.fn, rl);
    END LOOP;
    IF to_regprocedure('public.uuid_generate_v4()') IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.uuid_generate_v4() TO %I', rl);
    END IF;

    -- 4. platform
    EXECUTE format('GRANT USAGE ON SCHEMA platform TO %I', rl);
    IF to_regclass('platform.audit_logs') IS NOT NULL THEN
      EXECUTE format('GRANT INSERT ON platform.audit_logs TO %I', rl);
      IF svc IN ('identity', 'accounts') THEN
        EXECUTE format('GRANT SELECT ON platform.audit_logs TO %I', rl);
      ELSE
        EXECUTE format('GRANT SELECT (id) ON platform.audit_logs TO %I', rl);
      END IF;
    END IF;
    FOR r IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = to_regnamespace('platform') AND c.relkind = 'S' LOOP
      EXECUTE format('GRANT USAGE ON SEQUENCE platform.%I TO %I', r.relname, rl);
    END LOOP;

    -- 6. nothing on the other services' schemas, the gateway's schemas or public tables
    FOREACH other IN ARRAY svcs LOOP
      CONTINUE WHEN other = svc;
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', other, rl);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', other, rl);
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', other, rl);
    END LOOP;
    FOREACH other IN ARRAY ARRAY['b2b', 'b2b_legacy'] LOOP
      IF to_regnamespace(other) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', other, rl);
        EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', other, rl);
        EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', other, rl);
      END IF;
    END LOOP;
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', rl);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', rl);
  END LOOP;

  -- known exception until M8 (see the header)
  IF EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
              AND c.relname = 'b2b_user_consents' AND c.relkind IN ('r', 'p')) THEN
    GRANT SELECT (user_id), DELETE ON public.b2b_user_consents TO svc_identity;
  END IF;
END
$mig$;
