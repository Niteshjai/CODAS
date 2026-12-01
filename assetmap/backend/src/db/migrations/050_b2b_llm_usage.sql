-- 050: Institution platform, Phase 6: LLM usage metering and the LLM vendors (b2b_gateway).
-- See b2b_gateway/docs/adr/0007-packs-and-ai.md. Rollback: rollback/050_b2b_llm_usage.rollback.sql
--
-- Every LLM call (and every time the gateway fell back to its deterministic text instead) is
-- recorded per organisation: feature, provider, model, prompt version, token counts, outcome and
-- latency. Never the prompt or the response: those are not stored anywhere.
--
-- Registers the LLM vendors in the vendor registry (migration 048): the real provider is refused in
-- sandbox, the mock is refused in production.

-- The registry is written only by migrations (the owner role); b2b_app can only read it (SELECT
-- grant). Forcing RLS on it, as 048 did, blocks the owner too when it is not a superuser (as on
-- managed Postgres), because only a read policy exists: make it a registry table like api_key_index.
ALTER TABLE b2b.vendors NO FORCE ROW LEVEL SECURITY;

INSERT INTO b2b.vendors (name, is_mock, description) VALUES
  ('anthropic', false, 'Anthropic Claude API (narratives for pack results; pseudonymised inputs only)'),
  ('mock_llm',  true,  'Deterministic stand-in for the LLM (no network calls)')
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS b2b.llm_usage (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  feature               TEXT NOT NULL CHECK (feature ~ '^[a-z][a-z_]{2,40}$'),
  resource_id           UUID,
  provider              TEXT NOT NULL,
  model                 TEXT,
  prompt_version        TEXT NOT NULL,
  input_tokens          INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens         INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  outcome               TEXT NOT NULL CHECK (outcome IN ('ok', 'disabled', 'fallback_error', 'fallback_timeout', 'fallback_circuit_open', 'fallback_rejected_output')),
  latency_ms            INTEGER,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_llm_usage_org ON b2b.llm_usage (org_id, environment, created_at DESC);

ALTER TABLE b2b.llm_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.llm_usage FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON b2b.llm_usage;
CREATE POLICY tenant_isolation ON b2b.llm_usage
  USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
  WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment());

GRANT SELECT, INSERT ON b2b.llm_usage TO b2b_app;
