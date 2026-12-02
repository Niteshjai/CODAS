# Consent flow

Your institution is the data fiduciary: you collect the customer's consent and keep the evidence.
AssetMap processes data on your instructions and enforces the consent you report on every request.

```text
Customer        Your backend                  AssetMap gateway                 Webhook receiver
   |                  |                              |                                |
   |-- agree to share>|                              |                                |
   |                  |-- POST /v1/customers ------->|  once per customer             |
   |                  |<-- customer id --------------|                                |
   |                  |-- POST .../consents -------->|  purpose, scopes, dates        |
   |                  |<-- consent id ---------------|                                |
   |                  |-- POST .../data ------------>|  assetmap.ingest.v1 push       |
   |                  |                              |-- data.refreshed ------------->|
   |                  |-- GET .../assets?purpose= -->|  consent checked, scopes cut   |
   |                  |-- POST .../assessments ----->|  async, needs the purpose      |
   |                  |                              |-- assessment.completed ------->|
   |-- withdraw ----->|-- POST /v1/consents/ID/revoke>|  access stops at commit       |
   |                  |                              |-- consent.revoked ------------>|
   |                  |                              |   data deleted by a worker     |
```

## 1. Create the customer

`POST /v1/customers` creates a pseudonymous customer id. An optional `externalRef` (your own CRM id)
makes creation repeatable; it is stored only as a keyed hash. Anything that looks like a personal
identifier (Aadhaar, PAN, mobile, email, a number of nine digits or more) is refused with
`PERSONAL_IDENTIFIER_NOT_ALLOWED`. Never send names or contact details.

## 2. Record the consent

`POST /v1/customers/{customerId}/consents` with:

| Field | Meaning |
|---|---|
| `purpose` | `credit_assessment`, `wealth_advisory`, `estate_planning` or `insurance_advisory` |
| `dataScopes` | one or more of `accounts`, `investments`, `insurance`, `liabilities`, `property`, `transactions` |
| `grantedAt`, `expiresAt` | RFC 3339 with offset; granted not in the future, expiry at most 3650 days later |
| `collectedBy` | `institution_digital`, `institution_assisted` or `account_aggregator` |
| `evidenceRef` | your reference to the evidence you hold (no personal data) |
| `artifactId` | your consent artefact id, for example an Account Aggregator consent handle; unique |

Consent records are immutable. The only change is revocation, which is final. Download the receipt with
`GET /v1/consents/{consentId}/receipt` (PDF, or `?format=json`).

Account Aggregator data in the ReBIT FI format is not accepted yet; the format partners use is
unconfirmed (`TODO(verify with vendor docs)` in `docs/ingest-schema.md`). Convert what you receive to
the documented `assetmap.ingest.v1` format.

## 3. Push data

`POST /v1/customers/{customerId}/data` with the `data:write` scope, naming the consent in `consentId`.
Items outside that consent's scopes are rejected one by one (`OUT_OF_CONSENT_SCOPE`); the rest is
stored. Account numbers and narrations are not stored. The format, limits and rejection codes are in
`docs/ingest-schema.md`.

## 4. Read with a purpose

Every data endpoint takes a required `purpose` (and an optional `consentId`). The gateway checks, in the
database and with the database clock, that a consent for that purpose is active and covers at least
one of the endpoint's data scopes. Otherwise:

- `403 CONSENT_REQUIRED` with `details.reason`: `no_consent`, `revoked`, `scope_not_covered`,
  `not_yet_valid` or `consent_not_found_for_purpose`;
- `403 CONSENT_EXPIRED` with the consent id and `expiredAt`.

When it passes, only consented scopes are returned and the rest are listed under `scopes.omitted`.
Each read is written to the audit log with the key, consent, endpoint and scopes.

## 5. Revocation and expiry

`POST /v1/consents/{consentId}/revoke` stops access at the moment it commits. A deletion request is
queued in the same transaction; a worker then deletes every data scope the customer no longer has a
valid consent for, and results computed under that consent show as `withdrawn`. Expired consents are
handled the same way by a sweep every 15 minutes. You receive a `consent.revoked` webhook. For a full
erasure on a data principal's request use `POST /v1/customers/{customerId}/erasure`, which returns a
certificate you can fetch with `GET /v1/erasure-certificates/{certificateId}`.
