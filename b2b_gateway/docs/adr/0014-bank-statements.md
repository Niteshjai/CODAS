# ADR 0014: Bank statement analysis: uploaded statements and a bounded exception for narrations

- Status: accepted (2026-12-08), Phase 1 (ingestion and parsing). Phases 2 to 4 (classification, analytics, reports) follow and amend this ADR.
- Migration 062 (rollback in `assetmap/backend/src/db/migrations/rollback/`). Builds on ADR 0002 (tenancy and audit), 0004 (consent and deletion), 0007 (LLM), 0009 (retention and erasure) and 0013 (process roles).

## Context

Institutions want to upload a customer's bank statement (PDF, scanned PDF, password-protected PDF, XLSX or CSV) and get structured, analysed transactions back. Until now the gateway stored no account numbers and no narrations ("Never store account numbers or narrations", CLAUDE.md, ADR 0004): the ingest path hashes or drops them. A statement is by definition made of narrations and an account number, so the product cannot exist without a deliberate, bounded exception.

## Decision

### 1. The narration exception (the only one)

Uploaded statements, and what is extracted from them, may be stored under these conditions. Everything else in "never store account numbers or narrations" still holds, in particular for data pushed through `POST /v1/customers/{id}/data`.

- **Encrypted at rest, always.** The file, the extract (text items with positions and fonts, metadata) and the page renders (scanned PDFs) are stored only as AES-256-GCM ciphertext. Each statement has its own random 32-byte data key (DEK), wrapped by the active field key (`encryptField`, AAD `statements.dek:<org>:<env>:<id>`, column `statements.dek_enc`, registered in `ENCRYPTED_COLUMNS`). Blobs are split into 1 MiB chunks, each with its own IV, tag and AAD (`statement:<org>:<env>:<id>:<kind>:<page>:<chunk>`), so a chunk cannot be moved to another statement, kind or position. Key rotation (`npm run org -- reencrypt`) re-wraps only the 32-byte DEK; chunks are not re-encrypted. Narrations and references in `statement_transactions` use `encryptField` per value (`narration_enc`, `reference_enc`).
- **Deleted after the organisation's statement retention** (`statement_settings.retention_days`, 1 to 365, default 30, set by the operator CLI `set-statement-settings`), or earlier when the consent ends (revocation, expiry) or the customer is erased. Deletion removes the statement, its blobs and its rows, and writes one `statement_deletions` row (ids, reason, counts, bytes, time; no content) which outlives the statement and is the evidence of deletion. The same sweep that applies other retention (`sweepRetention`, every 15 minutes) runs it.
- **Account numbers** are stored only as `XX` plus the last four characters (`account_masked`) and a keyed hash (`account_ref_hash`, `keyedHash`, per org and environment). The file hash is keyed too (never a plain SHA-256).
- **Never in logs, errors, audit metadata or webhook payloads:** narrations, account numbers, names, PAN, passwords and file names. Audit metadata carries counters only (the PII guard additionally rejects long numbers, so sizes are in kilobytes). Quality reports carry counts, reason codes and page / row positions, never values. A test scans every b2b row of a test organisation, the captured logs and every response body for these values.
- **Raw narration in API output** only when the organisation setting `allow_raw_narration` is on (default off). This is Phase 4; Phase 1 returns no narrations at all.
- **Wording:** responses and documents never say "fraud confirmed", "fake" or "forged", and there is no approve or reject decision. Integrity findings (later phases) are signals with reason codes for a human.

### 2. Consent

Purpose `bank_statement_analysis`, data scope `statements`. Every statement endpoint calls `requireConsent` (upload: twice, the second time under a lock inside the storing transaction, so a revocation between the checks wins); reads call `auditDataAccess`. A revocation while a job is queued makes the job delete the statement. Consent-revocation deletion (`processDeletionRequest`) and customer erasure (`eraseCustomer`, with a `statements` verification check) delete statements and leave deletion records. API scopes: `statements:write` (upload), `statements:read`.

### 3. Queue: Postgres, not BullMQ

Parsing runs as the job kind `statement_process` on the fair Postgres queue (`b2b.job_queue`, `registerProcessor`), like assessments and estate reports (ADR 0013): per-tenant fairness, retries with backoff, give-up handler marking the statement `failed`, and no Redis dependency for tenant work. The job carries only the statement id. The queue check constraint is widened in 062.

### 4. Upload path

Order, each step refusing before the next runs: API key and scope; customer exists; consent; size limit (also on the declared length, before the body is read, for authenticated requests); file type by magic bytes (PDF, XLSX, CSV by content; a declared name or content type that disagrees is `FILE_TYPE_MISMATCH`); virus scan; page limit; password handling; then one transaction (statement, encrypted blobs, job, audit). A refused upload stores nothing.

