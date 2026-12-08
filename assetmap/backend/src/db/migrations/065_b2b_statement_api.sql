-- 065: Institution platform: Bank Statement Analyzer, Phase 4 (report and API) (b2b_gateway).
-- See b2b_gateway/docs/adr/0014-bank-statements.md (section 14) and b2b_gateway/docs/statement-report.md.
-- Rollback: rollback/065_b2b_statement_api_rollback.sql
--
--   * statement_sets and statement_set_members: a customer's statements analysed together (POST
--     /v1/customers/{id}/statement-sets). result_enc holds the combined analysis, the dedupe statistics
--     and the aggregated integrity summaries, gzip-compressed then field-encrypted (registered in
--     src/crypto/encryptedColumns.ts). The clear columns carry counts, the overall integrity level and
--     the status only. A set holds no narration, name or account number. A set is deleted with ANY of
--     its member statements (retention, consent end, customer erasure: deleteStatements removes the sets
--     first; the member foreign key to statements is NO ACTION, so a statement can never be deleted
--     while a set still references it) and statement_deletions.sets_deleted records the count.
--   * statements.application_date: the date the customer applied, optional at upload. When present it
--     is the reference of the cash-surge and future-date integrity signals instead of the upload time.
--   * the job kind, the two webhook events and the three meters Phase 4 adds, and the plan inclusions
--     for them (PLACEHOLDER commercial values, like 053).
-- RISK SIGNALS FOR HUMAN REVIEW: no column holds a decision.

-- ---- application date -------------------------------------------------------------------------
ALTER TABLE b2b.statements ADD COLUMN IF NOT EXISTS application_date DATE;

-- ---- statement sets ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS b2b.statement_sets (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                  UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment             b2b.environment NOT NULL,
  customer_id             UUID NOT NULL,
  consent_id              UUID NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  member_count            INTEGER NOT NULL CHECK (member_count BETWEEN 2 AND 12),
  methodology_id          TEXT CHECK (methodology_id ~ '^[a-z][a-z0-9-]{2,39}$'),
  methodology_version     TEXT CHECK (methodology_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  duplicates_removed      INTEGER CHECK (duplicates_removed >= 0),
  own_transfer_pairs      INTEGER CHECK (own_transfer_pairs >= 0),
  overall_integrity_level TEXT CHECK (overall_integrity_level IN ('clear', 'review_suggested', 'review_strongly_suggested', 'not_computed')),
  failure_code            TEXT CHECK (failure_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  result_enc              TEXT,                                                                       -- field-encrypted (encryptedColumns.ts)
  api_key_id              UUID,
  request_id              TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at            TIMESTAMPTZ,
  UNIQUE (org_id, environment, id),
  CHECK (status <> 'completed' OR result_enc IS NOT NULL),
  FOREIGN KEY (org_id, environment, customer_id) REFERENCES b2b.end_customers (org_id, environment, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, environment, consent_id) REFERENCES b2b.consent_records (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_statement_sets_customer ON b2b.statement_sets (org_id, environment, customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS b2b.statement_set_members (
  org_id                  UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment             b2b.environment NOT NULL,
  set_id                  UUID NOT NULL,
  statement_id            UUID NOT NULL,
  position                SMALLINT NOT NULL CHECK (position >= 0),
  PRIMARY KEY (org_id, environment, set_id, statement_id),
  FOREIGN KEY (org_id, environment, set_id) REFERENCES b2b.statement_sets (org_id, environment, id) ON DELETE CASCADE,
  -- NO ACTION on purpose: a statement is deleted only after the sets that include it (deleteStatements)
  FOREIGN KEY (org_id, environment, statement_id) REFERENCES b2b.statements (org_id, environment, id)
);
CREATE INDEX IF NOT EXISTS idx_statement_set_members_statement ON b2b.statement_set_members (org_id, environment, statement_id);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['statement_sets', 'statement_set_members'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;

-- A set is created, advanced by the job, and deleted; its result is replaced, never edited by hand
GRANT SELECT, INSERT, UPDATE, DELETE ON b2b.statement_sets TO b2b_app;
GRANT SELECT, INSERT, DELETE ON b2b.statement_set_members TO b2b_app;

-- The deletion record notes how many sets went with the statement
ALTER TABLE b2b.statement_deletions ADD COLUMN IF NOT EXISTS sets_deleted INTEGER NOT NULL DEFAULT 0 CHECK (sets_deleted >= 0);

-- ---- widen the shared vocabularies ------------------------------------------------------------
ALTER TABLE b2b.job_queue DROP CONSTRAINT IF EXISTS job_queue_kind_check;
ALTER TABLE b2b.job_queue ADD CONSTRAINT job_queue_kind_check CHECK (kind IN ('assessment', 'estate_report', 'webhook_delivery', 'statement_process', 'statement_analyse', 'statement_set_analyse'));

ALTER TABLE b2b.webhook_endpoints DROP CONSTRAINT IF EXISTS webhook_endpoints_event_types_check;
ALTER TABLE b2b.webhook_endpoints ADD CONSTRAINT webhook_endpoints_event_types_check CHECK (cardinality(event_types) > 0 AND event_types <@
  ARRAY['assessment.completed', 'estate_report.completed', 'consent.revoked', 'data.refreshed', 'key.expiring', 'statement.analysis_completed', 'statement_set.analysis_completed']::text[]);

ALTER TABLE b2b.usage_daily DROP CONSTRAINT IF EXISTS usage_daily_meter_check;
ALTER TABLE b2b.usage_daily ADD CONSTRAINT usage_daily_meter_check CHECK (
  meter IN ('api_calls', 'api_errors', 'assessments', 'estate_reports', 'llm_tokens', 'vendor_calls', 'statements', 'statement_pages', 'statement_ocr_pages'));

-- ---- plan inclusions and overage prices for the statement meters (PLACEHOLDERS) ----------------
ALTER TABLE b2b.plans
  ADD COLUMN IF NOT EXISTS monthly_statements             INTEGER CHECK (monthly_statements >= 0),              -- NULL = unlimited
  ADD COLUMN IF NOT EXISTS monthly_statement_pages        BIGINT  CHECK (monthly_statement_pages >= 0),
  ADD COLUMN IF NOT EXISTS monthly_statement_ocr_pages    INTEGER CHECK (monthly_statement_ocr_pages >= 0),
  ADD COLUMN IF NOT EXISTS overage_per_statement_paise    BIGINT NOT NULL DEFAULT 0 CHECK (overage_per_statement_paise >= 0),
  ADD COLUMN IF NOT EXISTS overage_per_100_pages_paise    BIGINT NOT NULL DEFAULT 0 CHECK (overage_per_100_pages_paise >= 0),
  ADD COLUMN IF NOT EXISTS overage_per_ocr_page_paise    BIGINT NOT NULL DEFAULT 0 CHECK (overage_per_ocr_page_paise >= 0);

-- PLACEHOLDER commercial terms: replace before any institution is billed
UPDATE b2b.plans SET monthly_statements = 200,   monthly_statement_pages = 20000,  monthly_statement_ocr_pages = 500                                              WHERE code = 'sandbox';
UPDATE b2b.plans SET monthly_statements = 500,   monthly_statement_pages = 50000,  monthly_statement_ocr_pages = 1000                                             WHERE code = 'pilot';
UPDATE b2b.plans SET monthly_statements = 5000,  monthly_statement_pages = 500000, monthly_statement_ocr_pages = 10000,
                     overage_per_statement_paise = 2000, overage_per_100_pages_paise = 500, overage_per_ocr_page_paise = 300                                          WHERE code = 'growth';
