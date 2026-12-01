-- 041: Institution platform, Phase 1: multi-tenant organisation layer (b2b_gateway).
-- See b2b_gateway/docs/adr/0001 and 0002. Rollback: rollback/041_b2b_tenancy.rollback.sql
--
-- Everything lives in its own schema, `b2b`, separate from the consumer tables in `public`.
-- Tenant isolation is enforced by Postgres row-level security for the b2b_app role the gateway
-- connects as. The tenant is chosen per transaction with:
--     SELECT set_config('app.org_id', '<uuid>', true), set_config('app.environment', 'sandbox', true);
-- With no tenant set, every policy matches nothing (fail closed).
--
-- Table conventions (enforced by the gateway's rls_coverage health check):
--   * tenant data tables carry org_id AND environment, and their policy checks both;
--   * org-level configuration tables (organizations, org_members, org_environments) carry org_id;
--   * org_roles is a global, read-only reference table.
--   * every b2b table has RLS ENABLED. Every table is also FORCED (RLS applies even to the table
--     owner) except the org registry (organizations, org_environments, audit_chain_heads), which
--     AssetMap platform operations must be able to list as the owner role. b2b_app never owns a
--     table, so it is confined by RLS on all of them regardless.

CREATE SCHEMA IF NOT EXISTS b2b;

-- The gateway's runtime role. Created here without LOGIN so grants can be made in any
-- environment; b2b_gateway/db/roles/001_create_b2b_app_role.sql enables LOGIN and sets the
-- password from the secrets manager.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'b2b_app') THEN
    CREATE ROLE b2b_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;

GRANT USAGE ON SCHEMA b2b TO b2b_app;

DO $$ BEGIN
  CREATE TYPE b2b.org_status AS ENUM ('pending_review', 'active', 'suspended');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE b2b.environment AS ENUM ('sandbox', 'production');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE b2b.org_role AS ENUM ('owner', 'admin', 'developer', 'analyst', 'auditor');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── Tenant context (read by every policy). NULL when unset or malformed: fail closed.
CREATE OR REPLACE FUNCTION b2b.current_org_id() RETURNS uuid
LANGUAGE plpgsql STABLE AS $$
DECLARE v text := current_setting('app.org_id', true);
BEGIN
  IF v IS NULL OR v = '' THEN RETURN NULL; END IF;
  RETURN v::uuid;
EXCEPTION WHEN invalid_text_representation THEN RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION b2b.current_environment() RETURNS b2b.environment
LANGUAGE plpgsql STABLE AS $$
DECLARE v text := current_setting('app.environment', true);
BEGIN
  IF v IS NULL OR v = '' THEN RETURN NULL; END IF;
  RETURN v::b2b.environment;
EXCEPTION WHEN invalid_text_representation THEN RETURN NULL;
END $$;

GRANT EXECUTE ON FUNCTION b2b.current_org_id(), b2b.current_environment() TO b2b_app;

CREATE OR REPLACE FUNCTION b2b.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := NOW(); RETURN NEW; END $$;

-- ── Organisations (the institution, i.e. the data fiduciary)
CREATE TABLE IF NOT EXISTS b2b.organizations (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name         TEXT NOT NULL CHECK (char_length(legal_name) BETWEEN 2 AND 200),
  display_name       TEXT CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 2 AND 100),
  org_type           TEXT NOT NULL CHECK (org_type IN (
                       'nbfc', 'small_finance_bank', 'bank', 'wealth_advisory',
                       'law_firm', 'estate_planner', 'insurer', 'other')),
  status             b2b.org_status NOT NULL DEFAULT 'pending_review',
  status_reason      TEXT CHECK (status_reason IS NULL OR char_length(status_reason) <= 500),
  status_changed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status_changed_by  TEXT,
  -- All production data and processing stay in India (data residency); see SECURITY.md
  data_region        TEXT NOT NULL DEFAULT 'india' CHECK (data_region = 'india'),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS organizations_touch ON b2b.organizations;
CREATE TRIGGER organizations_touch BEFORE UPDATE ON b2b.organizations
  FOR EACH ROW EXECUTE FUNCTION b2b.touch_updated_at();

-- ── Environments per org: sandbox (synthetic data only) and production
CREATE TABLE IF NOT EXISTS b2b.org_environments (
  org_id       UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment  b2b.environment NOT NULL,
  is_enabled   BOOLEAN NOT NULL DEFAULT false,
  enabled_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, environment)
);

-- Every new organisation gets both environments: sandbox usable at once (synthetic data only),
-- production disabled until AssetMap approves the organisation. The gateway never inserts these
-- rows itself, so it cannot create an enabled production environment.
-- SECURITY DEFINER: runs as the migration owner, so b2b_app needs no INSERT right on
-- org_environments at all. It only ever inserts rows for the org that was just created.
CREATE OR REPLACE FUNCTION b2b.create_org_environments() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = b2b, pg_temp AS $$
BEGIN
  INSERT INTO b2b.org_environments (org_id, environment, is_enabled, enabled_at)
  VALUES (NEW.id, 'sandbox', true, NOW()), (NEW.id, 'production', false, NULL)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS organizations_environments ON b2b.organizations;
CREATE TRIGGER organizations_environments AFTER INSERT ON b2b.organizations
  FOR EACH ROW EXECUTE FUNCTION b2b.create_org_environments();

