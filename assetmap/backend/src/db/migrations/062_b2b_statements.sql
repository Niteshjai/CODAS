-- 062: Institution platform: Bank Statement Analyzer, Phase 1 (ingestion and parsing) (b2b_gateway).
-- See b2b_gateway/docs/adr/0014-bank-statements.md.
-- Rollback: rollback/062_b2b_statements_rollback.sql
--
-- An institution uploads a customer's bank statement (PDF, CSV or XLSX) under a consent for the
-- purpose bank_statement_analysis. The gateway parses it into rows. This is a BOUNDED EXCEPTION to
-- "never store account numbers or narrations" (046), recorded in ADR 0014:
--   * the original file, its text extract and page renders are stored only ENCRYPTED, each file
--     under its own random data key (dek_enc, wrapped by the active field key, AAD bound to the
--     statement), in statement_blobs;
--   * narrations and payment references are field-encrypted (narration_enc, reference_enc);
--   * account numbers are never stored: a masked form (last 4) and a keyed hash only;
--   * everything is deleted after the org's retention (statement_settings.retention_days, default
--     30) or earlier when consent ends / the customer is erased; statement_deletions records that
--     it happened (counts and ids only) and outlives the statement.
-- Phase 2 adds classification columns (migration 063).

-- ---- widen the shared vocabularies ----------------------------------------------------------
ALTER TABLE b2b.consent_records DROP CONSTRAINT IF EXISTS consent_records_purpose_check;
ALTER TABLE b2b.consent_records ADD CONSTRAINT consent_records_purpose_check CHECK (
  purpose IN ('credit_assessment', 'wealth_advisory', 'estate_planning', 'insurance_advisory', 'bank_statement_analysis'));

ALTER TABLE b2b.consent_records DROP CONSTRAINT IF EXISTS consent_records_data_scopes_check;
ALTER TABLE b2b.consent_records ADD CONSTRAINT consent_records_data_scopes_check CHECK (
  cardinality(data_scopes) > 0 AND
  data_scopes <@ ARRAY['accounts','investments','insurance','liabilities','property','transactions','statements']::text[]);

ALTER TABLE b2b.api_keys DROP CONSTRAINT IF EXISTS api_keys_scopes_check;
ALTER TABLE b2b.api_keys ADD CONSTRAINT api_keys_scopes_check CHECK (
  cardinality(scopes) > 0 AND
  scopes <@ ARRAY['assets:read','cashflow:read','score:read','estate:read','consent:write','data:write','webhooks:manage','audit:read',
                  'statements:read','statements:write']::text[]);

ALTER TABLE b2b.job_queue DROP CONSTRAINT IF EXISTS job_queue_kind_check;
ALTER TABLE b2b.job_queue ADD CONSTRAINT job_queue_kind_check CHECK (kind IN ('assessment', 'estate_report', 'webhook_delivery', 'statement_process'));

-- ---- per org and environment settings (set by AssetMap on the institution's instruction) ----
-- Like retention_policies (052): the tenant role can only read. Without a row the code uses the
-- defaults below.
CREATE TABLE IF NOT EXISTS b2b.statement_settings (
  org_id                      UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment                 b2b.environment NOT NULL,
  retention_days              INTEGER NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 365),
  allow_raw_narration         BOOLEAN NOT NULL DEFAULT FALSE,
  parse_confidence_threshold  NUMERIC(4, 3) NOT NULL DEFAULT 0.800 CHECK (parse_confidence_threshold BETWEEN 0.5 AND 1),
  ai_classification_enabled   BOOLEAN NOT NULL DEFAULT FALSE,       -- used from Phase 2
  large_txn_threshold_paise   BIGINT CHECK (large_txn_threshold_paise > 0),
  updated_by                  TEXT NOT NULL,
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, environment)
);

