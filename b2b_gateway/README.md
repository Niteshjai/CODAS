# AssetMap institution gateway (`b2b_gateway`)

The API service for regulated institutions (lenders, insurers, wealth managers, law firms) that use
AssetMap: multi-tenant organisations, API keys, customer consents, data ingestion, use-case packs
(lending, estate, wealth, insurance), webhooks, metering and billing, an admin console API, and the
security and compliance plumbing around them. The consumer app (`assetmap/`) is a separate product.

- **API reference and guides:** `GET /docs` on a running gateway (generated from the OpenAPI
  document, which is served at `GET /v1/openapi.json`). Sources in `docs/guides/` and `docs/site/`.
- **SDKs and Postman:** `sdk/typescript`, `sdk/python`, `postman/` (generated; not published to
  npm or PyPI yet).
- **Status:** `GET /status` (public, cached) for a status page; `GET /health` for load balancers.
- **Design decisions:** `docs/adr/0001`–`0013`. **Security:** `SECURITY.md`, `docs/compliance/`.
- **Reliability targets and measurements:** `docs/slo.md`, `docs/load-test-results.md`.
- **Bank statement analyser** (ADR 0014): formats and limits `docs/statement-formats.md`, parsing confidence `docs/statement-parsing.md`, integrity signals `docs/statement-integrity.md` (and its eval `docs/statement-integrity-eval.md`), report `docs/statement-report.md`, responsible use `docs/statement-responsible-use.md`, **what is verified and what is not** `docs/statement-verification-status.md`, testing `docs/statement-testing.md`, performance `docs/statement-performance.md`.

## Running it

Needs the backend's Postgres (migrations 041+ applied) and Redis. Copy `.env.example` to `.env`.

```bash
npm install
npm run dev            # all roles in one process, http://localhost:3001 (GATEWAY_PORT)
npm test               # node:test against a local Postgres + Redis
npm run health-check   # critical + advisory checks; exit 1 if a critical one fails
npm run org -- <cmd>   # operator CLI (organisations, keys, limits, plans, console invites); no args lists commands
npm run loadtest       # autocannon load test against a running gateway (local DB only)
```

Separate processes (ADR 0013), so a console or worker problem cannot take down the partner API.
Each role is chosen with `GATEWAY_ROLE` or `--role=<name>` and shares the same `.env`:

```bash
npm run start:api       # /v1, legacy routes, /docs, /status       GATEWAY_PORT (3001)
npm run start:console   # /console                                 CONSOLE_PORT (3002)
npm run start:worker    # job queue, webhooks, deletions; health   WORKER_HEALTH_PORT (3003)
```

Only `api` needs `JWT_SECRET` (legacy routes). The legacy `/b2b/v1` transforms read consumer data
only through the backend's internal API (`src/internal/backendClient.ts`), so `api` and `all` also need
`INTERNAL_SERVICE_SECRET` and `BACKEND_INTERNAL_URL` (or `SERVICE_URL_<NAME>`); `worker` needs them for the
orphan-consent sweep. They never read the backend's tables. Without a `worker` (or the all-in-one process),
assessments, estate reports, webhook deliveries and deletions are not processed.

The admin console pages live in `assetmap/frontend` under `/console` (`npm run test:e2e` there runs
the browser smoke test).

## What is implemented vs what still needs legal, licensing, or vendor verification

This section is deliberately blunt. "Implemented" means in code and covered by tests in this
repository; it does not mean reviewed by a lawyer, approved by a regulator, or certified. AssetMap
does not hold, and nothing here claims, an ISO 27001 certification, a SOC 2 report, or any
regulatory licence.

### Implemented (code and tests in this repository)

| Area | What exists | Where |
|---|---|---|
| Tenancy and isolation | Organisations, environments (sandbox/production), members and five roles; Postgres row-level security forced on every tenant table, enforced for the `b2b_app` role; isolation tests for every feature | ADR 0002, `src/tenancy/` |
| Audit | Append-only, hash-chained audit log per organisation, chain verification, auditor export; a guard that refuses personal identifiers in audit metadata | ADR 0002, 0009, `src/audit/` |
| API access | Hashed API keys with scopes, expiry, rotation, IP allowlists, optional HMAC request signing, rate limits and quotas, idempotency keys | ADR 0003, `src/v1/pipeline.ts` |
| Consent | Pseudonymous customers, consent records with purposes and data scopes, enforcement on every data read, consent receipts (PDF), revocation that triggers deletion | ADR 0004, `src/consent/` |
| Ingestion | AssetMap's own documented ingest schema (`assetmap.ingest.v1`); account numbers and narrations hashed or dropped before storage | `docs/ingest-schema.md`, `src/ingest/` |
| Sandbox | Deterministic synthetic personas; the database refuses real vendors in sandbox and mock vendors in production; vendor-call ledger | ADR 0005, `src/sandbox/` |
| Read API | `/v1` customers, holdings, net worth, cashflow aggregates, insurance gaps; OpenAPI 3.1 generated from the routes; contract test; additive-only versioning with a changelog | ADR 0006 |
| Use-case packs | Lending assessments (score band, reason codes, FOIR, obligations, collateral with haircuts; never approve/reject), estate reports (JSON and PDF), wealth and insurance summaries; fair Postgres job queue; human review and disputes | ADR 0007, `src/packs/` |
| AI narratives | Optional; pseudonymised facts only, output checks for decision language and PII, circuit breaker, per-org token metering, deterministic fallback; **off by default** | ADR 0007, `src/ai/` |
| Webhooks | Per-org endpoints, encrypted secrets, signed payloads with timestamp, retries with backoff, dead letters, delivery log, replay, test events, key-expiry notices, SSRF guard | ADR 0008, `src/webhooks/` |
| Security | AES-256-GCM field encryption with key ids and re-encryption, retention policies, verified erasure with certificates, secret scanning (pre-commit and CI), dependency audit in CI | ADR 0009, `SECURITY.md` |
| Billing | Usage metering in the same transaction as the work, four plans with quotas and overage rules, monthly statements (CSV/PDF), an invoice-draft hook | ADR 0010, `src/billing/` |
| Admin console | Member sign-in (password + TOTP, recovery codes, lockout), sessions with CSRF protection and step-up, role-gated pages, white-label basics; browser smoke test | ADR 0011, `src/console/` |
| Developer experience and reliability | Docs site, Postman collection, TypeScript and Python SDKs with a drift check; public status data; queue backlog checks; load test with documented results; SLO design targets | ADR 0012, `docs/slo.md` |

