-- 069: launch waitlist. People who press "Sign in" / "Get started" on the public site before launch
-- leave an email address or an Indian mobile number so we can tell them when the service opens.
-- Rollback: rollback/069_commerce_waitlist_rollback.sql
--
-- commerce.waitlist_signups (commerce service):
--   * contact_enc: the normalised address (lower-case email, or +91XXXXXXXXXX), encrypted with the
--     shared ENCRYPTION_KEY like every other PII column;
--   * contact_hash: salted hash (hashEmail / hashMobile), unique, so a repeat signup is a no-op;
--   * not tied to a user account (the visitor has none), so there is no user_id and no eraser:
--     removal requests go to support and are deleted by contact_hash.

CREATE TABLE IF NOT EXISTS commerce.waitlist_signups (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_type  TEXT        NOT NULL CHECK (contact_type IN ('email', 'phone')),
  contact_hash  TEXT        NOT NULL UNIQUE,
  contact_enc   TEXT        NOT NULL,
  source        TEXT        NOT NULL DEFAULT 'site' CHECK (source IN ('site', 'sign-in', 'get-started')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_commerce') THEN
    GRANT USAGE ON SCHEMA commerce TO svc_commerce;
    GRANT ALL ON commerce.waitlist_signups TO svc_commerce;
  END IF;
END $$;
