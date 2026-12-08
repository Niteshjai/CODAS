# AssetMap Institution API changelog

The machine-readable contract is `GET /v1/openapi.json` (OpenAPI 3.1, generated from the code).

## Versioning policy

- The major version is in the path (`/v1`). Within `/v1` changes are **additive only**: new
  endpoints, new optional request fields, new response fields, new enum values in fields documented
  as open (for example `reasonCodes`, `rejections[].code`). Clients must ignore fields they do not
  know.
- Never within `/v1`: removing or renaming a field or endpoint, changing a field's type or meaning,
  making an optional request field required, or tightening validation of existing input.
- Before anything is removed it is deprecated for **at least 6 months**: it is marked `deprecated`
  in the OpenAPI document, and every response carries `Deprecation` (RFC 9745), `Sunset` (RFC 8594)
  and a `Link: <...>; rel="deprecation"` header pointing to migration notes. Removal only happens in
  a new major version (`/v2`), which runs alongside `/v1` until `/v1`'s sunset date.
- Analysis endpoints return a versioned `methodology` where rules apply (for example insurance gaps).
  A rule change publishes a new methodology version; it is listed here.
- `info.version` in the OpenAPI document follows semantic versioning of the contract.

## 1.0.0 (unreleased)

First version of the institution API.

- Operations (outside the `/v1` contract): `GET /status` public status data (components and their
  status, cached 30 s); `job_queue` and `webhook_queue` backlog health checks; `LOG_LEVEL` setting.
  Usage counters for API calls (`GET /v1/usage`, `GET /v1/billing/plan`) are written once a second,
  so they can lag the latest calls by up to a second.
  The gateway can run as separate processes (`GATEWAY_ROLE` = `all` | `api` | `console` | `worker`,
  ADR 0013); the default is unchanged. Shutdown now flushes the usage counters.

- Authentication: API keys (`am_live_` / `am_test_`) with scopes, expiry, rotation, IP allowlists,
  optional HMAC request signing; rate limits and daily quotas with `X-RateLimit-*` / `X-Quota-*`
  headers; `Idempotency-Key` on every POST. `GET /v1/auth/check`.
- Customers and consent: `POST/GET /v1/customers`, `GET /v1/customers/{id}`,
  `POST/GET /v1/customers/{id}/consents`, `GET /v1/consents/{id}`, `POST /v1/consents/{id}/revoke`,
  `GET /v1/consents/{id}/receipt` (PDF or JSON).
- Data in: `POST /v1/customers/{id}/data` (`assetmap.ingest.v1`).
- Customer data (consent-gated, purpose required): `GET /v1/customers/{id}/assets`,
  `/networth`, `/cashflow`, `/insurance-gaps` (methodology `insurance-gaps` 1.0.0).
- Lending decision support (model `lending-support` 1.0.0): `POST /v1/customers/{id}/assessments`
  (async), `GET /v1/assessments/{id}`, `GET /v1/customers/{id}/assessments`,
  `POST /v1/assessments/{id}/feedback`.
- Estate reports (methodology `estate-report` 1.0.0): `POST /v1/customers/{id}/estate-reports`
  (async), `GET /v1/estate-reports/{id}` (JSON or PDF), `POST /v1/estate-reports/{id}/feedback`.
- Wealth summary (methodology `wealth-summary` 1.0.0): `GET /v1/customers/{id}/wealth`.
- Webhooks: `POST/GET /v1/webhooks`, `GET/PATCH/DELETE /v1/webhooks/{id}`,
  `POST /v1/webhooks/{id}/rotate-secret`, `POST /v1/webhooks/{id}/test`,
  `GET /v1/webhook-deliveries` (delivery log; `status=dead` for dead letters),
  `GET /v1/webhook-deliveries/{id}`, `POST /v1/webhook-deliveries/{id}/replay`. Events:
  `assessment.completed`, `estate_report.completed`, `consent.revoked`, `data.refreshed`,
  `key.expiring`, `webhook.test` (schemas in the OpenAPI `webhooks` section).
