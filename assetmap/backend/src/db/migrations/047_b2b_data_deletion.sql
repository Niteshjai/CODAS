-- 047: Institution platform, Phase 3: deletion of customer data when consent ends (b2b_gateway).
-- See b2b_gateway/docs/adr/0004-customers-consent-and-ingestion.md.
-- Rollback: rollback/047_b2b_data_deletion.rollback.sql
--
-- Revoking a consent (or its expiry) inserts a request here in the same transaction, then the
-- gateway's deletion worker deletes every data scope the customer no longer has a valid consent
-- for, and records what it deleted. Access stops at revocation (consent is checked on every
-- request); this table makes the follow-up deletion durable even if the queue is down, because a
-- sweep re-queues requests that stay queued.

CREATE TABLE IF NOT EXISTS b2b.data_deletion_requests (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment        b2b.environment NOT NULL,
  customer_id        UUID NOT NULL,
  trigger            TEXT NOT NULL CHECK (trigger IN ('consent_revoked', 'consent_expired')),
  consent_id         UUID,
  status             TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'completed')),
  requested_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts           INTEGER NOT NULL DEFAULT 0,
  completed_at       TIMESTAMPTZ,
  deleted_scopes     TEXT[],
  deleted_counts     JSONB,
  CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  FOREIGN KEY (org_id, environment, customer_id) REFERENCES b2b.end_customers (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_deletion_requests_queued ON b2b.data_deletion_requests (org_id, environment, requested_at)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_deletion_requests_customer ON b2b.data_deletion_requests (org_id, environment, customer_id);

ALTER TABLE b2b.data_deletion_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.data_deletion_requests FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON b2b.data_deletion_requests;
CREATE POLICY tenant_isolation ON b2b.data_deletion_requests
  USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
  WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment());

GRANT SELECT, INSERT ON b2b.data_deletion_requests TO b2b_app;
GRANT UPDATE (status, attempts, completed_at, deleted_scopes, deleted_counts) ON b2b.data_deletion_requests TO b2b_app;
