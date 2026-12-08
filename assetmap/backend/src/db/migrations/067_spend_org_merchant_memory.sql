-- 067: Bank Statement Analyzer, Phase 5: organisation-scoped merchant memory (spend service).
-- See b2b_gateway/docs/adr/0014-bank-statements.md (section 15).
-- Rollback: rollback/067_spend_org_merchant_memory_rollback.sql
--
-- A reviewer who reclassifies a statement row teaches the classifier ONE organisation's preference
-- for that merchant. This table is deliberately separate from merchant_category_map and
-- merchant_category_votes: the crowd promotion to the global map (classifier/merchantLearning.ts,
-- PROMOTION_THRESHOLD distinct users) reads only those two, so an organisation row can never be
-- promoted and is never read for another organisation or environment.
--
--   * keyed by the gateway's org id and environment plus merchant_key_hash: an HMAC-SHA256 of the
--     normalised merchant key (normaliseMerchant(narration).toUpperCase(), exactly the key the user
--     memory tier uses) under a key derived from ENCRYPTION_KEY, scoped by org and environment. The
--     merchant text is NOT stored, so the table cannot be read back into names.
--   * holds the category the reviewer chose, nothing else. No narration, amount or user id.
--   * no foreign key to the gateway's b2b.organizations (a service must not reference another
--     service's schema); the gateway deletes an organisation's rows through
--     POST /internal/spend/org-merchant-memory/delete (caller gateway only).

CREATE TABLE IF NOT EXISTS spend.org_merchant_memory (
  org_id             UUID        NOT NULL,
  environment        TEXT        NOT NULL CHECK (environment IN ('sandbox', 'production')),
  merchant_key_hash  TEXT        NOT NULL CHECK (merchant_key_hash ~ '^[0-9a-f]{64}$'),
  category           TEXT        NOT NULL CHECK (category ~ '^[A-Z][A-Z_]{1,39}$'),
  subcategory        TEXT        NOT NULL DEFAULT '' CHECK (char_length(subcategory) <= 100),
  category_group     TEXT        NOT NULL CHECK (category_group IN ('expense', 'revenue', 'transfer', 'ignore')),
  times_seen         INTEGER     NOT NULL DEFAULT 1 CHECK (times_seen >= 1),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, environment, merchant_key_hash)
);
