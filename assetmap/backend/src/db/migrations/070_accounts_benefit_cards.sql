-- 070: "Not for me" on the Govt. Benefits suggestions, and the counts that tell us whether the
-- suggestions help (plan phase 3: "Measure, then widen").
-- Rollback: rollback/070_accounts_benefit_cards_rollback.sql
--
-- A card is one suggestion in a given situation (src/accounts/benefitCards.ts): KISAN_MAY_QUALIFY,
-- KISAN_STOPPED, APY_CAN_JOIN, plus PAGE for the page itself. The ids are checked in code, not
-- here, so a new card needs no migration.
--
-- accounts.benefit_dismissals (accounts service): the cards the user pressed "Not for me" on.
--   One row per user and card; it stays until the user presses "Show again".
--
-- accounts.benefit_events (accounts service): one row per user, card and event, with when it
--   first and last happened and how many times. Events: viewed (the page, card PAGE), shown,
--   opened_link (the official site), dismissed, restored. The user's Yes/No answers are never
--   stored: the page tells them their answers stay on the page. No narration, amount, age or
--   land detail is stored either. Reports count users per card and event (npm run benefits:report).
--
-- Neither table has a foreign key to identity.users (a service must not reference another
-- service's schema); the accounts eraser deletes both on account deletion.

CREATE TABLE IF NOT EXISTS accounts.benefit_dismissals (
  user_id       UUID        NOT NULL,
  card          TEXT        NOT NULL CHECK (card ~ '^[A-Z][A-Z_]{1,39}$'),
  dismissed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, card)
);

CREATE TABLE IF NOT EXISTS accounts.benefit_events (
  user_id   UUID        NOT NULL,
  card      TEXT        NOT NULL CHECK (card ~ '^[A-Z][A-Z_]{1,39}$'),
  event     TEXT        NOT NULL CHECK (event IN ('viewed', 'shown', 'opened_link', 'dismissed', 'restored')),
  first_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  times     INTEGER     NOT NULL DEFAULT 1 CHECK (times > 0),
  PRIMARY KEY (user_id, card, event)
);

-- The report groups by card and event over a time window
CREATE INDEX IF NOT EXISTS idx_benefit_events_card_event ON accounts.benefit_events (card, event, last_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_accounts') THEN
    GRANT USAGE ON SCHEMA accounts TO svc_accounts;
    GRANT ALL ON accounts.benefit_dismissals, accounts.benefit_events TO svc_accounts;
  END IF;
END $$;
