-- 046: Institution platform, Phase 3: customer financial data pushed by institutions (b2b_gateway).
-- See b2b_gateway/docs/adr/0004-customers-consent-and-ingestion.md and docs/ingest-schema.md.
-- Rollback: rollback/046_b2b_customer_data.rollback.sql
--
-- Institutions push data for a customer under a consent (POST /v1/customers/:id/data). The
-- gateway normalises it into these org-scoped tables, which are separate from the consumer
-- app's canonical_assets. What is NOT stored, by design:
--   * account numbers: only a keyed hash (for de-duplication) and the last 4 characters;
--   * transaction narrations: used once to classify the transaction, then discarded. Only a
--     keyed hash of a digit-free counterparty token is kept (for recurring-payment detection);
--   * the raw request payload: only its SHA-256.
--
-- Also adds the `data:write` API key scope for the ingestion endpoint.

ALTER TABLE b2b.api_keys DROP CONSTRAINT IF EXISTS api_keys_scopes_check;
ALTER TABLE b2b.api_keys ADD CONSTRAINT api_keys_scopes_check CHECK (
  cardinality(scopes) > 0 AND
  scopes <@ ARRAY['assets:read','cashflow:read','score:read','estate:read','consent:write','data:write','webhooks:manage']::text[]);

CREATE TABLE IF NOT EXISTS b2b.ingest_batches (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment        b2b.environment NOT NULL,
  customer_id        UUID NOT NULL,
  consent_id         UUID NOT NULL,
  source             TEXT NOT NULL CHECK (source IN ('account_aggregator', 'institution_records', 'self_declared')),
  format             TEXT NOT NULL CHECK (format IN ('assetmap.ingest.v1')),
  payload_sha256     TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  api_key_id         UUID,
  request_id         TEXT,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  accounts_received  INTEGER NOT NULL DEFAULT 0,
  accounts_stored    INTEGER NOT NULL DEFAULT 0,
  txns_received      INTEGER NOT NULL DEFAULT 0,
  txns_stored        INTEGER NOT NULL DEFAULT 0,
  txns_duplicate     INTEGER NOT NULL DEFAULT 0,
  items_rejected     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (org_id, environment, id),
  FOREIGN KEY (org_id, environment, customer_id) REFERENCES b2b.end_customers (org_id, environment, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, environment, consent_id) REFERENCES b2b.consent_records (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ingest_batches_customer ON b2b.ingest_batches (org_id, environment, customer_id, received_at DESC);

CREATE TABLE IF NOT EXISTS b2b.customer_accounts (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment        b2b.environment NOT NULL,
  customer_id        UUID NOT NULL,
  data_scope         TEXT NOT NULL CHECK (data_scope IN ('accounts', 'investments', 'insurance', 'liabilities', 'property')),
  asset_type         TEXT NOT NULL CHECK (asset_type ~ '^[a-z][a-z_]{1,39}$'),
  institution_name   TEXT CHECK (char_length(institution_name) BETWEEN 1 AND 120),
  account_ref_hash   TEXT NOT NULL CHECK (account_ref_hash ~ '^[0-9a-f]{64}$'),
  masked_ref         TEXT CHECK (masked_ref ~ '^XX[A-Za-z0-9]{1,4}$'),
  holding            TEXT NOT NULL DEFAULT 'unknown' CHECK (holding IN ('single', 'joint', 'unknown')),
  nominee_status     TEXT NOT NULL DEFAULT 'unknown' CHECK (nominee_status IN ('registered', 'not_registered', 'unknown')),
  current_value      NUMERIC(18, 2),
  value_source       TEXT NOT NULL CHECK (value_source IN ('reported', 'self_declared')),
  valued_at          DATE,
  attributes         JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attributes) = 'object'),
  source             TEXT NOT NULL CHECK (source IN ('account_aggregator', 'institution_records', 'self_declared')),
  first_seen_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_batch_id      UUID,
  UNIQUE (org_id, environment, id),
  UNIQUE (org_id, environment, customer_id, account_ref_hash),
  FOREIGN KEY (org_id, environment, customer_id) REFERENCES b2b.end_customers (org_id, environment, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS b2b.customer_transactions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment        b2b.environment NOT NULL,
  customer_id        UUID NOT NULL,
  account_id         UUID NOT NULL,
  fingerprint        TEXT NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  booked_on          DATE NOT NULL,
  direction          TEXT NOT NULL CHECK (direction IN ('credit', 'debit')),
  amount             NUMERIC(18, 2) NOT NULL CHECK (amount > 0),
  category           TEXT NOT NULL CHECK (category ~ '^[a-z][a-z_]{1,39}$'),
  mode               TEXT CHECK (mode ~ '^[a-z][a-z_]{1,19}$'),
  counterparty_hash  TEXT CHECK (counterparty_hash ~ '^[0-9a-f]{64}$'),
  batch_id           UUID,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, environment, account_id, fingerprint),
  FOREIGN KEY (org_id, environment, account_id) REFERENCES b2b.customer_accounts (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_customer_txns_customer ON b2b.customer_transactions (org_id, environment, customer_id, booked_on);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ingest_batches', 'customer_accounts', 'customer_transactions'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON b2b.ingest_batches TO b2b_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b.customer_accounts TO b2b_app;
GRANT SELECT, INSERT, DELETE ON b2b.customer_transactions TO b2b_app;
