-- ─────────────────────────────────────────────────────
-- SPEND ALERTS: projected budget overspend + bill reminders
--  * spend_alert_log is the dedupe ledger: the unique key makes "at most one alert per
--    (user, kind, subject, period)" an atomic DB guarantee, however many job runs race.
--      kind: budget_projected | budget_exceeded | bill_due
--      subject_key: category id, or the recurring merchant (upper-case)
--      period_key:  'YYYY-MM' for budgets, the due date 'YYYY-MM-DD' for bills
--  * three new user_alerts.alert_type values
--  * per-user toggles (in-app items always show; these gate email/push/SMS delivery)
-- Idempotent.
-- ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS spend_alert_log (
  id          BIGSERIAL PRIMARY KEY,
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        VARCHAR(40) NOT NULL,
  subject_key VARCHAR(200) NOT NULL,
  period_key  VARCHAR(20) NOT NULL,
  alert_id    UUID,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT spend_alert_log_unique UNIQUE (user_id, kind, subject_key, period_key)
);

CREATE INDEX IF NOT EXISTS idx_spend_alert_log_created ON spend_alert_log (created_at);

-- Extend the alert_type CHECK, keeping every value already allowed (other features add types too)
DO $$
DECLARE
  def      TEXT;
  existing TEXT[];
  wanted   TEXT[] := ARRAY['budget_projected_overspend', 'budget_exceeded', 'bill_due_soon'];
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def
    FROM pg_constraint
   WHERE conrelid = 'user_alerts'::regclass AND conname = 'user_alerts_alert_type_check';

  IF def IS NULL THEN
    existing := ARRAY[]::TEXT[];
  ELSIF def LIKE '%''{%}''::text[]%' THEN
    -- already rewritten into array-literal form (a previous run of this file, or another feature)
    existing := string_to_array(substring(def FROM '''\{(.*)\}''::text\[\]'), ',');
  ELSE
    SELECT COALESCE(array_agg(m[1]), ARRAY[]::TEXT[]) INTO existing
      FROM regexp_matches(def, '''([^'']+)''::character varying', 'g') AS m;
  END IF;

  IF def IS NOT NULL AND existing @> wanted THEN
    RETURN;
  END IF;

  IF def IS NOT NULL THEN
    ALTER TABLE user_alerts DROP CONSTRAINT user_alerts_alert_type_check;
  END IF;
  SELECT array_agg(DISTINCT v) INTO existing FROM unnest(existing || wanted) AS v;
  EXECUTE format(
    'ALTER TABLE user_alerts ADD CONSTRAINT user_alerts_alert_type_check CHECK (alert_type = ANY (%L::text[]))',
    existing
  );
END $$;

ALTER TABLE alert_preferences
  ADD COLUMN IF NOT EXISTS alert_budget_projection BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS alert_bill_reminder     BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS spend_alert_sms         BOOLEAN NOT NULL DEFAULT false;
