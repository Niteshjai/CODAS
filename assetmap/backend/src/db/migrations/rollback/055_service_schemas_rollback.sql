-- Rollback for 055_service_schemas.sql. DESTRUCTIVE: drops every service's outbox and inbox
-- tables (unpublished events are lost), the service schemas and the svc_* group roles.
-- Touches no other table. Schemas are dropped with RESTRICT, so the rollback fails (and nothing
-- is dropped, it is one transaction) if a later phase has moved tables into a schema: roll that
-- phase back first. Login roles an operator granted these group roles to are left in place.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f assetmap/backend/src/db/migrations/rollback/055_service_schemas_rollback.sql

BEGIN;

DO $$
DECLARE
  svc text;
BEGIN
  FOREACH svc IN ARRAY ARRAY['identity', 'accounts', 'spend', 'legacy', 'family', 'commerce'] LOOP
    EXECUTE format('DROP TABLE IF EXISTS %I.outbox_events', svc);
    EXECUTE format('DROP TABLE IF EXISTS %I.inbox_events', svc);
  END LOOP;

  FOREACH svc IN ARRAY ARRAY['identity', 'accounts', 'spend', 'legacy', 'family', 'commerce'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_' || svc) THEN
      -- Remove remaining privileges (schema USAGE etc.) so the role can be dropped
      EXECUTE format('REVOKE ALL ON SCHEMA platform FROM %I', 'svc_' || svc);
      EXECUTE format('DROP OWNED BY %I', 'svc_' || svc);
      EXECUTE format('DROP ROLE %I', 'svc_' || svc);
    END IF;
    EXECUTE format('DROP SCHEMA IF EXISTS %I RESTRICT', svc);
  END LOOP;

  DROP SCHEMA IF EXISTS platform RESTRICT;
END $$;

COMMIT;
