-- 042: Institution platform, Phase 1: immutable, hash-chained audit log (b2b_gateway).
-- Rollback: rollback/042_b2b_audit_log.rollback.sql (exports the log before dropping it).
--
-- One chain per organisation. Each event stores the previous event's hash and its own:
--     hash = sha256(prev_hash || "\n" || canonical_json(event))
-- computed by the gateway (src/audit/auditLog.ts), which also verifies chains. Editing, deleting
-- or reordering any event breaks every later hash. Rows cannot be updated, deleted or truncated
-- (trigger), and b2b_app has INSERT and SELECT only.
--
-- No foreign key to organizations: the audit trail must outlive any change to the org rows.
-- Events never contain customer identifiers (enforced by the gateway's PII guard).

CREATE TABLE IF NOT EXISTS b2b.audit_chain_heads (
  org_id     UUID PRIMARY KEY,
  last_seq   BIGINT NOT NULL DEFAULT 0,
  last_hash  TEXT   NOT NULL DEFAULT repeat('0', 64),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS b2b.audit_events (
  org_id         UUID NOT NULL,
  seq            BIGINT NOT NULL CHECK (seq > 0),
  environment    b2b.environment,            -- NULL for org-level events (e.g. org.created)
  occurred_at    TIMESTAMPTZ NOT NULL,
  actor_type     TEXT NOT NULL CHECK (actor_type IN ('member', 'api_key', 'system', 'platform_operator')),
  actor_id       TEXT CHECK (actor_id IS NULL OR char_length(actor_id) <= 128),
  action         TEXT NOT NULL CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$' AND char_length(action) <= 64),
  resource_type  TEXT CHECK (resource_type IS NULL OR char_length(resource_type) <= 64),
  resource_id    TEXT CHECK (resource_id IS NULL OR char_length(resource_id) <= 128),
  consent_id     UUID,
  api_key_id     UUID,
  request_id     TEXT CHECK (request_id IS NULL OR char_length(request_id) <= 64),
  source_ip      TEXT CHECK (source_ip IS NULL OR char_length(source_ip) <= 45),
  metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
  prev_hash      TEXT NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash           TEXT NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (org_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_audit_events_org_time ON b2b.audit_events (org_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_consent ON b2b.audit_events (org_id, consent_id) WHERE consent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_events_key ON b2b.audit_events (org_id, api_key_id) WHERE api_key_id IS NOT NULL;

CREATE OR REPLACE FUNCTION b2b.audit_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'b2b.audit_events is append-only (% blocked)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
DROP TRIGGER IF EXISTS audit_events_no_update ON b2b.audit_events;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE OR DELETE ON b2b.audit_events
  FOR EACH ROW EXECUTE FUNCTION b2b.audit_events_immutable();
DROP TRIGGER IF EXISTS audit_events_no_truncate ON b2b.audit_events;
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON b2b.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION b2b.audit_events_immutable();

ALTER TABLE b2b.audit_events      ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.audit_events      FORCE  ROW LEVEL SECURITY;
-- Registry table: enabled, not forced, so platform health checks can list every org's chain
ALTER TABLE b2b.audit_chain_heads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON b2b.audit_events;
CREATE POLICY tenant_isolation ON b2b.audit_events
  USING (org_id = b2b.current_org_id()) WITH CHECK (org_id = b2b.current_org_id());
DROP POLICY IF EXISTS tenant_isolation ON b2b.audit_chain_heads;
CREATE POLICY tenant_isolation ON b2b.audit_chain_heads
  USING (org_id = b2b.current_org_id()) WITH CHECK (org_id = b2b.current_org_id());

GRANT SELECT, INSERT         ON b2b.audit_events      TO b2b_app;
GRANT SELECT, INSERT, UPDATE ON b2b.audit_chain_heads TO b2b_app;
