-- Rollback for 044_b2b_idempotency.sql. Drops the idempotency records.
--
-- These are short-lived (24 h) replay records, not business data, so they are not exported:
-- after rollback a client retrying a POST is treated as a new request. Roll back later
-- migrations first.
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f assetmap/backend/src/db/migrations/rollback/044_b2b_idempotency.rollback.sql

\set ON_ERROR_STOP on
BEGIN;
DROP TABLE IF EXISTS b2b.idempotency_keys;
DELETE FROM _migrations_tracker WHERE filename = '044_b2b_idempotency.sql';
COMMIT;