-- ---- statements ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS b2b.statements (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  customer_id           UUID NOT NULL,
  consent_id            UUID NOT NULL,
  status                TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processing', 'parsed', 'needs_manual_review', 'failed')),
  source_format         TEXT NOT NULL CHECK (source_format IN ('pdf', 'csv', 'xlsx')),
  input_kind            TEXT NOT NULL CHECK (input_kind IN ('digital_pdf', 'scanned_pdf', 'csv', 'xlsx')),
  password_protected    BOOLEAN NOT NULL DEFAULT FALSE,
  bank_detected         TEXT CHECK (bank_detected ~ '^[a-z][a-z0-9_]{1,39}$'),          -- template id, or 'generic'
  template_version      TEXT CHECK (char_length(template_version) <= 20),
  account_masked        TEXT CHECK (account_masked ~ '^XX[A-Za-z0-9]{1,4}$'),
  account_ref_hash      TEXT CHECK (account_ref_hash ~ '^[0-9a-f]{64}$'),                -- keyed hash, never the number
  period_start          DATE,
  period_end            DATE,
  opening_balance_paise BIGINT,
  closing_balance_paise BIGINT,
  parse_confidence      NUMERIC(4, 3) CHECK (parse_confidence BETWEEN 0 AND 1),
  -- Counts, codes and page / row numbers only. Never a value, a narration or a name.
  quality_report        JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(quality_report) = 'object'),
  file_hash             TEXT NOT NULL CHECK (file_hash ~ '^[0-9a-f]{64}$'),              -- KEYED hash (not a plain sha256)
  size_bytes            INTEGER NOT NULL CHECK (size_bytes > 0),
  page_count            INTEGER CHECK (page_count > 0),
  dek_enc               TEXT NOT NULL,                                                   -- the file's data key, wrapped (fieldCrypto)
  retention_until       TIMESTAMPTZ NOT NULL,
  failure_code          TEXT CHECK (failure_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  api_key_id            UUID,
  request_id            TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  parsed_at             TIMESTAMPTZ,
  UNIQUE (org_id, environment, id),
  FOREIGN KEY (org_id, environment, customer_id) REFERENCES b2b.end_customers (org_id, environment, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, environment, consent_id) REFERENCES b2b.consent_records (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_statements_customer ON b2b.statements (org_id, environment, customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_statements_retention ON b2b.statements (org_id, environment, retention_until);

-- Encrypted binary chunks of the original file, the extract and page renders. AES-256-GCM under the
-- statement's data key; AAD = org:env:statement:kind:page:chunk. The column is not called *_enc: it
-- is not a field-encrypted token and is not re-encrypted by key rotation (only the data key is
-- re-wrapped, through statements.dek_enc).
CREATE TABLE IF NOT EXISTS b2b.statement_blobs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  statement_id          UUID NOT NULL,
  kind                  TEXT NOT NULL CHECK (kind IN ('original', 'extract', 'page_render')),
  page_no               INTEGER NOT NULL DEFAULT 0 CHECK (page_no >= 0),
  chunk_no              INTEGER NOT NULL CHECK (chunk_no >= 0),
  iv                    BYTEA NOT NULL CHECK (octet_length(iv) = 12),
  tag                   BYTEA NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext            BYTEA NOT NULL,
  UNIQUE (org_id, environment, id),
  UNIQUE (org_id, environment, statement_id, kind, page_no, chunk_no),
  FOREIGN KEY (org_id, environment, statement_id) REFERENCES b2b.statements (org_id, environment, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS b2b.statement_transactions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  statement_id          UUID NOT NULL,
  page_no               INTEGER NOT NULL CHECK (page_no >= 0),
  row_no                INTEGER NOT NULL CHECK (row_no >= 0),
  transaction_date      DATE NOT NULL,
  value_date            DATE,
  narration_enc         TEXT NOT NULL,                                                   -- field-encrypted (encryptedColumns.ts)
  debit_paise           BIGINT CHECK (debit_paise > 0),
  credit_paise          BIGINT CHECK (credit_paise > 0),
  balance_paise         BIGINT,                                                          -- signed: an overdrawn account is negative
  mode                  TEXT NOT NULL DEFAULT 'OTHER' CHECK (mode IN ('UPI', 'NEFT', 'RTGS', 'IMPS', 'ATM', 'POS', 'NACH', 'CHEQUE', 'BBPS', 'OTHER')),
  reference_enc         TEXT,                                                            -- cheque / UTR numbers: long digit runs, encrypted
  row_confidence        NUMERIC(4, 3) NOT NULL CHECK (row_confidence BETWEEN 0 AND 1),
  warnings              TEXT[] NOT NULL DEFAULT '{}',
  UNIQUE (org_id, environment, id),
  UNIQUE (org_id, environment, statement_id, page_no, row_no),
  CHECK ((debit_paise IS NULL) <> (credit_paise IS NULL)),
  FOREIGN KEY (org_id, environment, statement_id) REFERENCES b2b.statements (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_statement_txns_stmt ON b2b.statement_transactions (org_id, environment, statement_id, transaction_date);

-- Survives the statement: what was deleted, when and why. No personal data. Deliberately without a
-- foreign key to statements or end_customers (it must outlive both); it goes with the organisation.
CREATE TABLE IF NOT EXISTS b2b.statement_deletions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  statement_id          UUID NOT NULL,
  customer_id           UUID NOT NULL,                                                   -- pseudonymous id
  reason                TEXT NOT NULL CHECK (reason IN ('retention', 'consent_revoked', 'customer_erasure', 'org_request')),
  rows_deleted          INTEGER NOT NULL CHECK (rows_deleted >= 0),
  blobs_deleted         INTEGER NOT NULL CHECK (blobs_deleted >= 0),
  bytes_deleted         BIGINT NOT NULL CHECK (bytes_deleted >= 0),
  deleted_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, environment, id),
  UNIQUE (org_id, environment, statement_id)
);
CREATE INDEX IF NOT EXISTS idx_statement_deletions_customer ON b2b.statement_deletions (org_id, environment, customer_id);

-- ---- row-level security (same pattern as 046) ------------------------------------------------
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['statement_settings', 'statements', 'statement_blobs', 'statement_transactions', 'statement_deletions'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;

GRANT SELECT ON b2b.statement_settings TO b2b_app;
GRANT SELECT, INSERT, DELETE ON b2b.statements TO b2b_app;
GRANT UPDATE (status, input_kind, page_count, bank_detected, template_version, account_masked, account_ref_hash, period_start, period_end,
              opening_balance_paise, closing_balance_paise, parse_confidence, quality_report, failure_code, parsed_at, updated_at, retention_until)
  ON b2b.statements TO b2b_app;
GRANT SELECT, INSERT, DELETE ON b2b.statement_blobs TO b2b_app;
GRANT SELECT, INSERT, DELETE ON b2b.statement_transactions TO b2b_app;
GRANT SELECT, INSERT ON b2b.statement_deletions TO b2b_app;
