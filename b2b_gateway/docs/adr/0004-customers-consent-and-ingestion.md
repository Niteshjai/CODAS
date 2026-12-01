# ADR 0004: Customers, consent and data in (Phase 3)

- Status: accepted (2026-12-01)
- Migrations: `045_b2b_customers_consent.sql`, `046_b2b_customer_data.sql`, `047_b2b_data_deletion.sql`
  (rollbacks in `migrations/rollback/`)

## Roles

The institution is the data fiduciary: it collects consent, holds the evidence, and (for Account
Aggregator data) is the FIU. AssetMap is its technology service provider and processes data on its
instructions. AssetMap records the consent the institution reports and enforces it on every request.

## Customers

`POST /v1/customers` creates an org-scoped random id. An optional `externalRef` (the institution's
own CRM id) makes creation idempotent; it is stored only as a keyed hash (`B2B_HASH_KEY`, scoped to
org and environment). Anything that looks like a personal identifier (Aadhaar, PAN, mobile, email,
9+ digit number) is refused with `PERSONAL_IDENTIFIER_NOT_ALLOWED` and never echoed back.

## Consent records

`POST /v1/customers/:id/consents` with `purpose`, `dataScopes`, `grantedAt`, `expiresAt` (RFC 3339
with offset, at most 3650 days), `collectedBy`, optional `evidenceRef` and `artifactId` (unique per
org and environment; neither may contain personal data).

| Purposes | Data scopes |
|---|---|
| `credit_assessment`, `wealth_advisory`, `estate_planning`, `insurance_advisory` | `accounts`, `investments`, `insurance`, `liabilities`, `property`, `transactions` |

Records are immutable (column grants plus a trigger): the only change is revocation, which is final.
`GET /v1/customers/:id/consents`, `GET /v1/consents/:id`, `POST /v1/consents/:id/revoke` and
`GET /v1/consents/:id/receipt` (PDF; `?format=json` for JSON with a SHA-256 over every field but
`issuedAt`). All of these need the `consent:write` key scope.

## Enforcement (`src/consent/enforcement.ts`)

Every data endpoint takes a `purpose` (and optionally a `consentId`) and checks, in the database with
the database clock and without caching, that a consent for that purpose is active, started, not
revoked and covers at least one of the endpoint's data scopes.

- `403 CONSENT_REQUIRED`, `details.reason` one of `no_consent`, `revoked`, `scope_not_covered`,
  `not_yet_valid`, `consent_not_found_for_purpose` (plus `purpose`, `requiredScopes`).
- `403 CONSENT_EXPIRED` with `consentId` and `expiredAt` when the only consents have expired.

The endpoint then returns only the consented scopes and lists the rest under `scopes.omitted`. Each
read writes a `data.accessed` audit event with the key, consent, endpoint and scopes, in the same
transaction. The first gated read is `GET /v1/customers/:id/assets` (`assets:read`); Phase 5 adds the
others, pagination and OpenAPI.

## Data in (`POST /v1/customers/:id/data`, `data:write`)

The institution pushes data in our documented format, `assetmap.ingest.v1` (`docs/ingest-schema.md`),
naming the consent it relies on. Accounts and transactions outside that consent's scopes are rejected
per item (`OUT_OF_CONSENT_SCOPE`), as are unreadable values; the rest is stored. Bank formats are
messy, so amounts, dates and debit/credit markers are parsed tolerantly.

Not stored, by design: account numbers (keyed hash for de-duplication plus `XX` + last 4),
narrations (used once to classify a transaction and to derive a digit-free counterparty token, kept
only as a keyed hash), unknown detail fields, and the raw payload (SHA-256 only). Re-pushing the same
data does not duplicate transactions.

The consent row is locked (`FOR SHARE`) during a push, so a concurrent revocation waits for the push
to commit and its deletion then covers the pushed data.

Account Aggregator data in the ReBIT FI format is **not** accepted yet: the schema version partners
use is unconfirmed. `src/ingest/sources.ts` holds the `FinancialDataSource` interface for a later
TSP-mode fetch, a deterministic mock (sandbox only), and a `fromReBitFi` stub marked
`TODO(verify with vendor docs)`. A push with `format` other than ours gets `422 FORMAT_NOT_SUPPORTED`.

## Revocation and expiry → deletion

Revocation inserts a `data_deletion_requests` row in the same transaction and queues it on BullMQ
(`b2b-data-deletion`) after the commit; access stops at the commit. The worker deletes every data
scope the customer no longer has any valid consent for (recomputed from current consents, so it is
idempotent and right when consents overlap), records counts and writes `data.deleted` to the audit
log. A sweep every 15 minutes turns expired consents into requests (`consent.expired`) and re-queues
requests still queued after 2 minutes, so a Redis outage delays a deletion but never loses it.
Deletion runs for suspended orgs too. Retention choices (anonymise instead of delete, grace
periods) and deletion certificates are Phase 8.

## Deviations from the plan

- Migrations 045–047 (the plan said 046–048).
- New key scope `data:write` for the push endpoint (migration 046 widens the constraint).
- `GET /v1/customers/:id/assets` arrives now, unpaginated (up to 1,000 holdings), as the first
  consent-gated read; Phase 5 completes the read API.
- Revocation always deletes; per-org retention policies come in Phase 8.
- Fixed in passing: the 041–043 rollbacks exported forced-RLS tables as the table owner outside a
  transaction. For an owner that is not a superuser (typical for managed Postgres) that export is
  empty, and the tables were then dropped. All rollbacks now export and drop in one transaction with
  `NO FORCE ROW LEVEL SECURITY` and `row_security = off`.
