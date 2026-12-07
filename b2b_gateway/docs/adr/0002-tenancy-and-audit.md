# ADR 0002: Tenancy, isolation and the audit log (Phase 1)

- Status: accepted (2026-12-01)
- Migrations: `041_b2b_tenancy.sql`, `042_b2b_audit_log.sql` (rollbacks in `migrations/rollback/`)

## Model

- **Schema `b2b`**, separate from the consumer tables in `public`.
- **`organizations`**: the institution (data fiduciary). Status `pending_review` → `active` ⇄ `suspended`.
  `data_region` is fixed to `india`.
- **`org_environments`**: `sandbox` and `production` per org, created by trigger. Sandbox is on
  immediately (synthetic data only); production is off until AssetMap approves the org and enables it.
- **`org_roles`**: global reference data. owner, admin, developer, analyst, auditor (the last two
  are read-only).
- **`org_members`**: institution staff. Email is encrypted (key-ID'd, bound to the org) and looked up
  by keyed hash. An org always keeps one active owner (trigger).
- **`audit_events` / `audit_chain_heads`**: append-only, hash-chained, one chain per org.

## Rules every later phase follows

1. **Tenant data tables carry `org_id` and `environment`**, and their policy checks both.
   Org-level configuration tables carry `org_id` only; `org_roles` is global.
2. **RLS is ENABLED on every `b2b` table and FORCED on all of them** except the org registry
   (`organizations`, `org_environments`, `audit_chain_heads`), which AssetMap platform operations must
   list as the owner role. The `rls_coverage` health check enforces exactly this, and it is critical.
3. **The gateway serves institutions only through `withTenant(ctx, fn)`** on the `b2b_app` pool. It sets
   `app.org_id` and `app.environment` with `SET LOCAL`, so the tenant ends with the transaction and
   cannot leak to the next user of a pooled connection. With no tenant set, every policy matches
   nothing (fail closed).
4. **Application guard on top of RLS.** Repository queries go through `tenantRows()`, which throws if a
   row from another org or environment is returned.
5. **Least privilege for `b2b_app`.** It can create an org (always `pending_review`), rename it and
   manage members. It cannot change status, region or production enablement, cannot alter or delete
   audit events, and has no access to consumer tables. Those platform operations run on the admin pool
   (`withPlatformTenant`), still scoped to one org, still audited, and are never reachable with an
   institution's credentials.
6. **Caches** use `tenantCache` (keys namespaced `b2b:t:<org>:<env>:<key>`, safe alphabet only).
   **Queue jobs** use `tenantJob(ctx, payload)` and `tenantProcessor(fn)`: the processor's DB client is
   scoped to the job's tenant, and jobs with an invalid tenant, or for a suspended org, fail
   permanently. Webhook isolation tests (Phase 7) build on the same kit.
7. **Suspension is immediate.** `setOrgStatus` overwrites the Redis access entry after the commit;
   readers only fill an empty slot (`SET NX`), so a stale read cannot resurrect `active`. Queued jobs
   of a suspended org stop running, and its tenant cache is cleared.
8. **Audit events** are written in the same transaction as the action. They never contain personal
   identifiers (the PII guard rejects Aadhaar, PAN, long numbers, mobiles, emails and identity-type
   keys; free-text reasons stay in their own column). The `audit_chain` health check verifies the
   newest events of every chain; `npm run org -- verify-audit <org>` verifies a full chain.

## Production steps (platform owner)

1. Apply migrations 041 and 042. 041 creates `b2b_app` without login, so the migration runner needs
   `CREATEROLE`, which the Azure Flexible Server admin has.
2. Run `b2b_gateway/db/roles/001_create_b2b_app_role.sql` with the password from the secrets manager,
   and give the gateway `B2B_APP_DATABASE_URL`, `B2B_DATA_KEYS`, `B2B_DATA_ACTIVE_KEY` and `B2B_HASH_KEY`
   (all from the secrets manager).
3. Run `npm run health-check`: `tenant_db_role` is critical in production.

## Deviations from the plan

- Two migrations (041, 042) instead of three: nothing needed a third.
- Field encryption with key IDs (planned for Phase 8) was pulled forward in its minimal form, because
  member emails needed it. Phase 8 adds the KMS provider and the re-encryption job.
- Member authentication (password, TOTP) arrives with the admin console phase; members are `invited`
  until then.
