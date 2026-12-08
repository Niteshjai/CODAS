-- 064: Institution platform: Bank Statement Analyzer, Phase 3 (document integrity signals) (b2b_gateway).
-- See b2b_gateway/docs/adr/0014-bank-statements.md (section 13) and b2b_gateway/docs/statement-integrity.md.
-- Rollback: rollback/064_b2b_statement_integrity_rollback.sql
--
-- After a statement is analysed the gateway runs the integrity detectors and stores their result:
--   * statement_integrity holds one result per statement. result_enc is the whole result (signals with
--     ids, dates, amounts, positions and counts as evidence: never a narration, name or account number;
--     the summary and the per-detector run list), gzip-compressed then field-encrypted
--     (registered in src/crypto/encryptedColumns.ts). The clear columns carry only the overall level,
--     the counts by severity and the methodology version, so a list can be filtered without decrypting.
--   * It is deleted with the statement (ON DELETE CASCADE) by every deletion path: retention, consent
--     end, customer erasure; the erasure verification stays green because deleting a statement cascades.
-- RISK SIGNALS FOR HUMAN REVIEW: no column holds a decision.

CREATE TABLE IF NOT EXISTS b2b.statement_integrity (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                  UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment             b2b.environment NOT NULL,
  statement_id            UUID NOT NULL,
  methodology_id          TEXT NOT NULL CHECK (methodology_id ~ '^[a-z][a-z0-9-]{2,39}$'),
  methodology_version     TEXT NOT NULL CHECK (methodology_version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  overall_level           TEXT NOT NULL CHECK (overall_level IN ('clear', 'review_suggested', 'review_strongly_suggested')),
  signal_counts           JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(signal_counts) = 'object'),            -- {low, medium, high}: counts only
  detectors_evaluated     INTEGER NOT NULL CHECK (detectors_evaluated >= 0),
  detectors_not_evaluated INTEGER NOT NULL CHECK (detectors_not_evaluated >= 0),
  result_enc              TEXT NOT NULL,                                                                                -- field-encrypted (encryptedColumns.ts)
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, environment, id),
  UNIQUE (org_id, environment, statement_id),
  FOREIGN KEY (org_id, environment, statement_id) REFERENCES b2b.statements (org_id, environment, id) ON DELETE CASCADE
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['statement_integrity'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE b2b.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;

-- A result is replaced, never edited
GRANT SELECT, INSERT, DELETE ON b2b.statement_integrity TO b2b_app;
