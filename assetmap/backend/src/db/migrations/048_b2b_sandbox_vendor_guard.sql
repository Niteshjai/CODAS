-- 048: Institution platform, Phase 4: sandbox isolation from real vendors (b2b_gateway).
-- See b2b_gateway/docs/adr/0005-sandbox.md. Rollback: rollback/048_b2b_sandbox_vendor_guard.rollback.sql
--
-- Sandbox must never reach a real or paid vendor (Account Aggregator, KYC, land records, LLM), and
-- production must never use a mock. Every outbound vendor call is written to b2b.vendor_calls
-- BEFORE it is made, in the tenant's transaction (write-ahead), and a trigger checks the vendor
-- against the registry below. A code path that forgets the application check still cannot call a
-- real vendor from sandbox: the ledger insert fails and the call never starts.
--
-- The registry is changed only by migrations (b2b_app can read it, not write it), so application
-- code cannot declare a real vendor to be a mock. Registering a real vendor is a reviewed
-- migration. The ledger also records cost (paise) for metering in Phase 9.

CREATE TABLE IF NOT EXISTS b2b.vendors (
  name         TEXT PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_]{1,39}$'),
  is_mock      BOOLEAN NOT NULL,
  description  TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO b2b.vendors (name, is_mock, description) VALUES
  ('synthetic_generator',     true, 'Deterministic synthetic sandbox data (no network calls)'),
  ('mock_account_aggregator', true, 'Deterministic stand-in for an Account Aggregator fetch (no network calls)')
ON CONFLICT (name) DO NOTHING;

ALTER TABLE b2b.vendors ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.vendors FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS read_all ON b2b.vendors;
CREATE POLICY read_all ON b2b.vendors FOR SELECT USING (true);
GRANT SELECT ON b2b.vendors TO b2b_app;

CREATE TABLE IF NOT EXISTS b2b.vendor_calls (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment  b2b.environment NOT NULL,
  vendor       TEXT NOT NULL REFERENCES b2b.vendors(name),
  operation    TEXT NOT NULL CHECK (operation ~ '^[a-z][a-z0-9_.]{1,59}$'),
  cost_paise   BIGINT NOT NULL DEFAULT 0 CHECK (cost_paise >= 0),
  request_id   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vendor_calls_org ON b2b.vendor_calls (org_id, environment, created_at DESC);

CREATE OR REPLACE FUNCTION b2b.vendor_calls_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE mock BOOLEAN;
BEGIN
  SELECT is_mock INTO mock FROM b2b.vendors WHERE name = NEW.vendor;
  IF mock IS NULL THEN
    RAISE EXCEPTION 'VENDOR_NOT_REGISTERED: %', NEW.vendor USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.environment = 'sandbox' AND NOT mock THEN
    RAISE EXCEPTION 'SANDBOX_VENDOR_BLOCKED: % is a real vendor', NEW.vendor USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.environment = 'production' AND mock THEN
    RAISE EXCEPTION 'MOCK_VENDOR_IN_PRODUCTION: % is a mock', NEW.vendor USING ERRCODE = 'check_violation';
  END IF;
  IF mock AND NEW.cost_paise <> 0 THEN
    RAISE EXCEPTION 'MOCK_VENDOR_COST: mocks cost nothing' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS vendor_calls_guard ON b2b.vendor_calls;
CREATE TRIGGER vendor_calls_guard BEFORE INSERT OR UPDATE ON b2b.vendor_calls
  FOR EACH ROW EXECUTE FUNCTION b2b.vendor_calls_guard();

ALTER TABLE b2b.vendor_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.vendor_calls FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON b2b.vendor_calls;
CREATE POLICY tenant_isolation ON b2b.vendor_calls
  USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
  WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment());

-- Append-only for the gateway
GRANT SELECT, INSERT ON b2b.vendor_calls TO b2b_app;
