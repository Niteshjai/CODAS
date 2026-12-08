-- 063: Institution platform: Bank Statement Analyzer, Phase 2 (classification and cash-flow analysis) (b2b_gateway).
-- See b2b_gateway/docs/adr/0014-bank-statements.md (sections 11 and 12) and 0007 (the AI exception).
-- Rollback: rollback/063_b2b_statement_analysis_rollback.sql
--
-- After a statement parses cleanly the gateway classifies its rows (through the backend's classifier),
-- computes an analysis and stores both:
--   * statement_transactions gets the classification, statement flags and a keyed counterparty hash.
--     The merchant (it can be a person's name) is stored only field-encrypted (merchant_enc, registered
--     in src/crypto/encryptedColumns.ts). No narration is added anywhere.
--   * statement_analyses holds one analysis per statement: result_enc is the gzip-compressed JSON, field
--     encrypted (per-transaction ids, amounts, categories: no narration, name or number); completeness is
--     counts and shares only. It is deleted with the statement (ON DELETE CASCADE) by every deletion
--     path: retention, consent end, customer erasure.
--   * statement_settings gets the two organisation settings the analysis reads.
-- All new columns are nullable or defaulted, so rows written by 062 stay valid (their classification
-- stays NULL until a statement is analysed).

-- ---- settings ---------------------------------------------------------------------------------
ALTER TABLE b2b.statement_settings
  ADD COLUMN IF NOT EXISTS low_balance_threshold_paise BIGINT CHECK (low_balance_threshold_paise > 0),          -- NULL = methodology default (Rs 5,000)
  ADD COLUMN IF NOT EXISTS count_possible_own_transfers_as_income BOOLEAN NOT NULL DEFAULT FALSE;

-- ---- classification columns -------------------------------------------------------------------
ALTER TABLE b2b.statement_transactions
  ADD COLUMN IF NOT EXISTS category          TEXT CHECK (category ~ '^[A-Z][A-Z_]{1,39}$'),
  ADD COLUMN IF NOT EXISTS subcategory       TEXT CHECK (char_length(subcategory) <= 60),
  ADD COLUMN IF NOT EXISTS category_group    TEXT CHECK (category_group IN ('expense', 'revenue', 'transfer', 'ignore')),
  ADD COLUMN IF NOT EXISTS confidence        SMALLINT CHECK (confidence BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS classified_by     TEXT CHECK (classified_by IN ('rules', 'global_map', 'ai', 'fallback')),   -- 'ai': labelled by the AI tier
  ADD COLUMN IF NOT EXISTS needs_review      BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS flags             TEXT[] NOT NULL DEFAULT '{}',                                              -- statement rules: cheque, bounce, charge, cash, ... (codes)
  ADD COLUMN IF NOT EXISTS counterparty_hash TEXT CHECK (counterparty_hash ~ '^[0-9a-f]{64}$'),                        -- keyed hash of a digit-free counterparty token
  ADD COLUMN IF NOT EXISTS merchant_enc      TEXT;                                                                      -- field-encrypted

-- ---- the analysis -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS b2b.statement_analyses (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  statement_id          UUID NOT NULL,
  methodology_id        TEXT NOT NULL CHECK (methodology_id ~ '^[a-z][a-z0-9-]{2,39}$'),
  methodology_version   TEXT NOT NULL CHECK (methodology_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  status                TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'failed')),
  result_enc            TEXT NOT NULL,                                                                                 -- field-encrypted (encryptedColumns.ts)
  completeness          JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(completeness) = 'object'),             -- counts and shares only
  ai_used               BOOLEAN NOT NULL DEFAULT FALSE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, environment, id),
  UNIQUE (org_id, environment, statement_id),
  FOREIGN KEY (org_id, environment, statement_id) REFERENCES b2b.statements (org_id, environment, id) ON DELETE CASCADE
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['statement_analyses'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, DELETE ON b2b.statement_analyses TO b2b_app;
GRANT UPDATE (category, subcategory, category_group, confidence, classified_by, needs_review, flags, counterparty_hash, merchant_enc)
  ON b2b.statement_transactions TO b2b_app;

-- ---- widen the vocabularies -------------------------------------------------------------------
ALTER TABLE b2b.statements DROP CONSTRAINT IF EXISTS statements_status_check;
ALTER TABLE b2b.statements ADD CONSTRAINT statements_status_check CHECK (
  status IN ('received', 'processing', 'parsed', 'analysing', 'analysed', 'needs_manual_review', 'failed'));

ALTER TABLE b2b.job_queue DROP CONSTRAINT IF EXISTS job_queue_kind_check;
ALTER TABLE b2b.job_queue ADD CONSTRAINT job_queue_kind_check CHECK (kind IN ('assessment', 'estate_report', 'webhook_delivery', 'statement_process', 'statement_analyse'));