- Privacy and audit: `POST /v1/customers/{id}/erasure` (verified erasure, certificate),
  `GET /v1/erasure-certificates/{id}` (JSON or PDF), `GET /v1/retention-policy`,
  `GET /v1/audit-events`, `GET /v1/audit-events/export` (NDJSON with chain verification; new key
  scope `audit:read`).
- Billing: `GET /v1/billing/plan` (plan, allowances, month-to-date usage) and
  `GET /v1/billing/statement` (JSON, CSV or PDF). Plan limits past a hard-capped allowance answer
  `402 PLAN_LIMIT_REACHED`.
- Bank statements (Phase 1; ADR 0014): `POST /v1/customers/{id}/statements` (multipart upload of a PDF,
  scanned PDF, password-protected PDF, XLSX or CSV; answers 202, parsed asynchronously) and
  `GET /v1/statements/{id}` (status, period, detected template, balances, parse quality report; its
  `needs_manual_review` status means the parse confidence was below the organisation's threshold).
  New key scopes `statements:write` and `statements:read`, consent purpose `bank_statement_analysis`
  and data scope `statements`. No template has been verified against real bank statements yet.
- Bank statements (Phase 4; ADR 0014, additive): results and report for a statement. New operations
  `GET /v1/statements/{id}/analysis` (`getStatementAnalysis`), `/integrity` (`getStatementIntegrity`),
  `/report` (`getStatementReport`, JSON or PDF with `?format=pdf`) and `/transactions`
  (`listStatementTransactions`, filters and cursor pagination; the raw narration only when the
  organisation allows it), and statement sets: `POST /v1/customers/{id}/statement-sets`
  (`createStatementSet`, 2 to 12 statements of one customer, async) and
  `GET /v1/statement-sets/{id}` (`getStatementSet`: de-duplication of overlapping statements of one account,
  own-account transfer pairing across accounts, combined analysis). The upload accepts an optional
  `application_date` field, the reference of the future-date and cash-surge integrity signals
  (`statement-integrity` 1.1.0). `GET /v1/statements/{id}` gains `applicationDate`, `analysis`, `integrity`
  and `links`. The quality report names unreadable rows `rowsUnreadable` / `unreadableRows` /
  `unreadableRowsTruncated` (warning `ROWS_UNREADABLE`); these replace the Phase 1 names of the same
  counts, which were only in a preview. New webhook events
  `statement.analysis_completed` and `statement_set.analysis_completed` (ids only). New meters
  `statements`, `statement_pages`, `statement_ocr_pages` in `GET /v1/usage`, `GET /v1/billing/plan` and the
  monthly statement, with plan allowances. New error codes `STATEMENT_NOT_ANALYSED`, `STATEMENT_SET_NOT_FOUND`,
  `STATEMENT_SET_MIXED_CUSTOMERS`, `MEMBER_NOT_ANALYSED`. All results are decision support for human
  review, never a decision.
- Bank statements (Phase 5; ADR 0014, additive): reviewer feedback is reflected in the results.
  `GET /v1/statements/{id}/analysis` gains `revision` and `overrideCount` (the analysis revision and
  the number of reviewer overrides it includes); integrity signals gain `signal_key` (stable per
  signal) and `review` (`outcome`, `label`, `reviewed_at`, or null); transactions gain `override`
  (kind and category, or null). No change to the integrity methodology (`statement-integrity` 1.1.0).
  Reviewer notes are never returned. The console API gains statement routes (not in OpenAPI).
- `GET /v1/usage`.
- Sandbox: `GET /v1/sandbox/personas`, `POST /v1/sandbox/reset`.
- Cursor pagination (`?cursor=`, `?limit=` up to 200) on every list.
- Developer tools (not part of the `/v1` contract; they change no endpoint): public docs at
  `GET /docs`, a Postman collection, and TypeScript and Python clients, all generated from the
  OpenAPI document (`npm run dx:generate`; ADR 0012). The clients are not published yet.
