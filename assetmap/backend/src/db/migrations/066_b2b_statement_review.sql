-- 066: Institution platform: Bank Statement Analyzer, Phase 5 (reviewer workflow and feedback) (b2b_gateway).
-- See b2b_gateway/docs/adr/0014-bank-statements.md (section 15) and b2b_gateway/docs/statement-integrity.md.
-- Rollback: rollback/066_b2b_statement_review_rollback.sql
--
--   * statement_transactions.y_top / y_bottom: the row's vertical extent on its page in page units (PDF
--     points from the top), so the console can highlight the row on the page image. NULL for statements
--     uploaded before this migration, for CSV and XLSX (no page image): the console then highlights by page only.
--   * statement_signals: one row per integrity signal instance (clear columns only: a stable signal_key,
--     detector, signal code, severity). It lets reviewer outcomes be counted per detector and month
--     without decrypting results. active = the signal is in the current integrity result.
--   * statement_signal_reviews: APPEND-ONLY history of reviewer outcomes per signal (the latest row wins).
--     The reviewer's note is free text that may hold personal data: note_enc is field-encrypted
--     (registered in src/crypto/encryptedColumns.ts) and never appears in audit metadata or any response
--     other than the reviewer console.
--   * statement_overrides: APPEND-ONLY history of reviewer overrides of a row's classification (reclassify,
--     non_income, confirm_income, own_transfer, revert). The original classification stays on the row;
--     overrides are applied as inputs when the analysis is recomputed. The latest override of a row wins;
--     a revert makes it inactive. note_enc as above.
--   * statement_analyses.revision / included_override_ids: which revision of the analysis this is and which
--     overrides it includes.
--   * the console permissions statements:view, statements:upload, statements:review.
-- Everything here is deleted with its statement (ON DELETE CASCADE on a composite foreign key) by every
-- deletion path: retention, consent end, customer erasure. RISK SIGNALS FOR HUMAN REVIEW: no column holds a
-- decision; the outcome vocabulary is reviewed_benign, reviewed_concern, escalated.

-- ---- row positions ----------------------------------------------------------------------------
ALTER TABLE b2b.statement_transactions
  ADD COLUMN IF NOT EXISTS y_top    NUMERIC(8, 2),
  ADD COLUMN IF NOT EXISTS y_bottom NUMERIC(8, 2);
ALTER TABLE b2b.statement_transactions DROP CONSTRAINT IF EXISTS statement_txns_ypos_check;
ALTER TABLE b2b.statement_transactions ADD CONSTRAINT statement_txns_ypos_check
  CHECK ((y_top IS NULL) = (y_bottom IS NULL) AND (y_bottom IS NULL OR (y_top >= 0 AND y_bottom >= y_top)));

-- ---- analysis revisions -----------------------------------------------------------------------
ALTER TABLE b2b.statement_analyses
  ADD COLUMN IF NOT EXISTS revision             INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  ADD COLUMN IF NOT EXISTS included_override_ids UUID[] NOT NULL DEFAULT '{}';
GRANT UPDATE (revision, included_override_ids) ON b2b.statement_analyses TO b2b_app;

-- ---- signal instances -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS b2b.statement_signals (
  org_id        UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment   b2b.environment NOT NULL,
  statement_id  UUID NOT NULL,
  signal_key    TEXT NOT NULL CHECK (signal_key ~ '^[0-9a-f]{16,64}$'),
  detector      TEXT NOT NULL CHECK (detector ~ '^[a-z][a-z0-9_]{1,40}$'),
  signal_code   TEXT NOT NULL CHECK (signal_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  severity      TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, environment, statement_id, signal_key),
  FOREIGN KEY (org_id, environment, statement_id) REFERENCES b2b.statements (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_statement_signals_detector ON b2b.statement_signals (org_id, environment, detector, signal_code, first_seen_at);

-- ---- reviewer outcomes (append-only) ----------------------------------------------------------
CREATE TABLE IF NOT EXISTS b2b.statement_signal_reviews (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment   b2b.environment NOT NULL,
  statement_id  UUID NOT NULL,
  signal_key    TEXT NOT NULL CHECK (signal_key ~ '^[0-9a-f]{16,64}$'),
  detector      TEXT NOT NULL CHECK (detector ~ '^[a-z][a-z0-9_]{1,40}$'),
  signal_code   TEXT NOT NULL CHECK (signal_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  outcome       TEXT NOT NULL CHECK (outcome IN ('reviewed_benign', 'reviewed_concern', 'escalated')),
  note_enc      TEXT,                                                                    -- field-encrypted (encryptedColumns.ts): may contain personal data
  member_id     UUID NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, environment, id),
  FOREIGN KEY (org_id, environment, statement_id) REFERENCES b2b.statements (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_signal_reviews_latest ON b2b.statement_signal_reviews (org_id, environment, statement_id, signal_key, created_at DESC);

-- ---- overrides (append-only) ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS b2b.statement_overrides (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment    b2b.environment NOT NULL,
  statement_id   UUID NOT NULL,
  transaction_id UUID NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('reclassify', 'non_income', 'confirm_income', 'own_transfer', 'revert')),
  category       TEXT CHECK (category ~ '^[A-Z][A-Z_]{1,39}$'),
  subcategory    TEXT CHECK (char_length(subcategory) <= 60),
  category_group TEXT CHECK (category_group IN ('expense', 'revenue', 'transfer', 'ignore')),
  note_enc       TEXT,                                                                   -- field-encrypted (encryptedColumns.ts)
  member_id      UUID NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, environment, id),
  CHECK (kind NOT IN ('reclassify', 'confirm_income') OR (category IS NOT NULL AND category_group IS NOT NULL)),
  FOREIGN KEY (org_id, environment, statement_id) REFERENCES b2b.statements (org_id, environment, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, environment, transaction_id) REFERENCES b2b.statement_transactions (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_statement_overrides_stmt ON b2b.statement_overrides (org_id, environment, statement_id, created_at);
CREATE INDEX IF NOT EXISTS idx_statement_overrides_txn ON b2b.statement_overrides (org_id, environment, transaction_id, created_at DESC);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['statement_signals', 'statement_signal_reviews', 'statement_overrides'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON b2b.statement_signals TO b2b_app;
-- Append-only: no UPDATE and no DELETE for the application role (rows go only with their statement, by cascade)
GRANT SELECT, INSERT ON b2b.statement_signal_reviews TO b2b_app;
GRANT SELECT, INSERT ON b2b.statement_overrides TO b2b_app;

-- ---- console permissions ----------------------------------------------------------------------
-- org_roles is read-only reference data with forced RLS and a SELECT-only policy: lift FORCE for the update.
ALTER TABLE b2b.org_roles NO FORCE ROW LEVEL SECURITY;
UPDATE b2b.org_roles SET permissions = permissions || ARRAY(SELECT p FROM unnest(ARRAY['statements:view', 'statements:upload', 'statements:review']) p WHERE p <> ALL(permissions))
 WHERE role IN ('owner', 'admin');
UPDATE b2b.org_roles SET permissions = permissions || ARRAY(SELECT p FROM unnest(ARRAY['statements:view', 'statements:upload']) p WHERE p <> ALL(permissions))
 WHERE role = 'developer';
-- analyst is a read-only role (is_read_only): it may view statements but not record reviews or overrides
UPDATE b2b.org_roles SET permissions = permissions || ARRAY(SELECT p FROM unnest(ARRAY['statements:view']) p WHERE p <> ALL(permissions))
 WHERE role = 'analyst';
ALTER TABLE b2b.org_roles FORCE ROW LEVEL SECURITY;
