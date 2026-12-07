-- 052: Institution platform, Phase 8: retention policies, verified erasure with certificates,
-- anonymisation, the audit:read scope, and a key-rotation log (b2b_gateway).
-- See b2b_gateway/docs/adr/0009-security-and-compliance.md.
-- Rollback: rollback/052_b2b_retention_erasure.rollback.sql

-- ---- retention policy per org and environment (set by AssetMap on the institution's instruction)
CREATE TABLE IF NOT EXISTS b2b.retention_policies (
  org_id                      UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment                 b2b.environment NOT NULL,
  post_consent_grace_days     INTEGER NOT NULL DEFAULT 0 CHECK (post_consent_grace_days BETWEEN 0 AND 90),
  on_consent_end              TEXT NOT NULL DEFAULT 'delete' CHECK (on_consent_end IN ('delete', 'anonymise')),
  result_retention_days       INTEGER NOT NULL DEFAULT 365 CHECK (result_retention_days BETWEEN 30 AND 3650),
  webhook_log_retention_days  INTEGER NOT NULL DEFAULT 90 CHECK (webhook_log_retention_days BETWEEN 7 AND 365),
  updated_by                  TEXT NOT NULL,
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, environment)
);

-- ---- deletion requests: grace period, anonymisation, erasure and retention triggers
ALTER TABLE b2b.data_deletion_requests ADD COLUMN IF NOT EXISTS not_before TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE b2b.data_deletion_requests ADD COLUMN IF NOT EXISTS action TEXT NOT NULL DEFAULT 'delete' CHECK (action IN ('delete', 'anonymise'));
ALTER TABLE b2b.data_deletion_requests DROP CONSTRAINT IF EXISTS data_deletion_requests_trigger_check;
ALTER TABLE b2b.data_deletion_requests ADD CONSTRAINT data_deletion_requests_trigger_check
  CHECK (trigger IN ('consent_revoked', 'consent_expired', 'erasure_request'));
GRANT UPDATE (action) ON b2b.data_deletion_requests TO b2b_app;

-- ---- anonymisation: data is detached into one pool "customer" per org and environment
ALTER TABLE b2b.end_customers DROP CONSTRAINT IF EXISTS end_customers_status_check;
ALTER TABLE b2b.end_customers ADD CONSTRAINT end_customers_status_check CHECK (status IN ('active', 'erased', 'anonymised_pool'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_end_customers_anonymised_pool ON b2b.end_customers (org_id, environment) WHERE status = 'anonymised_pool';
-- Erasure removes the link to the institution's own customer reference
GRANT UPDATE (external_ref_hash) ON b2b.end_customers TO b2b_app;
GRANT UPDATE (customer_id, counterparty_hash, fingerprint) ON b2b.customer_transactions TO b2b_app;

-- ---- erasure (right to erasure) and its certificate
CREATE TABLE IF NOT EXISTS b2b.erasure_certificates (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  customer_id           UUID NOT NULL,
  reason                TEXT NOT NULL CHECK (reason IN ('data_principal_request', 'institution_request', 'legal_obligation')),
  requested_by_key      UUID,
  requested_at          TIMESTAMPTZ NOT NULL,
  completed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  certificate           JSONB NOT NULL CHECK (jsonb_typeof(certificate) = 'object'),
  sha256                TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  audit_seq             BIGINT,
  UNIQUE (org_id, environment, customer_id),
  FOREIGN KEY (org_id, environment, customer_id) REFERENCES b2b.end_customers (org_id, environment, id) ON DELETE CASCADE
);

-- ---- deletions the retention sweep and erasure perform
GRANT DELETE ON b2b.ingest_batches TO b2b_app;
GRANT DELETE ON b2b.webhook_events, b2b.webhook_deliveries, b2b.webhook_delivery_attempts TO b2b_app;
GRANT DELETE ON b2b.idempotency_keys TO b2b_app;
GRANT UPDATE (comment_enc) ON b2b.result_feedback TO b2b_app;

-- ---- the audit:read scope (auditor export)
ALTER TABLE b2b.api_keys DROP CONSTRAINT IF EXISTS api_keys_scopes_check;
ALTER TABLE b2b.api_keys ADD CONSTRAINT api_keys_scopes_check CHECK (
  cardinality(scopes) > 0 AND
  scopes <@ ARRAY['assets:read','cashflow:read','score:read','estate:read','consent:write','data:write','webhooks:manage','audit:read']::text[]);

-- ---- record of field-encryption key rotations (platform operation; not tenant data)
CREATE TABLE IF NOT EXISTS b2b.key_rotation_runs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operator              TEXT NOT NULL,
  target_key_id         TEXT NOT NULL,
  dry_run               BOOLEAN NOT NULL,
  started_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at           TIMESTAMPTZ,
  reencrypted           JSONB,
  remaining             JSONB
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['retention_policies', 'erasure_certificates'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;
-- Platform registry: owner only (unforced), no tenant access
ALTER TABLE b2b.key_rotation_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS no_tenant_access ON b2b.key_rotation_runs;
CREATE POLICY no_tenant_access ON b2b.key_rotation_runs USING (false);

GRANT SELECT ON b2b.retention_policies TO b2b_app;
GRANT SELECT, INSERT ON b2b.erasure_certificates TO b2b_app;
