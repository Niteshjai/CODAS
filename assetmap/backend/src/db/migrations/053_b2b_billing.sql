-- 053: Institution platform, Phase 9: metering, plans and billing (b2b_gateway).
-- See b2b_gateway/docs/adr/0010-metering-and-billing.md. Rollback: rollback/053_b2b_billing.rollback.sql
--
-- * b2b.plans: plan catalogue (registry, written by migrations / the operator CLI). Prices and
--   inclusions seeded below are PLACEHOLDERS for the commercial team to set; amounts in paise.
-- * b2b.org_plans: which plan an org is on per environment (sandbox is always free).
-- * b2b.usage_daily: the meter. One row per org, environment, IST day, meter and dimension
--   (e.g. api_calls / getNetWorth), incremented as usage happens.
-- * b2b.billing_profiles: the institution's invoicing details (legal name, GSTIN, state).
-- No payment provider is integrated.

CREATE TABLE IF NOT EXISTS b2b.plans (
  code                          TEXT PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_]{1,31}$'),
  name                          TEXT NOT NULL,
  description                   TEXT NOT NULL,
  monthly_fee_paise             BIGINT NOT NULL DEFAULT 0 CHECK (monthly_fee_paise >= 0),
  per_key_per_minute            INTEGER NOT NULL CHECK (per_key_per_minute > 0),
  per_org_per_minute            INTEGER NOT NULL CHECK (per_org_per_minute > 0),
  daily_quota                   INTEGER NOT NULL CHECK (daily_quota > 0),
  monthly_api_calls             BIGINT CHECK (monthly_api_calls > 0),          -- NULL = unlimited
  monthly_assessments           INTEGER CHECK (monthly_assessments >= 0),
  monthly_estate_reports        INTEGER CHECK (monthly_estate_reports >= 0),
  monthly_llm_tokens            BIGINT CHECK (monthly_llm_tokens >= 0),
  overage_rule                  TEXT NOT NULL CHECK (overage_rule IN ('hard_cap', 'bill')),
  overage_per_1000_calls_paise  BIGINT NOT NULL DEFAULT 0 CHECK (overage_per_1000_calls_paise >= 0),
  overage_per_assessment_paise  BIGINT NOT NULL DEFAULT 0 CHECK (overage_per_assessment_paise >= 0),
  overage_per_estate_report_paise BIGINT NOT NULL DEFAULT 0 CHECK (overage_per_estate_report_paise >= 0),
  overage_per_1000_tokens_paise BIGINT NOT NULL DEFAULT 0 CHECK (overage_per_1000_tokens_paise >= 0),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- PLACEHOLDER commercial terms: replace before any institution is billed
INSERT INTO b2b.plans (code, name, description, monthly_fee_paise, per_key_per_minute, per_org_per_minute, daily_quota,
  monthly_api_calls, monthly_assessments, monthly_estate_reports, monthly_llm_tokens, overage_rule,
  overage_per_1000_calls_paise, overage_per_assessment_paise, overage_per_estate_report_paise, overage_per_1000_tokens_paise) VALUES
  ('sandbox',    'Sandbox',    'Free, synthetic data only, hard limits',                    0,         60,  120,    2000,     NULL,    100,   50,   NULL,      'hard_cap', 0,     0,    0,     0),
  ('pilot',      'Pilot',      'Evaluation in production with hard limits (placeholder)',   0,        600, 1200,  100000,   50000,    500,  100,  500000,    'hard_cap', 0,     0,    0,     0),
  ('growth',     'Growth',     'Production with overage billing (placeholder prices)',      15000000, 1200, 2400, 500000,  1000000,  10000, 2000, 10000000,  'bill',     50000, 2500, 10000, 40),
  ('enterprise', 'Enterprise', 'Contracted terms; set per organisation with overrides',     0,        3000, 6000, 2000000,  NULL,    NULL,  NULL, NULL,      'bill',     0,     0,    0,     0)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS b2b.org_plans (
  org_id        UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment   b2b.environment NOT NULL,
  plan_code     TEXT NOT NULL REFERENCES b2b.plans(code),
  overrides     JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(overrides) = 'object'),
  started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by    TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, environment),
  CHECK (environment = 'production' OR plan_code = 'sandbox')
);

CREATE TABLE IF NOT EXISTS b2b.usage_daily (
  org_id        UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment   b2b.environment NOT NULL,
  day           DATE NOT NULL,
  meter         TEXT NOT NULL CHECK (meter IN ('api_calls', 'api_errors', 'assessments', 'estate_reports', 'llm_tokens', 'vendor_calls')),
  dimension     TEXT NOT NULL CHECK (char_length(dimension) BETWEEN 1 AND 120),
  quantity      BIGINT NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  amount_paise  BIGINT NOT NULL DEFAULT 0 CHECK (amount_paise >= 0),
  PRIMARY KEY (org_id, environment, day, meter, dimension)
);

CREATE TABLE IF NOT EXISTS b2b.billing_profiles (
  org_id        UUID PRIMARY KEY REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  legal_name    TEXT NOT NULL CHECK (char_length(legal_name) BETWEEN 2 AND 200),
  gstin         TEXT CHECK (gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  state_code    TEXT NOT NULL CHECK (state_code ~ '^[0-9]{2}$'),
  address       TEXT CHECK (char_length(address) <= 500),
  updated_by    TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (gstin IS NULL OR substr(gstin, 1, 2) = state_code)
);

-- Plans: registry, readable by every tenant, written by the owner (migrations, operator CLI)
ALTER TABLE b2b.plans ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS read_all ON b2b.plans;
CREATE POLICY read_all ON b2b.plans FOR SELECT USING (true);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['org_plans', 'usage_daily'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;
ALTER TABLE b2b.billing_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.billing_profiles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON b2b.billing_profiles;
CREATE POLICY tenant_isolation ON b2b.billing_profiles USING (org_id = b2b.current_org_id()) WITH CHECK (org_id = b2b.current_org_id());

GRANT SELECT ON b2b.plans, b2b.org_plans, b2b.billing_profiles TO b2b_app;
GRANT SELECT, INSERT, UPDATE ON b2b.usage_daily TO b2b_app;
