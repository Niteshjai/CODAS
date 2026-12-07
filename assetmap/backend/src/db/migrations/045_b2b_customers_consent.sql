-- 045: Institution platform, Phase 3: pseudonymous end customers and consent records (b2b_gateway).
-- See b2b_gateway/docs/adr/0004-customers-consent-and-ingestion.md.
-- Rollback: rollback/045_b2b_customers_consent.rollback.sql
--
-- An end customer is the institution's customer, known to AssetMap only by an org-scoped random
-- id. The institution may attach its own reference (a CRM id), which is stored only as a keyed
-- hash (key outside the database) so it can be looked up but not read back. Raw identifiers
-- (Aadhaar, PAN, mobile, email, account numbers) are refused by the gateway before they get here.
--
-- A consent record is the institution's statement that its customer consented to a purpose and a
-- set of data scopes until an expiry. The institution is the data fiduciary and keeps the
-- evidence; AssetMap stores the institution's reference to it. Consents are never edited or
-- deleted by the gateway: the only change is revocation (and marking expiry as processed).

CREATE TABLE IF NOT EXISTS b2b.end_customers (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment        b2b.environment NOT NULL,
  external_ref_hash  TEXT CHECK (external_ref_hash ~ '^[0-9a-f]{64}$'),
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'erased')),
  created_by_key     UUID,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  erased_at          TIMESTAMPTZ,
  UNIQUE (org_id, environment, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_end_customers_external_ref
  ON b2b.end_customers (org_id, environment, external_ref_hash) WHERE external_ref_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_end_customers_created ON b2b.end_customers (org_id, environment, created_at DESC);

CREATE TABLE IF NOT EXISTS b2b.consent_records (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment        b2b.environment NOT NULL,
  customer_id        UUID NOT NULL,
  purpose            TEXT NOT NULL CHECK (purpose IN ('credit_assessment', 'wealth_advisory', 'estate_planning', 'insurance_advisory')),
  data_scopes        TEXT[] NOT NULL CHECK (
                       cardinality(data_scopes) > 0 AND
                       data_scopes <@ ARRAY['accounts','investments','insurance','liabilities','property','transactions']::text[]),
  granted_at         TIMESTAMPTZ NOT NULL,
  expires_at         TIMESTAMPTZ NOT NULL,
  collected_by       TEXT NOT NULL CHECK (collected_by IN ('institution_digital', 'institution_assisted', 'account_aggregator')),
  evidence_ref       TEXT CHECK (char_length(evidence_ref) BETWEEN 1 AND 200),
  artifact_id        TEXT CHECK (char_length(artifact_id) BETWEEN 1 AND 200),
  recorded_by_key    UUID,
  recorded_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at         TIMESTAMPTZ,
  revocation_reason  TEXT CHECK (revocation_reason IN ('customer_request', 'institution_request', 'artifact_revoked', 'other')),
  revoked_by_key     UUID,
  expiry_processed_at TIMESTAMPTZ,
  CHECK (expires_at > granted_at),
  CHECK ((revoked_at IS NULL) = (revocation_reason IS NULL)),
  UNIQUE (org_id, environment, id),
  -- The customer must belong to the same org AND environment as the consent
  FOREIGN KEY (org_id, environment, customer_id) REFERENCES b2b.end_customers (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_consents_customer ON b2b.consent_records (org_id, environment, customer_id, purpose);
CREATE INDEX IF NOT EXISTS idx_consents_expiry ON b2b.consent_records (org_id, environment, expires_at)
  WHERE revoked_at IS NULL AND expiry_processed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_consents_artifact
  ON b2b.consent_records (org_id, environment, artifact_id) WHERE artifact_id IS NOT NULL;

-- Revocation is final; nothing else about a consent changes after it is recorded
CREATE OR REPLACE FUNCTION b2b.consent_records_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.org_id, NEW.environment, NEW.customer_id, NEW.purpose, NEW.data_scopes, NEW.granted_at,
      NEW.expires_at, NEW.collected_by, NEW.evidence_ref, NEW.artifact_id, NEW.recorded_by_key, NEW.recorded_at)
     IS DISTINCT FROM
     (OLD.id, OLD.org_id, OLD.environment, OLD.customer_id, OLD.purpose, OLD.data_scopes, OLD.granted_at,
      OLD.expires_at, OLD.collected_by, OLD.evidence_ref, OLD.artifact_id, OLD.recorded_by_key, OLD.recorded_at) THEN
    RAISE EXCEPTION 'consent records cannot be changed, only revoked' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at, NEW.revocation_reason, NEW.revoked_by_key)
     IS DISTINCT FROM (OLD.revoked_at, OLD.revocation_reason, OLD.revoked_by_key) THEN
    RAISE EXCEPTION 'a revoked consent stays revoked' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS consent_records_guard ON b2b.consent_records;
CREATE TRIGGER consent_records_guard BEFORE UPDATE ON b2b.consent_records
  FOR EACH ROW EXECUTE FUNCTION b2b.consent_records_guard();

ALTER TABLE b2b.end_customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.end_customers   FORCE  ROW LEVEL SECURITY;
ALTER TABLE b2b.consent_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.consent_records FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON b2b.end_customers;
CREATE POLICY tenant_isolation ON b2b.end_customers
  USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
  WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment());
DROP POLICY IF EXISTS tenant_isolation ON b2b.consent_records;
CREATE POLICY tenant_isolation ON b2b.consent_records
  USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
  WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment());

GRANT SELECT, INSERT ON b2b.end_customers TO b2b_app;
GRANT UPDATE (status, erased_at) ON b2b.end_customers TO b2b_app;
GRANT SELECT, INSERT ON b2b.consent_records TO b2b_app;
GRANT UPDATE (revoked_at, revocation_reason, revoked_by_key, expiry_processed_at) ON b2b.consent_records TO b2b_app;
