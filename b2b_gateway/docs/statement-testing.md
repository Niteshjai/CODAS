# Statement analyser: how it is tested

Run everything with `npm test` (a real local Postgres and Redis are required). Test data is generated
in code; no real statement exists in the repository and none may be added.

## Layers

| Layer | Where | What it proves |
|---|---|---|
| Property-based (fast-check, fixed seed) | `src/statements/properties.test.ts` | A consistent ledger has no balance break; one edited amount is exactly one break at that row with the exact difference; every supported date format round-trips and an impossible date is refused, never shifted; amounts with Indian or western grouping, currency prefixes and `Dr` / `Cr` suffixes parse to the exact paise; non-amounts are refused. |
| Fuzz and hostile files | `src/statements/fuzz.test.ts`, corpus in `src/testing/statementFuzz.ts` | Generated at test time (no binary fixtures): PDFs with JavaScript and launch actions, embedded files, XFA, absurd object and page counts, deep nesting, cycles, invalid cross-reference tables, decompression bombs, truncation; malformed CSV (binary, NUL bytes, huge line, 100,000 columns, too many rows); XLSX zip bombs, 4 million shared strings, formula cells; plus a fixed-seed randomised run. Every case ends in a clean outcome or one of the closed set of error codes inside the time limit, the process survives, and the next job is unaffected. |
| Parser sandbox | `src/statements/parsing.test.ts` | Network, subprocess and environment are unavailable to parsing code; the wall-clock and heap limits stop a runaway worker. |
| Templates | `src/statements/parsing.test.ts` | Each fictional bank layout, the generic fallback, every input kind. |
| Statement flag rules | `src/statements/rules.test.ts` | Each flag, in every fictional layout. |
| Analysis metrics | `src/statements/analysis/engine.test.ts` | Months, salary, other income, obligations, FOIR, balance behaviour, bounces, cash dependency, large and unusual transactions, completeness, determinism. |
| Integrity detectors | `src/statements/integrity/detectors.test.ts`, `eval.test.ts`, `job.test.ts` | Each detector on hand-written input; precision and recall floors on the labelled synthetic set; the stored result. |
| API and contract | `src/statements/api.test.ts`, `statements.test.ts`, `src/v1/contract.test.ts` | Every documented operation conforms to the OpenAPI document. |
| Access matrix | `src/statements/matrix.test.ts` | See below. |
| Reviewer workflow | `src/statements/review/review.test.ts` | Signal outcomes, overrides and recalculation, console roles, wording. |
| Health checks | `src/health/statementChecks.test.ts` | Queue, OCR, retention and encryption checks, including a deliberately damaged statement. |
| Browser | `assetmap/frontend/e2e/console.statements.spec.ts`, `responsive.spec.ts` | The console statement flow and the page layouts from 320 to 1440 px. |

## Coverage matrix: parsers, detectors and metrics

| Unit | Positive | Negative / limit | Notes |
|---|---|---|---|
| Templates saffron, deccan, konkan, indus_coop, zenith | `parsing.test.ts` (CSV, XLSX, PDF per layout) | detection floor, generic fallback | all unverified against real samples |
| Generic fallback | unknown-layout test | no table: confidence 0 | |
| Field parsers (date, amount, mode, direction) | `parsing.test.ts`, `properties.test.ts` | invalid dates and amounts | |
| Detectors (22) | one test each in `detectors.test.ts` | "not evaluated" cases | every detector declares signals, benign causes and severity rule (a test enforces it) |
| Analysis metrics (months, salary, other income, obligations, FOIR, own transfers, balance, bounces, cash, large, unusual, completeness) | `engine.test.ts` | no income, no balances, partial months | |
| Review and overrides | `review.test.ts` | invalid combinations, other tenants, revoked consent | |

## The access matrix (`matrix.test.ts`)

Every statement endpoint, from the OpenAPI document (/v1) and from `src/console/routes/statements.ts`
(console), is listed in the test, and the test fails if a route exists that the matrix does not cover.
Each is attacked with: no credentials (401); another organisation (404); the other environment (404);
unknown ids (404); a customer with no consent, or a consent for another purpose (403); a revoked and an
expired consent (403 or 404, never data); the wrong API scope (403) or console role (403, per role). The
retention test discovers every table that references a statement from the database catalogue and checks
each is empty after the retention sweep, together with sets, page images and the deletion record.