### Needs legal, licensing, tax, or vendor verification before production use

| Item | Why it is open | What is in the code meanwhile | Who must confirm |
|---|---|---|---|
| AssetMap's role in the Account Aggregator ecosystem (FIU-side technology provider vs. any other role) | The data model assumes the institution is the FIU that receives AA data and pushes it to AssetMap. Whether AssetMap needs any registration, contract with an AA, or RBI-facing arrangement for this is a legal question | Institutions push data; no AA is called by the gateway | Legal counsel; the chosen AA |
| ReBIT FI data format and AA FIU APIs | The FI schema version partners use and the AA's consent / FI-fetch API are not confirmed | Only AssetMap's own ingest format is accepted; the ReBIT adapter and AA source are interfaces with mocks marked `TODO(verify with vendor docs)` (`src/ingest/`) | Vendor documentation and partner contracts |
| Setu or other AA "TSP mode" fetching on an institution's behalf | Not confirmed in writing by any vendor | Not built beyond the interface | Vendor |
| Credit-related outputs | Lending assessments return a score band and reason codes as decision support. Whether any output could be treated as credit information or a credit score under Indian law (e.g. the Credit Information Companies (Regulation) Act, 2005) has not been reviewed | Results never approve or reject; wording avoids decisions; human review flags | Legal counsel |
| DPDP Act, 2023 obligations | Consent, notice, retention, erasure and the processor role are implemented technically but not reviewed against the Act and its rules | Consent records, receipts, retention policies, erasure with certificates; `TODO(verify with counsel)` on the retained records and certificate wording (`src/privacy/erasure.ts`) | Legal counsel |
| Data Processing Agreement | Only an outline exists | `docs/compliance/dpa-outline.md` | Legal counsel |
| Sector rules of each customer type (RBI for lenders, IRDAI for insurers, SEBI for wealth managers, bar rules for law firms) | Outsourcing, IT and data-localisation directions of each regulator may impose contract or audit terms | Nothing sector-specific beyond configurable packs | Legal counsel with each institution |
| GST invoices | SAC code, rate, place-of-supply rules and invoice format are unverified | Statements say they are not tax invoices; the invoice-draft hook is marked `TODO(verify with a chartered accountant)` (`src/billing/invoice.ts`) | Chartered accountant |
| Prices | Plan prices are placeholders | Shown as placeholders in the console and statements | Management |
| LLM provider terms | Zero-data-retention may be an account-level arrangement, and the processing location is outside India and unverified | LLM off by default; pseudonymised inputs only; `TODO(verify with vendor docs and the contract)` (`src/ai/llm.ts`) | Vendor contract; institution's written approval |
| Key management service | No KMS is wired in; keys come from the environment | Envelope-encryption provider interface; `TODO(verify with vendor docs)` for the chosen KMS (e.g. Azure Key Vault) (`src/crypto/`) | Vendor documentation; Ops |
| Data residency | The region of the production database, Redis, backups and gateway compute is not verified from this repository | `docs/compliance/data-residency.md` lists every component and its status | Ops |
| ISO 27001 / SOC 2 | No certification or attestation exists; many organisational controls are gaps | `docs/compliance/controls-mapping.md` lists implemented vs gap | Management; an accredited auditor |
| Penetration test | Not performed | `docs/compliance/pentest-checklist.md` | An independent tester |
| Production deployment of the gateway | CI does not deploy it; the console needs a same-site `/gateway` proxy; email needs an SMTP relay with a verified sending domain | ADR 0011 deployment notes | Ops |
| Owner account recovery | When every owner has lost their authenticator and recovery codes, recovery is an operator action that needs an identity-verification procedure | `npm run org -- console-invite` | Management; Security |
| Availability and latency | `docs/slo.md` lists design targets measured on a developer machine, not commitments | Load test and results; no SLA is offered | Management (before any SLA is written into contracts) |
