-- 051: Institution platform, Phase 7: webhooks v2 (b2b_gateway).
-- See b2b_gateway/docs/adr/0008-webhooks.md. Rollback: rollback/051_b2b_webhooks.rollback.sql
--
-- Per-organisation webhook endpoints with encrypted signing secrets, an event outbox written in
-- the same transaction as the change it reports, one delivery per endpoint and event, and a log
-- of every attempt. Deliveries run on the fair job queue (kind 'webhook_delivery'), so one
-- organisation's slow or failing endpoint cannot hold up the others. Deliveries that use up their
-- attempts are 'dead' (the dead-letter list) and can be replayed.
--
-- Replaces the 009 webhook tables (public.b2b_webhook_endpoints / b2b_webhook_deliveries). They are
-- NOT dropped: they move, with their data, to schema b2b_legacy as a backup; the rollback moves
-- them back.

CREATE TABLE IF NOT EXISTS b2b.webhook_endpoints (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                  UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment             b2b.environment NOT NULL,
  url                     TEXT NOT NULL CHECK (url ~ '^https://' AND char_length(url) <= 2048),
  description             TEXT CHECK (char_length(description) <= 200),
  event_types             TEXT[] NOT NULL CHECK (cardinality(event_types) > 0 AND event_types <@
                            ARRAY['assessment.completed','estate_report.completed','consent.revoked','data.refreshed','key.expiring']::text[]),
  secret_enc              TEXT NOT NULL,
  previous_secret_enc     TEXT,
  previous_secret_expires_at TIMESTAMPTZ,
  status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'deleted')),
  disabled_reason         TEXT CHECK (disabled_reason IN ('manual', 'repeated_failures')),
  consecutive_dead        INTEGER NOT NULL DEFAULT 0,
  created_by_key          UUID,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, environment, id)
);
CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_org ON b2b.webhook_endpoints (org_id, environment) WHERE status <> 'deleted';

CREATE TABLE IF NOT EXISTS b2b.webhook_events (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                  UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment             b2b.environment NOT NULL,
  type                    TEXT NOT NULL CHECK (type ~ '^[a-z_]+\.[a-z_]+$'),
  payload                 JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, environment, id)
);
CREATE INDEX IF NOT EXISTS idx_webhook_events_org ON b2b.webhook_events (org_id, environment, created_at DESC);

CREATE TABLE IF NOT EXISTS b2b.webhook_deliveries (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                  UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment             b2b.environment NOT NULL,
  event_id                UUID NOT NULL,
  endpoint_id             UUID NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'retrying', 'delivered', 'dead', 'cancelled')),
  attempts                INTEGER NOT NULL DEFAULT 0,
  last_attempt_at         TIMESTAMPTZ,
  last_status_code        INTEGER,
  last_error_code         TEXT,
  delivered_at            TIMESTAMPTZ,
  replay_of               UUID,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, environment, id),
  FOREIGN KEY (org_id, environment, event_id) REFERENCES b2b.webhook_events (org_id, environment, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, environment, endpoint_id) REFERENCES b2b.webhook_endpoints (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint ON b2b.webhook_deliveries (org_id, environment, endpoint_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status ON b2b.webhook_deliveries (org_id, environment, status, created_at DESC);

CREATE TABLE IF NOT EXISTS b2b.webhook_delivery_attempts (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                  UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment             b2b.environment NOT NULL,
  delivery_id             UUID NOT NULL,
  attempt                 INTEGER NOT NULL,
  attempted_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status_code             INTEGER,
  error_code              TEXT,
  duration_ms             INTEGER,
  FOREIGN KEY (org_id, environment, delivery_id) REFERENCES b2b.webhook_deliveries (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_webhook_attempts_delivery ON b2b.webhook_delivery_attempts (org_id, environment, delivery_id, attempt);

-- Which key.expiring notices were sent, so each threshold is notified once per key
CREATE TABLE IF NOT EXISTS b2b.key_expiry_notices (
  org_id                  UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment             b2b.environment NOT NULL,
  api_key_id              UUID NOT NULL,
  threshold_days          INTEGER NOT NULL CHECK (threshold_days IN (14, 7, 1)),
  sent_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, environment, api_key_id, threshold_days)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['webhook_endpoints', 'webhook_events', 'webhook_deliveries', 'webhook_delivery_attempts', 'key_expiry_notices'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON b2b.webhook_endpoints TO b2b_app;
GRANT UPDATE (url, description, event_types, secret_enc, previous_secret_enc, previous_secret_expires_at, status, disabled_reason, consecutive_dead, updated_at)
  ON b2b.webhook_endpoints TO b2b_app;
GRANT SELECT, INSERT ON b2b.webhook_events TO b2b_app;
GRANT SELECT, INSERT ON b2b.webhook_deliveries TO b2b_app;
GRANT UPDATE (status, attempts, last_attempt_at, last_status_code, last_error_code, delivered_at) ON b2b.webhook_deliveries TO b2b_app;
GRANT SELECT, INSERT ON b2b.webhook_delivery_attempts TO b2b_app;
GRANT SELECT, INSERT ON b2b.key_expiry_notices TO b2b_app;

-- Webhook deliveries run on the fair job queue (049); they may make more attempts than pack jobs
ALTER TABLE b2b.job_queue DROP CONSTRAINT IF EXISTS job_queue_kind_check;
ALTER TABLE b2b.job_queue ADD CONSTRAINT job_queue_kind_check CHECK (kind IN ('assessment', 'estate_report', 'webhook_delivery'));

-- Back up the 009 webhook tables: same data, out of the way, restorable by the rollback
CREATE SCHEMA IF NOT EXISTS b2b_legacy;
DO $$
BEGIN
  IF to_regclass('public.b2b_webhook_deliveries') IS NOT NULL THEN
    ALTER TABLE public.b2b_webhook_deliveries SET SCHEMA b2b_legacy;
  END IF;
  IF to_regclass('public.b2b_webhook_endpoints') IS NOT NULL THEN
    ALTER TABLE public.b2b_webhook_endpoints SET SCHEMA b2b_legacy;
  END IF;
END $$;
COMMENT ON SCHEMA b2b_legacy IS 'Backups of replaced B2B tables (009 webhooks, moved by migration 051). Not used by any service.';
