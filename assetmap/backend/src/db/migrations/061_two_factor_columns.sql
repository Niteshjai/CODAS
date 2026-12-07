-- 061: the two-factor columns a freshly built database never had.
--
-- schema.sql creates user_two_factor without enabled_at, setup_completed_at, last_used_at,
-- last_used_method and disabled_at, and 019_two_factor_auth.sql uses CREATE TABLE IF NOT EXISTS, so
-- its fuller definition is skipped. Databases that got the columns another way kept working; a
-- database built from schema.sql + migrations (CI, the first Google Cloud deploy) failed every 2FA
-- setup, use and disable with "column ... does not exist" (src/auth/twoFactorAuth.ts writes them).
-- Additive and idempotent: ADD COLUMN IF NOT EXISTS, same definitions as the databases that have them.
-- The public.user_two_factor compatibility view (056) keeps its frozen column list; only the
-- pre-056 revision reads it, and it is dropped by db:drop-compat-views.

ALTER TABLE identity.user_two_factor
  ADD COLUMN IF NOT EXISTS enabled_at         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS setup_completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_used_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_used_method   VARCHAR(50),
  ADD COLUMN IF NOT EXISTS disabled_at        TIMESTAMPTZ;
