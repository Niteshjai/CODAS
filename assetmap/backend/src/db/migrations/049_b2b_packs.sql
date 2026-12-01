-- 049: Institution platform, Phase 6: use-case pack results and a fair job queue (b2b_gateway).
-- See b2b_gateway/docs/adr/0007-packs-and-ai.md. Rollback: rollback/049_b2b_packs.rollback.sql
--
-- Assessments (lending decision support) and estate reports run asynchronously. Their full
-- results are field-encrypted (they summarise a customer's finances); scores, bands and reason
-- codes are also kept in clear columns for listing and review. Results are withdrawn (deleted)
-- when the consent they were made under ends, like the data itself.
--
-- The job queue is fair across organisations: the worker claims through
-- b2b.claim_next_job(), which takes the oldest job of the organisation served least recently and
-- caps how many jobs one organisation may run at once, so no organisation can starve the others.
-- job_queue is a registry table (RLS enabled, NOT forced) so that SECURITY DEFINER function can
-- see every organisation's queue; b2b_app still only sees its own tenant's rows through the policy.

CREATE TABLE IF NOT EXISTS b2b.assessments (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  customer_id           UUID NOT NULL,
  consent_id            UUID NOT NULL,
  status                TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'withdrawn')),
  request               JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(request) = 'object'),
  model_id              TEXT,
  model_version         TEXT,
  score                 INTEGER CHECK (score BETWEEN 0 AND 100),
  score_band            TEXT CHECK (score_band IN ('A', 'B', 'C', 'D', 'E', 'insufficient_data')),
  reason_codes          TEXT[],
  result_enc            TEXT,
  narrative_source      TEXT CHECK (narrative_source IN ('llm', 'template')),
  llm_model             TEXT,
  prompt_version        TEXT,
  human_review_required BOOLEAN NOT NULL DEFAULT false,
  review_reasons        TEXT[],
  disputed              BOOLEAN NOT NULL DEFAULT false,
  failure_code          TEXT,
  requested_by_key      UUID,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at          TIMESTAMPTZ,
  UNIQUE (org_id, environment, id),
  FOREIGN KEY (org_id, environment, customer_id) REFERENCES b2b.end_customers (org_id, environment, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, environment, consent_id) REFERENCES b2b.consent_records (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_assessments_customer ON b2b.assessments (org_id, environment, customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS b2b.estate_reports (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  customer_id           UUID NOT NULL,
  consent_id            UUID NOT NULL,
  status                TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'withdrawn')),
  methodology_version   TEXT,
  result_enc            TEXT,
  narrative_source      TEXT CHECK (narrative_source IN ('llm', 'template')),
  llm_model             TEXT,
  prompt_version        TEXT,
  human_review_required BOOLEAN NOT NULL DEFAULT false,
  disputed              BOOLEAN NOT NULL DEFAULT false,
  failure_code          TEXT,
  requested_by_key      UUID,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at          TIMESTAMPTZ,
  UNIQUE (org_id, environment, id),
  FOREIGN KEY (org_id, environment, customer_id) REFERENCES b2b.end_customers (org_id, environment, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, environment, consent_id) REFERENCES b2b.consent_records (org_id, environment, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_estate_reports_customer ON b2b.estate_reports (org_id, environment, customer_id, created_at DESC);

-- Institution feedback and disputes on a result; opening a dispute flags the result for human review
CREATE TABLE IF NOT EXISTS b2b.result_feedback (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  resource_type         TEXT NOT NULL CHECK (resource_type IN ('assessment', 'estate_report')),
  resource_id           UUID NOT NULL,
  kind                  TEXT NOT NULL CHECK (kind IN ('feedback', 'dispute')),
  reason_code           TEXT NOT NULL CHECK (reason_code ~ '^[a-z][a-z_]{2,40}$'),
  comment_enc           TEXT,
  status                TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  submitted_by_key      UUID,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_result_feedback_resource ON b2b.result_feedback (org_id, environment, resource_type, resource_id);

CREATE TABLE IF NOT EXISTS b2b.job_queue (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                UUID NOT NULL REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  environment           b2b.environment NOT NULL,
  kind                  TEXT NOT NULL CHECK (kind IN ('assessment', 'estate_report')),
  resource_id           UUID NOT NULL,
  state                 TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed')),
  attempts              INTEGER NOT NULL DEFAULT 0,
  max_attempts          INTEGER NOT NULL DEFAULT 3,
  run_after             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  enqueued_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at            TIMESTAMPTZ,
  finished_at           TIMESTAMPTZ,
  last_error_code       TEXT,
  locked_by             TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_queue_ready ON b2b.job_queue (org_id, run_after, enqueued_at) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS idx_job_queue_running ON b2b.job_queue (org_id) WHERE state = 'running';

CREATE TABLE IF NOT EXISTS b2b.job_org_cursor (
  org_id                UUID PRIMARY KEY REFERENCES b2b.organizations(id) ON DELETE CASCADE,
  last_served_at        TIMESTAMPTZ NOT NULL
);

-- Claim the next job fairly. Serialised by an advisory lock (claims are cheap); jobs RUNNING for
-- longer than the stale timeout are treated as lost and re-queued (or failed once out of attempts).
CREATE OR REPLACE FUNCTION b2b.claim_next_job(p_worker TEXT, p_per_org_limit INTEGER, p_stale_seconds INTEGER DEFAULT 900)
RETURNS TABLE (id UUID, org_id UUID, environment b2b.environment, kind TEXT, resource_id UUID, attempts INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, b2b AS $$
DECLARE v_id UUID;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('b2b.claim_next_job'));

  UPDATE b2b.job_queue q SET state = CASE WHEN q.attempts >= q.max_attempts THEN 'failed' ELSE 'queued' END,
         last_error_code = 'WORKER_LOST', locked_by = NULL, finished_at = CASE WHEN q.attempts >= q.max_attempts THEN NOW() END
   WHERE q.state = 'running' AND q.started_at < NOW() - make_interval(secs => p_stale_seconds);

  SELECT c.id INTO v_id FROM (
      SELECT DISTINCT ON (j.org_id) j.id, j.org_id, j.enqueued_at
        FROM b2b.job_queue j
       WHERE j.state = 'queued' AND j.run_after <= NOW()
         AND (SELECT count(*) FROM b2b.job_queue r WHERE r.org_id = j.org_id AND r.state = 'running') < p_per_org_limit
       ORDER BY j.org_id, j.enqueued_at
    ) c
    LEFT JOIN b2b.job_org_cursor oc ON oc.org_id = c.org_id
   ORDER BY oc.last_served_at NULLS FIRST, c.enqueued_at
   LIMIT 1;
  IF v_id IS NULL THEN RETURN; END IF;

  RETURN QUERY
  UPDATE b2b.job_queue q SET state = 'running', attempts = q.attempts + 1, started_at = NOW(), locked_by = p_worker
   WHERE q.id = v_id
  RETURNING q.id, q.org_id, q.environment, q.kind, q.resource_id, q.attempts;

  INSERT INTO b2b.job_org_cursor (org_id, last_served_at)
  SELECT j.org_id, clock_timestamp() FROM b2b.job_queue j WHERE j.id = v_id
  ON CONFLICT ON CONSTRAINT job_org_cursor_pkey DO UPDATE SET last_served_at = clock_timestamp();
END $$;
REVOKE ALL ON FUNCTION b2b.claim_next_job(TEXT, INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION b2b.claim_next_job(TEXT, INTEGER, INTEGER) TO b2b_app;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['assessments', 'estate_reports', 'result_feedback', 'job_queue'] LOOP
    EXECUTE format('ALTER TABLE b2b.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON b2b.%I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON b2b.%I
      USING (org_id = b2b.current_org_id() AND environment = b2b.current_environment())
      WITH CHECK (org_id = b2b.current_org_id() AND environment = b2b.current_environment())$p$, t);
  END LOOP;
END $$;
ALTER TABLE b2b.assessments     FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.estate_reports  FORCE ROW LEVEL SECURITY;
ALTER TABLE b2b.result_feedback FORCE ROW LEVEL SECURITY;
-- job_queue and job_org_cursor stay unforced: registry tables read by claim_next_job (owner)
ALTER TABLE b2b.job_org_cursor ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS no_tenant_access ON b2b.job_org_cursor;
CREATE POLICY no_tenant_access ON b2b.job_org_cursor USING (false);

GRANT SELECT, INSERT, UPDATE ON b2b.assessments TO b2b_app;
GRANT SELECT, INSERT, UPDATE ON b2b.estate_reports TO b2b_app;
GRANT SELECT, INSERT ON b2b.result_feedback TO b2b_app;
GRANT SELECT, INSERT ON b2b.job_queue TO b2b_app;
GRANT UPDATE (state, run_after, finished_at, last_error_code, locked_by) ON b2b.job_queue TO b2b_app;
