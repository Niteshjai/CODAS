-- 054: Institution platform, Phase 10: admin console sign-in and white-label settings (b2b_gateway).
-- See b2b_gateway/docs/adr/0011-admin-console.md. Rollback: rollback/054_b2b_console.rollback.sql
--
-- * Credentials live on the membership (b2b.org_members), so they stay org-scoped like every other
--   b2b row: a password hash (scrypt), an authenticator (TOTP) secret encrypted with the field keys,
--   one-time recovery codes stored as keyed hashes, and a lockout counter.
-- * b2b.member_invites: single-use enrolment links (token stored hashed, 72 h). Accepting one sets
--   the member's password and authenticator; issuing one to an active member resets their sign-in.
-- * b2b.console_sessions: console sign-in sessions (token stored hashed; idle and absolute expiry
--   enforced by the gateway, absolute expiry also here).
-- * b2b.org_branding: logo (PNG/JPEG/WebP, max 200 KB, no SVG), primary colour, email sender name.
-- * Three SECURITY DEFINER resolvers, like b2b.resolve_api_key: the tenant role cannot search across
--   orgs, so sign-in, session and invite lookups go through these and then read under RLS. They read
--   trigger-maintained registry indexes (not forced), because a non-superuser owner sees nothing in
--   the forced tables themselves.

ALTER TABLE b2b.org_members
  ADD COLUMN IF NOT EXISTS password_hash        TEXT CHECK (password_hash IS NULL OR password_hash LIKE 'scrypt$%'),
  ADD COLUMN IF NOT EXISTS totp_secret_enc      TEXT,
  ADD COLUMN IF NOT EXISTS totp_last_step       BIGINT,
  ADD COLUMN IF NOT EXISTS recovery_code_hashes TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS failed_logins        INTEGER NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  ADD COLUMN IF NOT EXISTS locked_until         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS password_changed_at  TIMESTAMPTZ;

-- Both halves of the credential or neither
ALTER TABLE b2b.org_members DROP CONSTRAINT IF EXISTS org_members_credentials_paired;
ALTER TABLE b2b.org_members ADD CONSTRAINT org_members_credentials_paired
  CHECK ((password_hash IS NULL) = (totp_secret_enc IS NULL));
CREATE INDEX IF NOT EXISTS idx_org_members_email_hash ON b2b.org_members(email_hash);

CREATE TABLE IF NOT EXISTS b2b.member_invites (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  member_id          UUID NOT NULL REFERENCES b2b.org_members(id) ON DELETE CASCADE,
  token_hash         TEXT NOT NULL UNIQUE,
  pending_totp_enc   TEXT,
  created_by         UUID REFERENCES b2b.org_members(id) ON DELETE SET NULL,
  expires_at         TIMESTAMPTZ NOT NULL,
  accepted_at        TIMESTAMPTZ,
  revoked_at         TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_member_invites_member ON b2b.member_invites(org_id, member_id);
-- At most one usable invite per member
CREATE UNIQUE INDEX IF NOT EXISTS uq_member_invites_live ON b2b.member_invites(member_id)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS b2b.console_sessions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  member_id     UUID NOT NULL REFERENCES b2b.org_members(id) ON DELETE CASCADE,
  token_hash    TEXT NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at    TIMESTAMPTZ NOT NULL,
  step_up_at    TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  source_ip     TEXT CHECK (source_ip IS NULL OR char_length(source_ip) <= 64)
);
CREATE INDEX IF NOT EXISTS idx_console_sessions_member ON b2b.console_sessions(org_id, member_id);

