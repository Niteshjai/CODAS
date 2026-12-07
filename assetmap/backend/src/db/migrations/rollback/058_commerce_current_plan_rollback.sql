-- Rollback for 058_commerce_current_plan.sql. Drops commerce.user_current_plan; connections then
-- resolve user_current_plan to public.user_current_plan (migration 011), which is untouched.
-- Code from before M4 part A uses that view, code after it also works with it (it returns a row
-- for every user, which the free-plan fallback never needs).
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f assetmap/backend/src/db/migrations/rollback/058_commerce_current_plan_rollback.sql

BEGIN;
DROP VIEW IF EXISTS commerce.user_current_plan;
DELETE FROM public._migrations_tracker WHERE filename = '058_commerce_current_plan.sql';
COMMIT;
