# Incident response runbook: institution API

Regulatory timelines below are placeholders to be confirmed with counsel (DPDP Act, 2023 and rules;
CERT-In directions; contractual DPA terms). When in doubt, notify early.

## Severity

| Sev | Examples | Response |
|---|---|---|
| 1 | Cross-tenant data exposure; data key or database credentials exposed; customer data exfiltrated | Immediately, all hands, Institution notified as fast as possible |
| 2 | API key or webhook secret of one org leaked; audit chain broken; sandbox reached a real vendor | Same day |
| 3 | Elevated auth failures, single-org abuse within limits, failing dependency | Next business day |

## Roles
Incident lead (decides, communicates) · Engineer on point (contains, collects evidence) · Scribe
(timeline) · Legal/compliance (notifications). One person may hold several roles; name them in the channel.

## Steps
1. **Detect and declare.** Sources: health checks (`npm run health-check`: `rls_coverage`,
   `tenant_role_confined`, `audit_chain`, `encryption_keys`), `auth.rejected` events, webhook
   auto-disable events, partner reports, the secret scan. Open an incident channel and a timeline.
2. **Preserve evidence before changing anything:** `npm run org -- export-audit <orgId> > audit.ndjson`
   (chain-verified), relevant platform logs, database snapshot if Sev 1.
3. **Contain** (pick what applies):
   - Org compromise or abuse: `npm run org -- suspend <orgId> --operator <you> --reason "..."` (stops API access at once).
   - Leaked API key: `npm run org -- revoke-key <orgId> <keyId> --env ... --operator <you>`; issue a new one.
   - Leaked webhook secret: `POST /v1/webhooks/{id}/rotate-secret` with `overlapHours: 0` (or disable the endpoint).
   - LLM concern: set `B2B_LLM_ENABLED=false` and restart (outputs fall back to templates).
   - Data key exposure: add a new key, make it active, `npm run org -- reencrypt --operator <you>`,
     then remove the old key when `encryption_keys` passes; rotate `B2B_HASH_KEY` only with a
     re-hash plan (it keys lookups and pseudonyms).
   - Database credentials: rotate `b2b_app` (re-run `db/roles/001_create_b2b_app_role.sql` with a new
     password) and the admin password; redeploy.
4. **Assess scope:** which orgs, environments, customers (pseudonymous ids), data categories, time window.
   The audit log answers "who accessed what under which key and consent".
5. **Notify:** affected Institutions (they are the data fiduciaries and decide on notifying data
   principals and the Data Protection Board); CERT-In where a reportable cyber incident occurred
   (timeline per current directions, TODO counsel). Keep copies.
6. **Eradicate and recover:** fix the cause, deploy, verify with tests and health checks, re-enable.
7. **Review within 5 business days:** timeline, root cause, what detection missed, actions with owners.

## Playbooks

### Secret committed to the repository
1. Revoke or rotate the secret at its issuer first (removing it from git does not make it safe).
2. Remove it from the working tree and stop tracking the file; add an ignore rule.
3. Decide on history rewrite with the repository owner (rewrites need all clones to re-sync).
4. Check the issuer's logs for use of the secret since the commit.
5. Confirm `node scripts/secret-scan.mjs --tracked` is clean and the hook is enabled.

Open item: a Kilo Code token was found in `.kilocode/task_history.json` (committed 2026-10-21, pushed to
`origin/main`). Untracked in Phase 8; **revocation by the account owner is pending**.

### Suspected cross-tenant access
Suspend the affected orgs; run the isolation test suite and `rls_coverage`; export both orgs' audit
logs; check `tenant_role_confined`; inspect recent migrations for policy changes. Sev 1.

### Audit chain broken (`audit_chain` / export reports `chainVerified: false`)
Do not "repair" the chain. Export it, identify the broken sequence, compare with database backups to find
what changed and who had owner access. Sev 2 at least.

### Sandbox reached a real vendor
Should be impossible (database-enforced). Check `b2b.vendors` for a mis-registered vendor, review the
migration that registered it, and the vendor's logs. Sev 2.