-- ── Roles (global reference data)
CREATE TABLE IF NOT EXISTS b2b.org_roles (
  role         b2b.org_role PRIMARY KEY,
  description  TEXT NOT NULL,
  permissions  TEXT[] NOT NULL,
  is_read_only BOOLEAN NOT NULL DEFAULT false
);
INSERT INTO b2b.org_roles (role, description, permissions, is_read_only) VALUES
  ('owner',     'Full control, including closing the organisation and managing owners',
                ARRAY['org:manage','members:manage','keys:manage','webhooks:manage','consents:manage','customers:read','assessments:manage','billing:read','audit:read'], false),
  ('admin',     'Manage members, keys, webhooks and data',
                ARRAY['members:manage','keys:manage','webhooks:manage','consents:manage','customers:read','assessments:manage','billing:read','audit:read'], false),
  ('developer', 'Manage API keys and webhooks; read integration data',
                ARRAY['keys:manage','webhooks:manage','customers:read','assessments:read'], false),
  ('analyst',   'Read customers, consents and assessment results',
                ARRAY['customers:read','consents:read','assessments:read'], true),
  ('auditor',   'Read-only access to the audit log, consents and usage',
                ARRAY['audit:read','consents:read','billing:read'], true)
ON CONFLICT (role) DO UPDATE
  SET description = EXCLUDED.description, permissions = EXCLUDED.permissions, is_read_only = EXCLUDED.is_read_only;

-- ── Members (institution staff). Email is personal data: stored encrypted (key-ID'd), looked up
-- by a keyed hash. Authentication (password, TOTP) arrives with the admin console phase.
CREATE TABLE IF NOT EXISTS b2b.org_members (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  email_hash     TEXT NOT NULL,
  email_enc      TEXT NOT NULL,
  role           b2b.org_role NOT NULL,
  status         TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'disabled')),
  invited_by     UUID REFERENCES b2b.org_members(id) ON DELETE SET NULL,
  last_login_at  TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, email_hash)
);
CREATE INDEX IF NOT EXISTS idx_org_members_org ON b2b.org_members(org_id);
DROP TRIGGER IF EXISTS org_members_touch ON b2b.org_members;
CREATE TRIGGER org_members_touch BEFORE UPDATE ON b2b.org_members
  FOR EACH ROW EXECUTE FUNCTION b2b.touch_updated_at();

-- An organisation always keeps at least one active owner
CREATE OR REPLACE FUNCTION b2b.keep_an_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid := COALESCE(OLD.org_id, NEW.org_id);
BEGIN
  IF (TG_OP = 'DELETE' OR NEW.role <> 'owner' OR NEW.status <> 'active')
     AND OLD.role = 'owner' AND OLD.status = 'active'
     AND EXISTS (SELECT 1 FROM b2b.organizations WHERE id = target)   -- not during org deletion
     AND NOT EXISTS (SELECT 1 FROM b2b.org_members
                      WHERE org_id = target AND id <> OLD.id AND role = 'owner' AND status = 'active') THEN
    RAISE EXCEPTION 'An organisation must keep at least one active owner' USING ERRCODE = 'check_violation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS org_members_keep_owner ON b2b.org_members;
CREATE TRIGGER org_members_keep_owner BEFORE UPDATE OR DELETE ON b2b.org_members
  FOR EACH ROW EXECUTE FUNCTION b2b.keep_an_owner();

-- ── Row-level security
-- Registry tables: enabled, not forced (platform operations list them as the owner role)
ALTER TABLE b2b.organizations    ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.org_environments ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.org_members      ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.org_members      FORCE  ROW LEVEL SECURITY;
ALTER TABLE b2b.org_roles        ENABLE ROW LEVEL SECURITY;
ALTER TABLE b2b.org_roles        FORCE  ROW LEVEL SECURITY;

-- An org sees and changes only itself. Creating an org works by setting app.org_id to the new
-- id first, so even sign-up runs under RLS. Status changes are platform operations: b2b_app has
-- no UPDATE right on status columns (see grants).
DROP POLICY IF EXISTS tenant_isolation ON b2b.organizations;
CREATE POLICY tenant_isolation ON b2b.organizations
  USING (id = b2b.current_org_id()) WITH CHECK (id = b2b.current_org_id());

DROP POLICY IF EXISTS tenant_isolation ON b2b.org_environments;
CREATE POLICY tenant_isolation ON b2b.org_environments
  USING (org_id = b2b.current_org_id()) WITH CHECK (org_id = b2b.current_org_id());

DROP POLICY IF EXISTS tenant_isolation ON b2b.org_members;
CREATE POLICY tenant_isolation ON b2b.org_members
  USING (org_id = b2b.current_org_id()) WITH CHECK (org_id = b2b.current_org_id());

DROP POLICY IF EXISTS read_all ON b2b.org_roles;
CREATE POLICY read_all ON b2b.org_roles FOR SELECT USING (true);

-- ── Least-privilege grants for the gateway
-- Column-level: the gateway can create an org (always pending_review) and rename it, but status,
-- region and production enablement are platform operations run outside the gateway's role.
GRANT SELECT                                         ON b2b.organizations TO b2b_app;
GRANT INSERT (id, legal_name, display_name, org_type) ON b2b.organizations TO b2b_app;
GRANT UPDATE (legal_name, display_name)              ON b2b.organizations TO b2b_app;
GRANT SELECT                                         ON b2b.org_environments TO b2b_app;
REVOKE ALL ON FUNCTION b2b.create_org_environments() FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE          ON b2b.org_members TO b2b_app;
GRANT SELECT                                  ON b2b.org_roles TO b2b_app;
