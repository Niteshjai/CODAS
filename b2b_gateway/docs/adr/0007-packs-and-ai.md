# ADR 0007: Use-case packs, AI layer and fair job queue (Phase 6)

- Status: accepted (2026-12-01)
- Migrations: `049_b2b_packs.sql`, `050_b2b_llm_usage.sql` (rollbacks in `migrations/rollback/`)

## Packs (`src/packs/`)

Pure, versioned functions over consented data; each result carries the model or methodology id
and version that produced it.

| Pack | Endpoint | Key scope | Consent purpose | Output |
|---|---|---|---|---|
| Lending (`lending-support` 1.0.0) | `POST /customers/{id}/assessments` (async), `GET /assessments/{id}`, `GET /customers/{id}/assessments` | `score:read` | `credit_assessment` | score 0-100 and band A-E (or `insufficient_data`), component points, reason codes and their plain-language text, FOIR, declared and detected obligations, collateral after LTV haircuts, liquidity, data-quality flags, human-review flag |
| Estate (`estate-report` 1.0.0) | `POST /customers/{id}/estate-reports` (async), `GET /estate-reports/{id}` (JSON or `?format=pdf`) | `estate:read` | `estate_planning` | inventory, liabilities, nominee gaps, probable unclaimed assets as leads (rule, confidence, "lead, not proof"), property marked unverified |
| Wealth (`wealth-summary` 1.0.0) | `GET /customers/{id}/wealth` | `assets:read` | caller's | allocation by asset class, largest holdings, concentration, liquidity and nominee flags |
| Insurance (`insurance-gaps` 1.0.0) | `GET /customers/{id}/insurance-gaps` (Phase 5) | `assets:read` | caller's | coverage and nominee gaps |

Lending is decision support only: the output never contains approve/reject (tested, including the
narrative). Rules worth noting:
- FOIR = (existing EMIs + proposed EMI) / average monthly income over full months. Existing EMIs
  are the larger of declared (liabilities' `emiAmount`, plus 5% of card balances as a notional
  obligation) and detected (recurring EMI and mandate debits), never their sum. Rent is not in FOIR.
- Without consented transactions, or with fewer than 3 full months or no income, there is no score
  (`insufficient_data`). Components that cannot be assessed (no amount requested: no collateral
  score) are left out and the score is normalised over the rest.
- LTV haircuts are illustrative defaults by asset type (deposits 90% ... land 40%), halved for
  self-declared values; EPF, PPF, NPS, transaction accounts and AIFs are never collateral.
- Human review is flagged for `insufficient_data`, bands D/E, overdue credit, a thin file,
  missing transactions or liabilities, and any dispute.

All thresholds are placeholders to be calibrated with each institution's credit policy; any
change is a new model version.

Results are field-encrypted (`result_enc`), with band, score and reason codes in clear columns. A
result is shown as `withdrawn` as soon as its consent ends, and the deletion job then deletes it.
Queued work whose consent ended is cancelled, never computed.

`POST /assessments/{id}/feedback` and `POST /estate-reports/{id}/feedback`: feedback or a dispute
with a reason code and an optional comment (refused if it looks like personal data; stored
encrypted). A dispute flags the result for human review and is audited.

## AI layer (`src/ai/llm.ts`)

The LLM only writes the plain-language `narrative` of a result that deterministic code already
computed; it never changes a score or band. Guard rails:
- Input is a small object of aggregated facts with amounts rounded to lakh/crore text; it is
  checked with the PII guard and nothing is sent if anything looks like an identifier.
- Provider: the Anthropic API via the official SDK (`@anthropic-ai/sdk`, same version as
  `agent-worker`), model `B2B_LLM_MODEL` (default `claude-opus-5-5`), only when
  `B2B_LLM_ENABLED=true` and `B2B_ANTHROPIC_API_KEY` is set. Off by default: production then uses
  the templates. Sandbox always uses the deterministic `mock_llm`; the vendor ledger refuses the real
  provider in sandbox at the database level.
- Circuit breaker (5 failures, 30 s cool-down) and timeout (`B2B_LLM_TIMEOUT_MS`).
- Output is rejected (template used) if it contains decision language, anything like an
  identifier, or is too short or long.
- `b2b.llm_usage` meters every call per org: feature, provider, model, prompt version, tokens,
  outcome, latency. No prompt or response is stored or logged.
- Every narrative states its source (`llm` with model and prompt version, or `template`); results
  also state their input completeness (`inputs`).
- Zero data retention with the provider is a contract arrangement, not a request parameter:
  TODO(verify with vendor docs and the contract) before enabling the LLM in production.

## Amendment (bank statements, ADR 0014 section 12): the one non-narrative LLM use

`generateNarrative()` stays the only path for LLM **text**. Bank statement classification is a labelling task, not narrative, and is the single exception: Claude Haiku may suggest a category for transaction rows the rules could not settle. It goes through the backend's classifier (`POST /internal/spend/classify`), not through `src/ai/llm.ts`, so the guard rails are restated here:
- Per-organisation opt-in (`statement_settings.ai_classification_enabled`, default off) and production only; the sandbox never requests it.
- `beginVendorCall` for vendor `anthropic` first (the vendor ledger), the `B2B_LLM_ENABLED` switch, the `anthropic` circuit breaker and the per-organisation token allowance must all allow it; otherwise the rule labels stand.
- Only rows below the acceptance confidence are sent, masked (VPAs, e-mails, phones, PANs, long numbers, names), with an amount band, mode and date; no customer, organisation or statement identifier.
- The answer is constrained to the category list; it only labels. It never decides a result, and an AI-labelled credit is never verified income (shown as an unverified candidate).
- Tokens are metered per organisation in `b2b.llm_usage` (feature `statement_classify`) and as `llm_tokens`; no prompt or response is stored or logged.
- Zero data retention: TODO(verify with vendor docs and the contract), as above.

## Fair job queue (`src/packs/jobs.ts`, `b2b.claim_next_job`)

Open-source BullMQ has no per-tenant fairness (that is a paid BullMQ Pro feature), so pack jobs use
a Postgres queue. `claim_next_job()` (SECURITY DEFINER; `job_queue` and `job_org_cursor` are
unforced registry tables) takes the oldest ready job of the organisation served least recently and
skips organisations already running `B2B_JOB_PER_ORG_LIMIT` jobs. The job is inserted in the same
transaction as its resource. Failures retry with exponential backoff (30 s, 60 s, ...) up to 3
attempts, then the resource is marked failed. Jobs running longer than 15 minutes are presumed lost
and re-queued. Jobs of suspended organisations wait 15 minutes at a time until reinstatement. The
gateway runs `B2B_JOB_CONCURRENCY` claim loops.

Circuit breakers and timeouts (`src/reliability/circuitBreaker.ts`) wrap the LLM today and are
meant for AA, KYC and land-record vendors when those are integrated.

## Fixed in passing

- `b2b.vendors` (048) forced RLS with only a read policy, so a non-superuser owner could not register
  vendors. 050 makes it an unforced registry (`b2b_app` still only has SELECT). Found by the
  non-superuser replay.

## Deviations

- Migrations 049–050 (as planned, numbering aligned again).
- Fair scheduling in Postgres instead of BullMQ (above).
- Added `GET /customers/{id}/assessments`, `GET /estate-reports/{id}`, the two feedback endpoints
  and `GET /customers/{id}/wealth`; the spec named only the request endpoints.
- Webhooks for `assessment.completed` and `estate_report.completed` arrive with Phase 7.
