# Statement analyser: supported formats and limits

What can be uploaded to `POST /v1/customers/{customerId}/statements` and what the service does with it
(ADR 0014, sections 4 to 9).

## Formats

| Input | How it is read | Notes |
|---|---|---|
| Digital PDF | Text and positions are extracted (pdf.js) inside a sandboxed worker; the table is rebuilt from the text. | Best accuracy. Page images are rendered at upload (first 30 pages) so a reviewer can see the source page next to the rows. |
| Scanned PDF (no text layer) | Each page is rendered and read with a local OCR engine (tesseract.js, local language data, no downloads). | **Lower accuracy, always flagged** (`OCR_LOWER_ACCURACY`), confidence reduced. Digits and punctuation are its weak point; the balance check does most of the verification. Only the first 30 pages are read. Without the local language data the statement goes to manual review (`OCR_UNAVAILABLE`). |
| Password-protected PDF | Send the password in the multipart field `password`. It opens the file in memory during the upload request and is dropped. | Never stored, logged, audited or echoed. A missing or wrong password is refused (`PASSWORD_REQUIRED`, `PASSWORD_INCORRECT`) and nothing is stored. |
| CSV | Delimiter detected (comma, semicolon, tab, pipe); UTF-8 or Windows-1252. | No page image. |
| XLSX | Sheets, shared strings and date-formatted cells are read. Formulas are not evaluated (the stored value, if any, is read as text). | No page image. Macros are not executed. |
| Structured data | `POST /v1/customers/{id}/data` (ingest schema), not this endpoint. | Different pipeline; see `docs/ingest-schema.md`. |

The file type is decided by content (magic bytes), not by the file name or the declared content type;
a declared type that disagrees is refused (`FILE_TYPE_MISMATCH`).

## Banks

Templates exist **only for the five fictional banks of the sandbox generator** (saffron, deccan, konkan,
indus_coop, zenith) plus a generic table-based fallback that handles any layout with a recognisable
header row. There is no template for any real bank, and none has been checked against real statements
(`verifiedAgainstRealSamples: false`). Adding a real bank needs real sample statements, a golden test per
sample and a decision recorded in ADR 0014.

## Fields read

Transaction date, value date, narration, debit, credit, balance, mode (UPI, NEFT, RTGS, IMPS, ATM, POS,
NACH, CHEQUE, BBPS, OTHER) and reference. Dates: DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY, DD/MM/YY, DD-Mon-YYYY,
DD Mon YYYY, YYYY-MM-DD; an impossible date (31/02) is an unreadable row, never a shifted one. Amounts:
Indian or western digit grouping, `Rs.`, `INR` and the rupee sign, brackets and minus for negatives, `Dr` and
`Cr` suffixes (a `Dr` balance means overdrawn). Opening and closing balance rows, repeated page headers
and wrapped narration lines are handled.

## Limits (configurable by the operator; defaults)

| Limit | Default | Setting | When exceeded |
|---|---|---|---|
| File size | 20 MB | `STATEMENT_MAX_FILE_MB` | `413 FILE_TOO_LARGE` (checked on the declared length before the body is read, then on the bytes) |
| PDF pages | 200 | `STATEMENT_MAX_PAGES` | `422 TOO_MANY_PAGES`, before any text is read |
| Transactions | 20,000 | `STATEMENT_MAX_ROWS` | the file is refused as too large to read |
| Parsing time | 60 s per step (the analysis step may take three times that) | `STATEMENT_PARSE_TIMEOUT_MS` | `422 STATEMENT_PARSE_TIMEOUT`; the sandbox worker is terminated |
| Parser memory | 512 MB heap per worker | `STATEMENT_WORKER_MEMORY_MB` | `422 STATEMENT_TOO_COMPLEX`; the worker is terminated |
| Pages rendered or OCR'd | 30 | fixed | later pages are not rendered or OCR'd |
| Retention | 30 days (1 to 365) | `statement_settings.retention_days`, set per organisation | the statement, files, rows, results and reviews are deleted; a deletion record remains |

A refused upload stores nothing. Files that cannot be read end with a clean error code
(`STATEMENT_UNREADABLE`, `STATEMENT_TOO_COMPLEX`, `STATEMENT_PARSE_TIMEOUT`) or in `needs_manual_review`;
the parsing process is isolated from the API (see ADR 0014 and `SECURITY.md` for what that isolation is
and is not).

## Virus scanning

A scanner hook runs before anything is stored. In production a missing or unreachable scanner refuses the
upload (`503 VIRUS_SCANNER_UNAVAILABLE`, fail closed). The ClamAV `clamd` client has been tested against a
stand-in daemon only; see [statement-verification-status.md](statement-verification-status.md).
