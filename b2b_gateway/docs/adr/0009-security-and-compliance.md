# ADR 0009: Security and compliance foundations (Phase 8)

- Status: accepted (2026-12-01)
- Migration: `052_b2b_retention_erasure.sql` (rollback in `migrations/rollback/`)
- Documents: `SECURITY.md`, `docs/compliance/` (controls mapping, data flow, data residency, DPA
  outline, incident response, pen-test checklist)

## Field encryption: key provider and rotation
- `src/crypto/keyProviders.ts`: `local` (keys in `B2B_DATA_KEYS`) or `envelope` (data keys stored
  wrapped in `B2B_DATA_KEYS_WRAPPED`, unwrapped once at startup through a `KeyUnwrapper`). No KMS
  adapter yet: TODO(verify with vendor docs), Azure Key Vault for an Azure deployment.
- `src/crypto/encryptedColumns.ts` lists every encrypted column and its AAD; a test fails if a
  `*_enc` column is missing from it.
- `npm run org -- reencrypt --operator <you> [--dry-run]` moves every ciphertext to the active key,
  tenant by tenant (`key_rotation_runs` records each run); `npm run org -- key-usage` counts
  ciphertexts per key. The `encryption_keys` platform health check fails if a ciphertext uses a key
  missing from the keyring and warns while a rotation is unfinished.

## Retention (`src/privacy/retention.ts`)
Per org and environment, set by `npm run org -- set-retention` on the institution's instruction,
readable at `GET /v1/retention-policy`:
- `postConsentGraceDays` (0-90): deletion after consent ends waits this long (access stops at once).
- `onConsentEnd`: `delete` or `anonymise`. Anonymise moves holdings and their transactions to the
  org's pool customer (unreachable through the API), clearing institution, last-4 reference, details,
  counterparty hashes and fingerprints. Transactions of accounts still consented are deleted.
- `resultRetentionDays` (30-3650): assessment and estate results are withdrawn after this.
- `webhookLogRetentionDays` (7-365): webhook events, deliveries and attempts are deleted after this.
The 15-minute sweep applies the time-based rules and dispatches deletions that became due.

## Erasure (`src/privacy/erasure.ts`)
`POST /v1/customers/{id}/erasure` (scope `consent:write`, reason required) in one transaction:
revoke consents, delete holdings, transactions, push records, feedback comments and webhook events
about the customer, withdraw results, remove the institution's reference, then verify nothing
remains (any residue rolls everything back). Returns a certificate (actions, checks, what is retained
and why) whose SHA-256 is written into the audit chain (`customer.erased`); `GET
/v1/erasure-certificates/{id}` (JSON or PDF). Retained: consent records, audit events, the erased
customer row, usage records; none hold personal data. TODO(verify with counsel) the retained set
against the DPDP Act, 2023.

## Auditor access (`src/audit/export.ts`)
New key scope `audit:read`. `GET /v1/audit-events` (paginated by sequence, filters) and
`GET /v1/audit-events/export` (NDJSON with a summary line that re-verifies the hash chain over the
range). The chain is per org across both environments, so these cover the whole org; events carry
their environment. Operators: `npm run org -- export-audit <orgId>`.

## Secret scanning and dependency audit
`scripts/secret-scan.mjs` (no dependencies): pre-commit hook in `.githooks/` (`git config
core.hooksPath .githooks`), the `Secret scan` workflow on every push and pull request, allowlist
`.secretscan-allow` with reasons. The gateway CI also runs `npm audit --omit=dev --audit-level=high`;
the first run found a high-severity `zod` advisory, fixed by upgrading to 4.6.7.

The first full scan found a Kilo Code account token committed in `.kilocode/task_history.json`
(2026-10-21, on `origin/main`). The file is now untracked and ignored; the token is still in history
and must be revoked by its owner.

## Deviations
- One migration (052) instead of two.
- No KMS adapter (interface, envelope provider and tests only).
- Audit-log retention and purge is documented as a gap: the log is append-only by design.
