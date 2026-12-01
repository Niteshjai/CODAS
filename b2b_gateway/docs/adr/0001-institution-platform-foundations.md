# ADR 0001: Institution platform foundations

- Status: accepted (2026-12-01)
- Scope: `b2b_gateway` and the backend migrations it depends on

## Context

AssetMap is adding a production-grade API and admin console for regulated institutions (NBFCs,
small finance banks, wealth and advisory firms, law firms, insurers). AssetMap acts as a
technology service provider (data processor). The institution is the data fiduciary and holds any
regulatory licence (for example FIU status for Account Aggregator data).

A review of the existing B2B layer (migration 009, `b2b_gateway/`) found that it does not work
end to end and has no tenant model:

- Every non-sandbox data call writes to `b2b_api_logs` and `b2b_usage_summary`, which no
  migration creates, so it fails.
- Client registration and webhooks use columns that do not exist in `b2b_clients` or
  `b2b_webhook_deliveries`.
- Consumer consent cannot be granted: the gateway verifies an HS256 token, the backend issues RS256.
- `B2B_DATA_ACCESSED` is not an `audit_action` value, so audit writes are silently dropped.
- API key scopes are stored but never checked.
- Every service connects to Postgres as a role that bypasses row-level security, so no RLS policy
  in the database is currently enforced.

## Decisions

1. **Data ingestion.** The institution, as FIU, pushes the Account Aggregator data it received
   (and optionally statements) to `POST /v1/customers/:id/data`. AssetMap normalises it into
   org-scoped tables. A TSP-mode fetch from an Account Aggregator on the institution's behalf is
   built only behind an interface with a mock, marked `TODO(verify with vendor docs)`, until the
   vendor confirms the model in writing. Linking existing AssetMap consumers comes later, if at all.
2. **Separate storage.** Institution customer data lives in org-scoped tables with the same shape
   as `canonical_assets`, never in the consumer tables. This keeps row-level security, erasure,
   retention and sandbox separation simple and provable.
3. **Placement.** `b2b_gateway` is the institution API service: its own process, its own database
   role, its own deployment in an India region. The admin console lives in the existing React app
   under `/console`, with separate org-member authentication (email, password, TOTP); it never
   uses the consumer Aadhaar login.
4. **Replace, don't migrate, the 009 layer.** Its business logic (the five transforms) is reused
   inside the new use-case packs. Its tables are dropped in a later phase, with a backup and a
   rollback script. The `/b2b/v1/user/:userId/*` routes are retired, as they cannot work today.
5. **Dedicated database role.** The gateway connects as `b2b_app` (no superuser, no BYPASSRLS, not
   a table owner), created by `db/roles/001_create_b2b_app_role.sql`. Production creation is an
   infrastructure step run by the platform owner. Tables also get `FORCE ROW LEVEL SECURITY`.

## Corrections to the original brief

- Migrations already run to 040, so new migrations start at **041** (the brief said 020).
- There was no `npm run health-check`; Phase 0 adds it to `b2b_gateway`.
- `planGate` does not exist; the backend's `planEnforcer` covers consumer plans only.
- Per-group fairness in BullMQ appears to be a BullMQ Pro (paid) feature: `TODO(verify)`. The
  plan implements its own per-org round-robin scheduling instead.
- LLM "zero retention" may be an account-level arrangement with the provider rather than a
  request setting: `TODO(verify with vendor docs)`. Nothing in code or docs claims it.

## Consequences

- Every phase adds tests to `npm test` and checks to `npm run health-check`, and is reported
  before the next phase starts.
- Tenant isolation is proven at two layers (Postgres RLS under `b2b_app`, and an application
  guard), and by tests that cover joins, caches, queue jobs and webhooks.
- Nothing in code, docs or UI claims ISO 27001 or SOC 2 compliance; a controls-mapping document
  records what is implemented and what remains.