CREATE TABLE IF NOT EXISTS b2b.org_branding (
  org_id             UUID PRIMARY KEY REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  primary_color      TEXT CHECK (primary_color IS NULL OR primary_color ~ '^#[0-9a-f]{6}$'),
  email_sender_name  TEXT CHECK (email_sender_name IS NULL OR char_length(email_sender_name) BETWEEN 2 AND 50),
  logo               BYTEA CHECK (logo IS NULL OR octet_length(logo) <= 204800),
  logo_content_type  TEXT CHECK (logo_content_type IS NULL OR logo_content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  logo_sha256        TEXT,
  updated_by         UUID REFERENCES b2b.org_members(id) ON DELETE SET NULL,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((logo IS NULL) = (logo_content_type IS NULL))
);

-- ── Lookup indexes (registry tables: RLS enabled, NOT forced, like b2b.api_key_index)
-- The resolvers run as the table owner, and a forced-RLS table shows its owner nothing unless
-- app.org_id is set (only a superuser owner would see rows). So each resolver reads a narrow index
-- holding hash -> (org, row id), maintained by triggers; the gateway then loads and re-checks the
-- row itself under that org's RLS context. b2b_app has no rights on these tables.
CREATE TABLE IF NOT EXISTS b2b.console_login_index (
  member_id   UUID PRIMARY KEY REFERENCES b2b.org_members(id) ON DELETE CASCADE,
  org_id      UUID NOT NULL,
  email_hash  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_console_login_index_email ON b2b.console_login_index(email_hash);

CREATE TABLE IF NOT EXISTS b2b.console_session_index (
  token_hash  TEXT PRIMARY KEY,
  session_id  UUID NOT NULL UNIQUE REFERENCES b2b.console_sessions(id) ON DELETE CASCADE,
  org_id      UUID NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS b2b.member_invite_index (
  token_hash  TEXT PRIMARY KEY,
  invite_id   UUID NOT NULL UNIQUE REFERENCES b2b.member_invites(id) ON DELETE CASCADE,
  org_id      UUID NOT NULL
);

-- Members who can sign in (active, with credentials) are listed; anyone else is removed
CREATE OR REPLACE FUNCTION b2b.index_console_login() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = b2b, pg_temp AS $$
BEGIN
  DELETE FROM b2b.console_login_index WHERE member_id = NEW.id;
  IF NEW.status = 'active' AND NEW.password_hash IS NOT NULL THEN
    INSERT INTO b2b.console_login_index (member_id, org_id, email_hash, created_at)
    VALUES (NEW.id, NEW.org_id, NEW.email_hash, NEW.created_at);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS org_members_console_login_index ON b2b.org_members;
CREATE TRIGGER org_members_console_login_index AFTER INSERT OR UPDATE OF email_hash, status, password_hash ON b2b.org_members
  FOR EACH ROW EXECUTE FUNCTION b2b.index_console_login();

-- Sessions are indexed when created and dropped from the index when revoked
CREATE OR REPLACE FUNCTION b2b.index_console_session() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = b2b, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO b2b.console_session_index (token_hash, session_id, org_id, expires_at)
    VALUES (NEW.token_hash, NEW.id, NEW.org_id, NEW.expires_at);
  ELSIF NEW.revoked_at IS NOT NULL THEN
    DELETE FROM b2b.console_session_index WHERE session_id = NEW.id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS console_sessions_index ON b2b.console_sessions;
CREATE TRIGGER console_sessions_index AFTER INSERT OR UPDATE OF revoked_at ON b2b.console_sessions
  FOR EACH ROW EXECUTE FUNCTION b2b.index_console_session();

CREATE OR REPLACE FUNCTION b2b.index_member_invite() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = b2b, pg_temp AS $$
BEGIN
  INSERT INTO b2b.member_invite_index (token_hash, invite_id, org_id) VALUES (NEW.token_hash, NEW.id, NEW.org_id);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS member_invites_index ON b2b.member_invites;
CREATE TRIGGER member_invites_index AFTER INSERT ON b2b.member_invites
  FOR EACH ROW EXECUTE FUNCTION b2b.index_member_invite();

REVOKE ALL ON FUNCTION b2b.index_console_login() FROM PUBLIC;
REVOKE ALL ON FUNCTION b2b.index_console_session() FROM PUBLIC;
REVOKE ALL ON FUNCTION b2b.index_member_invite() FROM PUBLIC;

-- Token and email hashes never change once written
CREATE OR REPLACE FUNCTION b2b.console_token_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.token_hash IS DISTINCT FROM OLD.token_hash OR NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'console token identity cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS console_sessions_identity ON b2b.console_sessions;
CREATE TRIGGER console_sessions_identity BEFORE UPDATE ON b2b.console_sessions
  FOR EACH ROW EXECUTE FUNCTION b2b.console_token_immutable();
DROP TRIGGER IF EXISTS member_invites_identity ON b2b.member_invites;
CREATE TRIGGER member_invites_identity BEFORE UPDATE ON b2b.member_invites
  FOR EACH ROW EXECUTE FUNCTION b2b.console_token_immutable();

-- ── Resolvers (the only cross-org lookups the tenant role can make)
CREATE OR REPLACE FUNCTION b2b.console_login_candidates(p_email_hash text)
RETURNS TABLE (org_id uuid, member_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = b2b, pg_temp AS $$
  SELECT l.org_id, l.member_id FROM b2b.console_login_index l
   WHERE l.email_hash = p_email_hash ORDER BY l.created_at LIMIT 10
$$;

CREATE OR REPLACE FUNCTION b2b.resolve_console_session(p_token_hash text)
RETURNS TABLE (org_id uuid, session_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = b2b, pg_temp AS $$
  SELECT s.org_id, s.session_id FROM b2b.console_session_index s
   WHERE s.token_hash = p_token_hash AND s.expires_at > NOW()
$$;

CREATE OR REPLACE FUNCTION b2b.resolve_member_invite(p_token_hash text)
RETURNS TABLE (org_id uuid, invite_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = b2b, pg_temp AS $$
  SELECT i.org_id, i.invite_id FROM b2b.member_invite_index i WHERE i.token_hash = p_token_hash
$$;

REVOKE ALL ON FUNCTION b2b.console_login_candidates(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION b2b.resolve_console_session(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION b2b.resolve_member_invite(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION b2b.console_login_candidates(text) TO b2b_app;
GRANT EXECUTE ON FUNCTION b2b.resolve_console_session(text) TO b2b_app;
GRANT EXECUTE ON FUNCTION b2b.resolve_member_invite(text) TO b2b_app;

-- ── Row-level security: org-level tables, fail-closed
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['member_invites', 'console_sessions', 'org_branding'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id()) WITH CHECK (org_id = b2b.current_org_id())$p$, t);
  END LOOP;
  -- Lookup indexes: enabled with a policy, deliberately not forced (registry tables)
  FOREACH t IN ARRAY ARRAY['console_login_index', 'console_session_index', 'member_invite_index'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I USING (org_id = b2b.current_org_id())$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON b2b.member_invites, b2b.console_sessions, b2b.org_branding TO b2b_app;
