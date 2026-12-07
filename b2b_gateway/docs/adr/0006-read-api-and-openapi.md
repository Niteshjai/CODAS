# ADR 0006: /v1 read API, pagination and OpenAPI (Phase 5)

- Status: accepted (2026-12-01)
- No migration.

## Endpoints

All consent-gated reads take `purpose` (required) and `consentId` (optional), run
`requireConsent()`, read only the consented scopes, list the rest under `scopes.omitted`, audit
`data.accessed` in the same transaction, and return `dataFreshness`.

| Endpoint | Key scope | Consent must cover | Notes |
|---|---|---|---|
| `GET /customers/{id}/assets` | `assets:read` | any holding scope | paginated (`data_scope, asset_type, id`) |
| `GET /customers/{id}/networth` | `assets:read` | any holding scope | `completeness.partial` when liabilities or some asset scopes are not consented, or values are missing; self-declared and stale (> 90 days) values flagged |
| `GET /customers/{id}/cashflow` | `cashflow:read` | `transactions` | monthly totals per group, category totals, recurring obligations and income; averages over full months only |
| `GET /customers/{id}/insurance-gaps` | `assets:read` | `insurance` | versioned rule-of-thumb methodology; uses income and liabilities only when consented, and says when it could not |
| `GET /usage` | any | none | live rate-limit/quota counters without counting an extra request, plus stored resource counts |
| `GET /customers`, `GET /customers/{id}/consents` | `consent:write` | none | now paginated |

`requireConsent()` gained `mustCover` (all listed scopes required) for cashflow and insurance gaps.

Analyses are pure functions in `src/insights/` (net worth, cashflow, insurance gaps), unit-tested
apart from the routes. Recurring detection groups transactions by the keyed counterparty hash: at
least 3 occurrences, two thirds within 20% of the median amount, monthly or quarterly spacing, and
not more than 1.5 payments a month (a shop paid often is spending). Counterparties are returned only
as a 16-character opaque `ref`.

## Pagination

Keyset cursors (`src/http/pagination.ts`): opaque base64url of the last row's sort key plus the list
name, so a cursor from one list is rejected by another (`400 INVALID_CURSOR`). Timestamps in keys use
the database's microsecond text form so no row is skipped or repeated. `limit` 1-200, default 50.
Responses: `{ success, data: [...], pagination: { nextCursor, limit } }`; for holdings `data` is the
envelope object and `holdings` the page.

## OpenAPI and response contracts

- Every `/v1` route declares `schema` (operationId, summary, tags, params, querystring, body,
  `response`) and `config.scopes`. `captureRoutes()` records routes as they are registered and
  `GET /v1/openapi.json` (no authentication, `config.public`) builds the OpenAPI 3.1 document from
  them, with shared schemas from `src/v1/schemas.ts` as components.
- Response schemas are also Fastify's serializer: undeclared fields are never sent.
- `contract.test.ts` validates real responses (success and error) for every documented operation
  against the served document with Ajv (2020-12), and fails if an operation is not exercised.

## Deprecation

`config.deprecated: { since, sunset, link }` on a route adds `Deprecation: @<unix>` (RFC 9745),
`Sunset: <HTTP-date>` (RFC 8594) and `Link: <...>; rel="deprecation"`, and marks the operation
deprecated in OpenAPI. Policy in `CHANGELOG.md`.

## Deviations

- `GET /customers` (list) was added; the spec listed only creation.
- `/usage` reports live counters and stored resources; per-endpoint metering and statements are
  Phase 9.
- The insurance-gaps rules (10x annual income + liabilities; Rs 5 lakh health baseline) are
  placeholders to be reviewed with the institutions' advisers; they are versioned so they can change
  without breaking the contract.
