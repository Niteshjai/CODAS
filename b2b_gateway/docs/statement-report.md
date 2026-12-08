# Statement report, results API and statement sets

Decision support for human review. Nothing in this API decides an outcome for a person or a document, and none of it states why a pattern exists. Every result rests on the assumptions listed with it. See ADR 0014 (section 14) for the design.

## What you can call

All endpoints need a consent for the purpose `bank_statement_analysis` covering the data scope `statements`, and an API key with `statements:read` (the set creation needs `statements:write`). Another organisation's or environment's resources answer 404. Pass `consentId` to name a specific consent.

| Operation | Endpoint | Notes |
|---|---|---|
| `getStatement` | `GET /v1/statements/{statementId}` | Status, links to the results below, `applicationDate` |
| `getStatementAnalysis` | `GET /v1/statements/{statementId}/analysis` | Income, obligations, cash flow, data completeness, assumptions |
| `getStatementIntegrity` | `GET /v1/statements/{statementId}/integrity` | Risk signals for human review (`docs/statement-integrity.md`) |
| `getStatementReport` | `GET /v1/statements/{statementId}/report` | The standard report: JSON, or a PDF with `?format=pdf` |
| `listStatementTransactions` | `GET /v1/statements/{statementId}/transactions` | Category, confidence, flags, merchant. Filters: `from`, `to`, `direction`, `category`, `flag`, `needs_review`, `min_amount_paise`, `max_amount_paise`. Cursor pagination |
| `createStatementSet` | `POST /v1/customers/{customerId}/statement-sets` | Body `{ "statement_ids": [..2 to 12..] }`; answers 202 |
| `getStatementSet` | `GET /v1/statement-sets/{statementSetId}` | Status and, once completed, the combined analysis |

A statement that has not been analysed yet answers `409 STATEMENT_NOT_ANALYSED`; poll the statement or wait for the `statement.analysis_completed` webhook. The raw narration of a transaction is returned only if your organisation's `allow_raw_narration` setting is on (default off); otherwise use `merchant` and `category`.

## Application date

Send `application_date` (YYYY-MM-DD, between 2000-01-01 and today) with the upload. It is the reference time for the future-date and cash-deposit-surge signals; without it the upload time is used. The integrity result says which one was used (`reference.kind`).

## The report

Sections: `summary`, `income`, `obligations`, `cashFlow` (monthly series), `integrity`, `parsingQuality`, `assumptions`, `disclaimer`, `freshness`, `methodology`. Items that could not be evaluated are listed with a reason, never silently dropped. The PDF carries the same content, a bar chart of monthly credits and debits and a month-end balance line, and repeats the disclaimer on every page.

The disclaimer, unchanged in JSON and PDF: this report is decision support; it is not a credit decision or a recommendation, and not a statement about the genuineness of the document or the person who supplied it; results require review by a qualified person before they inform any decision.

Parsing quality names rows that could not be read `rowsUnreadable` and `unreadableRows` (code and position only).

## Statement sets

A set combines 2 to 12 analysed statements of one customer (for example several months, or several accounts). Statements of different customers are refused (`422 STATEMENT_SET_MIXED_CUSTOMERS`).

- **De-duplication.** Rows of the same account over overlapping periods are matched on date, direction, amount and balance (and the payment reference when both rows have one); the later copy is dropped. `dedupe` reports counts and the overlaps.
- **Own-account transfers.** Across different accounts, a debit and a credit of the same amount within 2 days are treated as the two legs of one transfer, and left out of income and spending (`ownTransfers.pairs`).
- **Analysis.** The analysis runs again on the merged rows. Balances are not combined across accounts. The members' integrity summaries are aggregated, not recomputed.
- **Deletion.** A set is deleted together with any statement it contains (retention, consent revocation, erasure).

## Webhooks and usage

Events `statement.analysis_completed` and `statement_set.analysis_completed` carry ids, a status and the integrity level only (`docs/webhooks.md`). Usage meters `statements`, `statement_pages` and `statement_ocr_pages` appear in `GET /v1/usage`, `GET /v1/billing/plan` and the monthly statement. A hard-capped plan answers `402 PLAN_LIMIT_REACHED` for an upload past its monthly statement allowance.

## Limits of this release

No bank template has been verified against real statements, and every integrity threshold was set on synthetic statements. Treat the figures as aids for a reviewer.