- **Multipart and signing/idempotency.** Request signing and `Idempotency-Key` both hash the exact body bytes (`request.rawBody`). The route's content-type parser therefore buffers the multipart body (with a route-level limit of the file limit plus 1 MiB) and `busboy` parses the buffer. `@fastify/multipart` was not used because it consumes the stream itself. A `preParsing` hook authenticates before the body is read. Only routes that declare `config.multipart` accept multipart; every JSON route answers 415.
- **Virus scan hook** (`src/statements/scanner.ts`): `VirusScanner` interface, a ClamAV `clamd` INSTREAM client, and a pass-through used only outside production. In production a missing or unreachable scanner is `503 VIRUS_SCANNER_UNAVAILABLE` (fail closed, nothing stored). `TODO(verify with vendor docs)`: the clamd framing is written from the documentation and tested against a fake daemon, not a real one.
- **Limits:** `STATEMENT_MAX_FILE_MB` (20), `STATEMENT_MAX_PAGES` (200), `STATEMENT_MAX_ROWS` (20000), `STATEMENT_PARSE_TIMEOUT_MS` (60000), `STATEMENT_WORKER_MEMORY_MB` (512).

### 5. Passwords

A password arrives per request in the multipart field `password`. It is used in memory to open the PDF inside the sandbox during the upload request and is dropped: never stored, logged, audited or echoed. Unlock and extraction happen inside the upload request; the extract (text items, metadata, renders for scanned pages) is stored encrypted, and the asynchronous job works from the extract, so the password is never needed after the response. The original (still password-protected) PDF is stored encrypted as received. Missing and wrong passwords are told apart (`PASSWORD_REQUIRED`, `PASSWORD_INCORRECT`, 422) and store nothing.

### 6. Parsing sandbox: honest limits

PDF extraction (`pdfjs-dist`, legacy build, `isEvalSupported: false`, no remote fetching of fonts or CMaps), CSV and XLSX reading, OCR and the table parser run in a `worker_threads` Worker created per job: heap limit, wall-clock limit that terminates the worker, an `env` holding only the temp-directory variables (no keys, URLs or credentials), captured stdout and stderr, and `fetch`, `net`, `dns`, `dgram` and `child_process` replaced by functions that throw `CAPABILITY_DISABLED` (verified by a probe in the tests). **This is not an operating-system sandbox.** A worker thread shares the process and the file system; a memory-safety bug in a native module could escape it. It bounds time, memory and the obvious capabilities, and keeps parsing code away from keys and the database (the worker is never given them). Running it in a container or separate low-privilege process is the next step if the threat model requires it. Only error codes leave the worker. XLSX is read with `fflate` and a small XML reader with zip-bomb limits (the `exceljs` and `xlsx` packages were rejected: audit findings, see the Phase 1 report).

### 7. Templates

One `BankTemplate` per fictional bank style in `src/sandbox/bankStyles.ts` (saffron, deccan, konkan, indus_coop, zenith) plus a generic table fallback. There are deliberately no real-bank templates: real layouts are not invented, and each template carries `// TODO(verify with real sample)`; every quality report states `verifiedAgainstRealSamples: false`. Adding a real bank needs real sample statements, a golden test per sample, and this ADR updated. Detection scores each template; below the minimum score the generic parser runs, and the better of template and generic wins.

### 8. Confidence model and manual review

`confidence` is a weighted mean of four components, renormalised over those that are available: row quality 0.40 (rows accepted of rows that looked like transactions), header match 0.20 (the table header was found and mapped to column roles), balance continuity 0.30 (running balance agrees with amounts, row to row), totals 0.10 (opening, closing and the sum of movements agree). OCR input multiplies by 0.9, or 0.8 when the mean OCR word confidence is below 70, and is labelled `OCR_LOWER_ACCURACY`. No table, or no rows, is 0. Below the organisation's `parse_confidence_threshold` (default 0.8, 0.5 to 1) the statement goes to `needs_manual_review`: the rows are kept for a reviewer, nothing is guessed to reach the threshold, and the threshold never changes the score.

### 9. OCR

`tesseract.js` with local language data only (`@tesseract.js-data/eng`, or `STATEMENT_OCR_LANG_PATH`): no runtime downloads, no cache. If the data is missing the statement goes to manual review with `OCR_UNAVAILABLE`. OCR input is always flagged lower accuracy.

### 10. Pulled forward from Phase 4

`GET /v1/statements/{statementId}` (status, period, detected template, balances, quality report) ships in Phase 1 so that uploads can be polled. It reads through consent and is audited.

### 11. Phase 2 decision (recorded now, applied later)

Transaction classification will be deterministic rules first. An LLM tier is limited to: Claude Haiku suggestions only; per-organisation opt-in (`statement_settings.ai_classification_enabled`, default off, already in 062); production environment only; credits labelled by AI are never treated as verified income without confirmation by a reviewer. All LLM text still goes through `generateNarrative()` / the ADR 0007 controls. ADR 0007 is amended in Phase 2, not here.

## Consequences

- A new class of sensitive data is stored; its safety rests on the envelope encryption, the short retention, the deletion records and the tests that look for plaintext everywhere.
- The deletion record keeps a pseudonymous customer id and counts after erasure; it is listed as retained on erasure certificates.
- Phase 1 has no production-grade scanner or OS-level sandbox in this repository: production must configure `STATEMENT_VIRUS_SCANNER=clamd` or uploads are refused.
