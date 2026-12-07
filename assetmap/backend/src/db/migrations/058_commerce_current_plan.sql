-- 058: Microservices phase M4 (part A): commerce's own current-plan view.
-- See assetmap/docs/microservices-plan.md (phase M4).
-- Rollback: rollback/058_commerce_current_plan_rollback.sql
--
-- public.user_current_plan (migration 011) joins identity's users table: a hidden cross-service
-- dependency. commerce.user_current_plan is built from commerce tables only: one row per user with
-- an active/trialing subscription (same columns, same values as the old view for those users).
-- A user without such a row is on the free plan: commerce code (plans/planEnforcer.ts) resolves
-- that from the plans table, so the view no longer needs to enumerate users.
-- public.user_current_plan stays for connections from the previous revision during a deploy;
-- the service-schema search_path puts commerce before public so new code resolves to this view.
-- Both go away with the public compatibility views in M7.

CREATE OR REPLACE VIEW commerce.user_current_plan AS
SELECT
  s.user_id,
  s.plan_id,
  s.status AS subscription_status,
  COALESCE(s.billing_cycle, 'monthly') AS billing_cycle,
  s.current_period_end,
  s.cancel_at_period_end,
  p.name AS plan_name,
  p.price_monthly_paise,
  p.limit_land_parcels,
  p.limit_networth_months,
  p.limit_pdf_reports_pm,
  p.limit_unclaimed_searches_py,
  p.limit_family_members,
  p.limit_will_allocations,
  p.limit_property_valuations_pm,
  p.limit_ai_messages_pm,
  p.limit_api_calls_pm
FROM commerce.user_subscriptions s
JOIN commerce.plans p ON p.id = s.plan_id
WHERE s.status IN ('active', 'trialing');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_commerce') THEN
    GRANT SELECT ON commerce.user_current_plan TO svc_commerce;
  END IF;
END $$;
