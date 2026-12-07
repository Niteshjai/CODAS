-- 057: Microservices phase M3 (part B): account deletion as a saga.
-- See assetmap/docs/microservices-plan.md (phase M3) and src/platform/erasure.ts.
-- Rollback: rollback/057_user_erasure_saga_rollback.sql
--
--   * identity.users.deletion_requested_at: set in the transaction that starts an erasure. Login
--     and token issue refuse a user that has it. The column is NOT added to the public.users
--     compatibility view (its SELECT * column list was frozen by 056): old-revision code never
--     reads it and never needs to, it only sees a user row until the saga deletes it.
--   * identity.user_erasures: one row per erasure, the saga's state. It holds ids and service
--     names only, no PII (user_id is a bare uuid with no foreign key so the row outlives the user
--     row as the completion record). `pending` lists the services of the current stage that have
--     not yet reported `<service>.user_data_erased`.
--   * audit_action gets USER_DELETION_REQUESTED (the request is audited when it is made,
--     USER_DATA_DELETED when the saga completes). ADD VALUE cannot be undone: the rollback leaves it.

ALTER TABLE identity.users ADD COLUMN IF NOT EXISTS deletion_requested_at timestamptz;

CREATE TABLE IF NOT EXISTS identity.user_erasures (
  user_id       uuid PRIMARY KEY,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  stage         int NOT NULL DEFAULT 1,
  pending       text[] NOT NULL,
  completed_at  timestamptz,
  attempts      int NOT NULL DEFAULT 0,
  last_error    text
);

CREATE INDEX IF NOT EXISTS user_erasures_incomplete_idx
  ON identity.user_erasures (updated_at) WHERE completed_at IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_identity') THEN
    GRANT USAGE ON SCHEMA identity TO svc_identity;
    GRANT ALL ON identity.user_erasures TO svc_identity;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'USER_DELETION_REQUESTED' AND enumtypid = 'audit_action'::regtype) THEN
    ALTER TYPE audit_action ADD VALUE 'USER_DELETION_REQUESTED';
  END IF;
END $$;
