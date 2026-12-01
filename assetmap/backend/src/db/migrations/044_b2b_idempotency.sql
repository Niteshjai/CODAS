-- 044: Institution platform, Phase 2: Idempotency-Key records for POST requests (b2b_gateway).
-- Rollback: rollback/044_b2b_idempotency.rollback.sql
--
-- Scoped per org and environment. A record holds a hash of the request and, once the request
-- finished, its status and (field-encrypted) response body for replay. Records expire after
-- 24 hours and are purged per tenant by the gateway.

CREATE TABLE IF NOT EXISTS b2b.idempotency_keys (
  org_id             UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment        b2b.environment NOT NULL,
  idem_key           TEXT NOT NULL CHECK (idem_key ~ '^[A-Za-z0-9_.:-]{8,255}$'),
  api_key_id         UUID,
  request_hash       TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  state              TEXT NOT NULL CHECK (state IN ('in_progress', 'completed')),
  response_status    INTEGER,
  response_body_enc  TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at         TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (org_id, environment, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expiry ON b2b.idempotency_keys (org_id, environment, expires_at);

ALTER TABLE b2b.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.idempotency_keys FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON b2b.idempotency_keys;
CREATE POLICY tenant_isolation ON b2b.idempotency_keys
  USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
  WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment());

GRANT SELECT, INSERT, UPDATE, DELETE ON b2b.idempotency_keys TO b2b_app;
