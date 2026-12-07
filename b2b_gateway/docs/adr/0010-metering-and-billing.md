# ADR 0010: Metering, plans and billing (Phase 9)

- Status: accepted (2026-12-01)
- Migration: `053_b2b_billing.sql` (rollback in `migrations/rollback/`)

## Meter (`src/billing/meter.ts`, `b2b.usage_daily`)
One counter per org, environment, IST day, meter and dimension:

| Meter | Dimension | Recorded |
|---|---|---|
| `api_calls` / `api_errors` | operationId | after every authenticated response (status < 400 / >= 400), counted in memory and written once a second (and on shutdown) as one upsert per org and environment; never delays or fails the request |
| `assessments` | model id@version | in the transaction that completes the assessment |
| `estate_reports` | methodology | in the transaction that completes the report |
| `llm_tokens` | model | with the LLM usage record (input + output) |
| `vendor_calls` | vendor | with the vendor-call ledger entry; `amount_paise` = the vendor's cost |

After-response work is tracked and finished before the database pools close
(`trackBackground`), the API-call buffer is flushed first (`flushBeforeClose`), and the pools refuse
to re-open once closed, so late metering cannot keep a process alive.

API calls were first metered in one transaction per call. The Phase 11 load test showed that under a
burst those writes queued on the same `usage_daily` row lock and starved requests of pool
connections for seconds (`docs/load-test-results.md`). They are now batched. As a result, usage
figures (`GET /v1/usage`, `/v1/billing/plan`, the console) lag by up to a second, and a crash (not a
graceful stop) can lose at most the last second of API-call counts, which only ever under-counts.
Billable pack, token and vendor usage is still metered in the transaction where it happens.

## Plans (`src/billing/plans.ts`, `b2b.plans`, `b2b.org_plans`)
Four plans: `sandbox` (always used in sandbox; free, hard limits), `pilot` (default in production;
hard limits), `growth` (overage billed), `enterprise` (terms set per org with overrides). **All prices
and allowances seeded by the migration are placeholders** for the commercial team.

A plan sets the per-minute limits and daily quota (`b2b.rate_limit_policies` still overrides them),
monthly allowances (API calls, assessments, estate reports, LLM tokens) and the overage rule:
- `hard_cap`: requests past the allowance get `402 PLAN_LIMIT_REACHED` (API calls through a fourth
  Redis counter per IST month in the rate limiter; assessments and estate reports counted at request
  time, queued ones included); LLM narratives fall back to templates when the token allowance is used.
- `bill`: work continues; the excess is priced on the statement.

Operators: `npm run org -- list-plans | set-plan <org> --env production --plan growth [--overrides
'{...}']`. Overrides may change the fee, limits, allowances and the overage rule.

## Statements (`src/billing/statement.ts`)
`GET /v1/billing/statement?month=YYYY-MM&format=json|csv|pdf` and `GET /v1/billing/plan` (allowances,
month-to-date usage and what remains); any key scope, for the key's own org and environment. Lines:
base fee, API calls, assessments, estate reports and LLM tokens (used, included, billable, unit price,
amount), and third-party data costs at cost. Integer paise, before GST. The current month is
`provisional`. CSV cells that could be read as spreadsheet formulas are neutralised.

## Invoices (`src/billing/invoice.ts`)
A hook, not an invoicing system: `InvoiceGenerator` turns a production statement plus the org's
billing profile (`npm run org -- set-billing-profile`: legal name, GSTIN checked for format and state,
state code) into a draft. The default draft applies CGST+SGST for intra-state and IGST for inter-state
supply, from `B2B_GST_RATE_BPS`, with the SAC code from `B2B_GST_SAC_CODE` and the supplier's details
from the environment. Anything missing is listed (`status: incomplete`) instead of guessed. Every draft
says it is not a tax invoice. TODO(verify with a chartered accountant): SAC code, rate, place-of-supply
rules, e-invoicing applicability, numbering, mandatory fields. `npm run org -- invoice-draft <org>
--month YYYY-MM`. No payment provider is integrated.

## Known gaps
- Statements use the org's current plan: a mid-month plan change is not prorated.
- Invoices are drafts only; issuing, numbering and filing belong to the accounting system.
- The monthly API-call counter lives in Redis (35-day TTL); if Redis loses it mid-month the cap
  restarts from zero for that month (limits fail open by design), while the Postgres meter stays exact.
