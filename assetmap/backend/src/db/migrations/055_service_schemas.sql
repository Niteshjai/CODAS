-- 055: Microservices phase M1: service schemas, event outbox/inbox tables and group roles.
-- See assetmap/docs/microservices-plan.md ("How services talk" -> Events, phase M1).
-- Rollback: rollback/055_service_schemas_rollback.sql
--
-- Creates one Postgres schema per service (identity, accounts, spend, legacy, family, commerce)
-- plus `platform` for cross-cutting tables. Existing tables stay in `public` for now; a later
-- phase moves them into their owner's schema. What lives in each service schema today is the
-- transactional outbox (events a service publishes, written in the same transaction as the
-- change) and the inbox (ids of events it has already handled, for exactly-once effect).
--
-- Each service gets a NOLOGIN group role (svc_<service>) that may use its own schema only.
-- Operators create login roles later and GRANT the group role to them; no passwords here.

CREATE SCHEMA IF NOT EXISTS identity;
CREATE SCHEMA IF NOT EXISTS accounts;
CREATE SCHEMA IF NOT EXISTS spend;
CREATE SCHEMA IF NOT EXISTS legacy;
CREATE SCHEMA IF NOT EXISTS family;
CREATE SCHEMA IF NOT EXISTS commerce;
CREATE SCHEMA IF NOT EXISTS platform;

DO $$
DECLARE
  svc text;
BEGIN
  FOREACH svc IN ARRAY ARRAY['identity', 'accounts', 'spend', 'legacy', 'family', 'commerce'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_' || svc) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', 'svc_' || svc);
    END IF;

    EXECUTE format($t$
      CREATE TABLE IF NOT EXISTS %I.outbox_events (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        event_type   text NOT NULL,
        aggregate_id text,
        payload      jsonb NOT NULL DEFAULT '{}',
        occurred_at  timestamptz NOT NULL DEFAULT now(),
        published_at timestamptz,
        attempts     int NOT NULL DEFAULT 0,
        last_error   text
      )$t$, svc);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS outbox_events_unpublished_idx ON %I.outbox_events (occurred_at) WHERE published_at IS NULL', svc);
    EXECUTE format($t$
      CREATE TABLE IF NOT EXISTS %I.inbox_events (
        consumer   text NOT NULL,
        event_id   uuid NOT NULL,
        event_type text NOT NULL,
        handled_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (consumer, event_id)
      )$t$, svc);

    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', svc, 'svc_' || svc);
    EXECUTE format('GRANT ALL ON %I.outbox_events, %I.inbox_events TO %I', svc, svc, 'svc_' || svc);
    EXECUTE format('GRANT USAGE ON SCHEMA platform TO %I', 'svc_' || svc);
  END LOOP;
END $$;
