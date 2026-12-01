-- 043: Institution platform, Phase 2: API keys and rate-limit policies (b2b_gateway).
-- See b2b_gateway/docs/adr/0003. Rollback: rollback/043_b2b_api_keys.rollback.sql
--
-- Key format: am_live_<publicId>_<secret> (production) / am_test_<publicId>_<secret> (sandbox).
-- Only a keyed HMAC of the full key is stored; the key itself is shown once at creation.
--
-- Resolving a key happens before the tenant is known, so it cannot read api_keys (forced RLS).
-- b2b.api_key_index maps public_id -> (org, environment, key) and is readable only through
-- b2b.resolve_api_key(public_id): one exact lookup, no listing. The full key row is then read
-- under the resolved tenant's row-level security.

CREATE TABLE IF NOT EXISTS b2b.api_keys (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment        b2b.environment NOT NULL,
  name               TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  public_id          TEXT NOT NULL UNIQUE CHECK (public_id ~ '^[A-Za-z0-9]{12}$'),
  key_hash           TEXT NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  scopes             TEXT[] NOT NULL CHECK (
                       cardinality(scopes) > 0 AND
                       scopes <@ ARRAY['assets:read','cashflow:read','score:read','estate:read','consent:write','webhooks:manage']::text[]),
  ip_allowlist       TEXT[] NOT NULL DEFAULT '{}',      -- CIDRs, validated by the gateway
  signing_required   BOOLEAN NOT NULL DEFAULT false,
  signing_secret_enc TEXT,                                -- field-encrypted, bound to the key id
  expires_at         TIMESTAMPTZ NOT NULL,
  revoked_at         TIMESTAMPTZ,
  revoked_reason     TEXT CHECK (revoked_reason IS NULL OR char_length(revoked_reason) <= 200),
  rotated_from_id    UUID REFERENCES b2b.api_keys(id) ON DELETE SET NULL,
  created_by         TEXT CHECK (created_by IS NULL OR char_length(created_by) <= 128),
  last_used_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (NOT signing_required OR signing_secret_enc IS NOT NULL),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS idx_api_keys_org_env ON b2b.api_keys (org_id, environment, created_at DESC);

-- Lookup index (registry: RLS enabled, not forced, so the owner-run resolver can read it)
CREATE TABLE IF NOT EXISTS b2b.api_key_index (
  public_id    TEXT PRIMARY KEY,
  key_id       UUID NOT NULL UNIQUE REFERENCES b2b.api_keys(id) ON DELETE CASCADE,
  org_id       UUID NOT NULL,
  environment  b2b.environment NOT NULL
);

CREATE OR REPLACE FUNCTION b2b.index_api_key() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = b2b, pg_temp AS $$
BEGIN
  INSERT INTO b2b.api_key_index (public_id, key_id, org_id, environment)
  VALUES (NEW.public_id, NEW.id, NEW.org_id, NEW.environment);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION b2b.index_api_key() FROM PUBLIC;
DROP TRIGGER IF EXISTS api_keys_index ON b2b.api_keys;
CREATE TRIGGER api_keys_index AFTER INSERT ON b2b.api_keys
  FOR EACH ROW EXECUTE FUNCTION b2b.index_api_key();

-- The identity columns of a key never change after creation
CREATE OR REPLACE FUNCTION b2b.api_keys_immutable_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.environment IS DISTINCT FROM OLD.environment
     OR NEW.public_id IS DISTINCT FROM OLD.public_id OR NEW.key_hash IS DISTINCT FROM OLD.key_hash THEN
    RAISE EXCEPTION 'API key identity cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS api_keys_identity ON b2b.api_keys;
CREATE TRIGGER api_keys_identity BEFORE UPDATE ON b2b.api_keys
  FOR EACH ROW EXECUTE FUNCTION b2b.api_keys_immutable_identity();

CREATE OR REPLACE FUNCTION b2b.resolve_api_key(p_public_id text)
RETURNS TABLE (org_id uuid, environment b2b.environment, key_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = b2b, pg_temp AS $$
  SELECT i.org_id, i.environment, i.key_id FROM b2b.api_key_index i WHERE i.public_id = p_public_id
$$;
REVOKE ALL ON FUNCTION b2b.resolve_api_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION b2b.resolve_api_key(text) TO b2b_app;

-- Per org and environment rate-limit overrides (platform-managed; defaults live in the gateway)
CREATE TABLE IF NOT EXISTS b2b.rate_limit_policies (
  org_id              UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment         b2b.environment NOT NULL,
  per_key_per_minute  INTEGER CHECK (per_key_per_minute IS NULL OR per_key_per_minute BETWEEN 1 AND 100000),
  per_org_per_minute  INTEGER CHECK (per_org_per_minute IS NULL OR per_org_per_minute BETWEEN 1 AND 1000000),
  daily_quota         INTEGER CHECK (daily_quota IS NULL OR daily_quota BETWEEN 1 AND 100000000),
  updated_by          TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, environment)
);

ALTER TABLE b2b.api_keys            ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.api_keys            FORCE  ROW LEVEL SECURITY;
ALTER TABLE b2b.api_key_index       ENABLE ROW LEVEL SECURITY;   -- registry: not forced
ALTER TABLE b2b.rate_limit_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.rate_limit_policies FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON b2b.api_keys;
CREATE POLICY tenant_isolation ON b2b.api_keys
  USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
  WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment());
DROP POLICY IF EXISTS tenant_isolation ON b2b.api_key_index;
CREATE POLICY tenant_isolation ON b2b.api_key_index
  USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment());
DROP POLICY IF EXISTS tenant_isolation ON b2b.rate_limit_policies;
CREATE POLICY tenant_isolation ON b2b.rate_limit_policies
  USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
  WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment());

-- b2b_app: create keys, read them, and change only lifecycle columns. No DELETE (keys stay for
-- the audit trail). No access to the lookup index except through resolve_api_key().
GRANT SELECT, INSERT ON b2b.api_keys TO b2b_app;
GRANT UPDATE (name, expires_at, revoked_at, revoked_reason, last_used_at) ON b2b.api_keys TO b2b_app;
GRANT SELECT ON b2b.rate_limit_policies TO b2b_app;
