# Statement integrity signals

Phase 3 of the bank statement analyzer (ADR 0014, section 13). After a statement is parsed and analysed, the gateway runs a set of independent detectors over it and stores their result next to the analysis. **The output is risk signals for human review. It is not a conclusion about the document or the person, and nothing in it is a decision.** Every signal says what is inconsistent, shows the evidence, and lists innocent causes that produce the same pattern.

Methodology: `statement-integrity@1.1.0` (`src/statements/integrity/methodology.ts`). Every threshold is part of that version; changing one is a new version, and every stored result records the version that produced it. The result is read with `GET /v1/statements/{statementId}/integrity` and summarised in the report (`docs/statement-report.md`).

## What a signal contains

| Field | Meaning |
|---|---|
| `signal_code` | A stable code, listed below. |
| `severity` | `low`, `medium` or `high`, by the rule documented under each signal. |
| `evidence` | Row ids, dates, amounts (in paise), page numbers, positions, counts, font ids and sizes, short hashes. **Never** a narration, a name, an account number, a PAN or a reference. The runner refuses a signal whose evidence holds a string that is not a single token. |
| `explanation` | Plain language: what is inconsistent. It does not say why. |
| `possible_benign_causes` | A list of innocent explanations. Read it before acting on a signal. |
| `detector`, `detector_version` | Which detector raised it. |

## The summary

`integrity_summary` carries `overall_level`, counts by severity, the top five signals, a "what to check manually" list (one line per distinct signal code, taken from the signal's check text), and how many detectors were evaluated.

`overall_level` follows one rule:

- any `high` signal: `review_strongly_suggested`;
- otherwise any `medium` signal, or three or more `low` signals: `review_suggested`;
- otherwise `clear`.

`clear` means no signal reached the threshold. **It is not a statement that the document is genuine**: detectors that were not evaluated, and irregularities no detector looks for, are not covered. Check `detectors_not_evaluated` and `limited_coverage` (true when fewer than half of the detectors could run).

## Detectors that cannot run

A detector that cannot run for an input returns "not evaluated" with a reason code, and is listed in `detector_runs`. A detector that fails (an unexpected error) is recorded the same way with the reason `DETECTOR_ERROR` and nothing else (an error message could quote a value); a failing detector never fails the job.

| Reason | Meaning |
|---|---|
| `NOT_A_PDF` | The input is a CSV or an XLSX file: every PDF detector is skipped. |
| `NO_TEXT_LAYER` | A scanned (OCR'd) PDF has no text items: no font, overlap, margin or image checks. Metadata and structure checks still run. |
| `STRUCTURE_UNAVAILABLE` | The stored original could not be read for the structure counts. |
| `IMAGE_INFO_UNAVAILABLE` | The extract was stored before Phase 3 and carries no per-page image information. |
| `TOO_FEW_BALANCES`, `TOO_FEW_ROWS`, `TOO_FEW_CREDITS`, `TOO_FEW_TABLE_ITEMS`, `TOO_FEW_TABLE_PAGES`, `TOO_FEW_PAGES`, `TOO_FEW_ROWS_PER_MODE`, `TOO_FEW_EARLIER_WEEKS` | Not enough data to compare. |
| `BALANCES_NOT_AVAILABLE`, `NO_ROWS`, `NO_CREDITS_ABOVE_MINIMUM`, `NO_COUNTERPARTIES`, `NO_DATES_IN_METADATA`, `SINGLE_PAGE` | Nothing to compare against. |
| `ANALYSIS_UNAVAILABLE`, `NO_SALARY_DETECTED`, `SALARY_PAYER_SEEN_IN_TOO_FEW_MONTHS` | The salary check needs the Phase 2 salary detection. |
| `NARRATION_SHAPES_UNAVAILABLE` | Narration shapes could not be computed. |
| `PERIOD_TOO_SHORT`, `WINDOW_NOT_COVERED` | The statement is too short for the window dressing check, or does not reach the 30 days before the upload time. |
| `TOO_MANY_ITEMS` | A page has more text items than the overlap check examines. |
| `EVIDENCE_NOT_CLEAN`, `DETECTOR_ERROR` | A detector's output was refused by the evidence rule, or the detector failed. |

## Reference time: the application date, else the upload time

"Future" dates and the cash-deposit window are measured against a **reference time**. When the upload carried an `application_date` (YYYY-MM-DD, methodology 1.1.0) that date is the reference; otherwise it is the statement's **upload time**. The result states which one was used (`reference.kind`: `application_date` or `upload_time`), and so does the evidence of the two signals (`reference_kind`). A statement uploaded long after it was generated will show a window that is not the time of any application unless the application date is sent.

## Holidays

Only what can be verified offline is checked: cheque credits dated on a Sunday, or on the 2nd or 4th Saturday of a month. Any other holiday list is an input of the run (`extraHolidays`) and **starts empty**: no holiday calendar is shipped.

## Bank-specific expectations

Bank-specific expectations (the producer string a statement engine writes, the narration format of each mode) exist **only for the five fictional sandbox banks** (`src/statements/integrity/expectations.ts`). A statement of any other bank is never flagged for a mismatch with a template; for narration formats the detector compares the statement with itself. The list of consumer editors and online editing tools is a heuristic. Every list and threshold is marked `TODO(verify with real sample)`: none was checked against real statements, and real samples will require tuning and a new methodology version.

## Limits that apply to every signal

- The detectors work on what was extracted from the file. A parsing error looks like an inconsistency; the quality report and the parse confidence say how far the extraction can be trusted.
- PDF metadata can be absent, normalised or rewritten legitimately by download portals, viewers and privacy tools. Absent metadata is at most `low`.
- Structure markers (`%%EOF`, `startxref`, `/Prev`) show that a file was saved again after it was created. Digital signatures and timestamps do the same, legitimately.
- The classification that several detectors rely on (salary, cash deposits, own-account transfers, recurring items) comes from the Phase 2 classifier and rules, and inherits their errors.
- The detectors look for patterns they were written for. Absence of a signal is not evidence of absence of a problem.
- Evaluation on the labelled synthetic set is in `docs/statement-integrity-eval.md`. **Results on synthetic data do not predict real-world performance.**

## Reviewer outcomes and signal keys (Phase 5)

Each signal instance has a stable `signal_key`: sha256 of the detector, the code and the sorted evidence row ids (or the canonical evidence JSON), truncated to 32 hex characters, with an ordinal suffix if two signals collide. It is derived when the result is read, so the stored result and the methodology version (1.1.0) do not change. Reviewers record an outcome per signal in the console: "Reviewed: benign", "Reviewed: concern" or "Escalated", with an optional note (field-encrypted, never in audit metadata). The history is append-only; the latest outcome counts. /v1 integrity signals carry `signal_key` and `review`.

When a reviewer overrides a row's classification the analysis and integrity are recomputed with the same detectors and thresholds, the analysis gets a new revision, and the signals that no longer apply become inactive in the signal index. A signal's evidence rows are highlighted on the source page in the console (digital PDFs only; CSV and XLSX show the table).

### Observed review outcomes, not accuracy

The console page "Detector review" (`GET /console/statements/review-stats`) counts, per detector, signal code and month, how an organisation's reviewers resolved the signals. These are **observed review outcomes**. A "benign" outcome is a reviewer's judgement, not ground truth, reviewers see signals selectively, and unreviewed signals are shown separately; the shares are therefore not detector accuracy, precision or a false-positive rate. They are useful for noticing a detector that mostly produces innocent explanations for this organisation. Only statements still held (retention, default 30 days) are counted because the index is deleted with its statement.

## Storage and deletion

The result is stored in `b2b.statement_integrity` (migration 064): the whole result gzip-compressed then field-encrypted (`result_enc`, bound to the organisation, environment and result id), and clear columns for the overall level, the counts by severity and the methodology version. Row-level security is enabled and forced. The result is deleted with its statement by every deletion path (retention, consent revocation, customer erasure) through a cascading foreign key. For PDFs the job decrypts the stored original in memory to count the structure markers, keeps only the counts, and never logs bytes.

# Signal reference

Every signal code, grouped by detector.

## PDF-level detectors

### `pdf_producer` (version 1.0.0)

**What it looks at.** The Producer / Creator metadata names a consumer editor or an online editing tool, or differs from what a fictional template's statement engine writes, or is absent.

**Evaluated when.** A PDF (digital or scanned).

#### `PDF_PRODUCER_CONSUMER_EDITOR`

*The file's producer metadata names a consumer editor or an online editing tool.*

- **Severity:** medium; high when the file's producer also differs from what the (fictional) template expects.
- **What to check:** Ask for the statement directly from the bank (or download it from the bank's own channel) and compare.
- **Possible benign causes:**
  - The customer printed or saved the statement to PDF from a word processor or a browser.
  - The document was merged, compressed or split by a tool for convenience.
  - The producer list is a heuristic and includes tools also used legitimately.

#### `PDF_PRODUCER_UNEXPECTED`

*The producer metadata differs from what this bank template's statements carry.*

- **Severity:** medium.
- **What to check:** Compare with a statement the bank produced for another customer, if available.
- **Possible benign causes:**
  - The bank changed its statement software.
  - Metadata can be normalised or replaced by a download portal.
  - Only fictional sandbox templates have an expectation; a real bank is never flagged for this.

#### `PDF_METADATA_MISSING`

*The file carries no producer or creator metadata.*

- **Severity:** low (never higher: metadata can be absent or normalised legitimately).
- **What to check:** Nothing specific: absent metadata is weak evidence; consider the other signals.
- **Possible benign causes:**
  - Metadata can legitimately be absent or stripped by a download portal or a privacy tool.

### `pdf_dates` (version 1.0.0)

**What it looks at.** Creation and modification dates far apart or inverted, or a creation date before the statement period ended.

**Evaluated when.** A PDF with a creation or a modification date.

#### `PDF_MODIFIED_AFTER_CREATION`

*The file was modified long after it was created.*

- **Severity:** low from 1 day, medium from 7 days.
- **What to check:** Compare the modification date with when the statement was issued and downloaded.
- **Possible benign causes:**
  - The bank re-signed or re-stamped the statement.
  - A download portal or a viewer re-saved the file.

#### `PDF_DATES_INVERTED`

*The modification date is earlier than the creation date.*

- **Severity:** medium.
- **What to check:** Compare both dates with the statement period.
- **Possible benign causes:**
  - Clock or time-zone differences between systems.

#### `PDF_CREATED_BEFORE_PERIOD_END`

*The file was created before the statement period ended.*

- **Severity:** medium.
- **What to check:** Compare the creation date with the end of the period: a statement cannot cover days that had not happened.
- **Possible benign causes:**
  - A time-zone offset of a day or less.
  - A template file re-used by the bank's system.

### `pdf_incremental_save` (version 1.0.0)

**What it looks at.** Counts of %%EOF, startxref and /Prev in the file: more than one means it was saved again after being created.

**Evaluated when.** The structure counts of a PDF (computed from the stored original in the job; they are plaintext even in a password-protected PDF).

#### `PDF_INCREMENTAL_UPDATE`

*The PDF contains appended revisions.*

- **Severity:** medium for 1 appended revision, high for 3 or more.
- **What to check:** Ask for the statement directly from the bank; compare the text of the file with the bank's copy.
- **Possible benign causes:**
  - A digital signature or a timestamp was added after creation (very common for bank statements).
  - A viewer or a portal saved form fields or annotations.
  - A linearized ("fast web view") file is accounted for, but other optimisers may add sections.

### `pdf_table_fonts` (version 1.0.0)

**What it looks at.** Within the transaction rows (lines with a date), a font or a font size used by only a few items.

**Evaluated when.** A digital PDF with at least 30 text items in transaction rows.

#### `PDF_TABLE_FONT_MIXED`

*A few items in the transaction table use a different font.*

- **Severity:** high when an amount-like item is affected, otherwise low.
- **What to check:** Look at the cells named in the evidence (page and position) on the source document: do they look like their neighbours?
- **Possible benign causes:**
  - A bank may print a flagged or highlighted entry in another font.
  - A fallback font for a special character.

#### `PDF_TABLE_FONT_SIZE_VARIES`

*A few items in the transaction table have a different font size.*

- **Severity:** medium when an amount-like item is affected, otherwise low.
- **What to check:** Look at the cells named in the evidence on the source document.
- **Possible benign causes:**
  - Small print for a footnote marker or a continuation line.

### `pdf_text_overlap` (version 1.0.0)

**What it looks at.** Text items whose bounding boxes substantially cover each other (different text drawn over text).

**Evaluated when.** A digital PDF with a text layer.

#### `PDF_TEXT_OVERLAP`

*Text is drawn over other text.*

- **Severity:** high when both items look like amounts, otherwise medium.
- **What to check:** Look at the positions named in the evidence on the source document: is something printed over something else?
- **Possible benign causes:**
  - Stamps, watermarks and page numbers can overlap text.
  - Some generators draw bold text by printing it twice (identical text is ignored here).
  - Rotated or tightly kerned text can have overlapping boxes.

### `pdf_page_size` (version 1.0.0)

**What it looks at.** A page whose size differs from the other pages.

**Evaluated when.** A PDF with at least 2 pages.

#### `PDF_PAGE_SIZE_DIFFERS`

*A page has a different size from the others.*

- **Severity:** medium.
- **What to check:** Look at the pages named in the evidence: were they added from another document?
- **Possible benign causes:**
  - A cover or a notice page in another size.
  - Pages assembled from several systems.

### `pdf_page_margins` (version 1.0.0)

**What it looks at.** A page whose table starts or ends at a different horizontal position from the other pages.

**Evaluated when.** A digital PDF with transaction rows on at least 3 pages.

#### `PDF_PAGE_MARGIN_DIFFERS`

*The table of one page sits at a different position from the other pages.*

- **Severity:** low from 6 points of difference, medium from 15.
- **What to check:** Look at the pages named in the evidence: was the page replaced or re-typeset?
- **Possible benign causes:**
  - A last page with a short table can end at a different position.
  - The page was scaled when it was printed to PDF.

### `pdf_page_images` (version 1.0.0)

**What it looks at.** A page after the first that holds embedded images while the others hold none, or the reverse.

**Evaluated when.** A digital PDF of at least 3 pages whose extract carries per-page image information (added in Phase 3; older extracts make this not evaluated).

#### `PDF_PAGE_IMAGES_DIFFER`

*An embedded image appears on some pages and not on others.*

- **Severity:** medium.
- **What to check:** Look at the pages named in the evidence: is the image part of the bank's layout, or was something pasted in?
- **Possible benign causes:**
  - A logo, a QR code or a signature image printed on some pages only.
  - The first page is excluded because letterheads are common there.

## Data-level detectors

### `balance_continuity` (version 1.0.0)

**What it looks at.** Previous balance + credit - debit must equal the next balance, row by row.

**Evaluated when.** At least 3 pairs of consecutive rows that both print a balance.

#### `BALANCE_CONTINUITY_BREAK`

*The running balance does not follow from the amounts.*

- **Severity:** medium for 1 to 2 breaks, high for 3 or more.
- **What to check:** Compare the balance of the first affected row with the previous balance and the row's own amount, on the source document.
- **Possible benign causes:**
  - The export or the parser read an amount or a balance wrongly (check the row on the source page).
  - Two rows of the same day are listed in a different order than the bank applied them.
  - A row (a fee, a reversal) is missing from this file but present at the bank.

### `balance_reconciliation` (version 1.0.0)

**What it looks at.** Opening balance plus the sum of credits minus the sum of debits must equal the closing balance.

**Evaluated when.** An opening and a closing balance, and at least one row.

#### `TOTALS_MISMATCH`

*Opening balance and movements do not add up to the closing balance.*

- **Severity:** medium below 1000000 paise of difference, high at or above.
- **What to check:** Check the opening and closing balances and whether every page of the period is present.
- **Possible benign causes:**
  - A page or a block of rows is missing from the file.
  - The opening or closing balance was read from a different place than the bank intended (for example a line that is not a balance).
  - Rows the parser could not read were not counted.

### `date_order` (version 1.0.0)

**What it looks at.** Transaction dates must not go backwards from one row to the next.

**Evaluated when.** At least 2 rows.

#### `DATE_ORDER_VIOLATION`

*Rows are not in date order.*

- **Severity:** low for 1 row, medium up to 4 rows, high above.
- **What to check:** Look at the rows named in the evidence and the rows around them on the source document.
- **Possible benign causes:**
  - The bank lists rows by posting order while the transaction date can be earlier.
  - Several statements were joined in one file.

### `date_validity` (version 1.0.0)

**What it looks at.** Dates later than the upload time, dates that do not exist, dates outside the stated period.

**Evaluated when.** At least 1 row or 1 unreadable row.

#### `DATE_AFTER_UPLOAD`

*A transaction is dated after the statement was uploaded.*

- **Severity:** medium for 1 to 2 rows, high for 3 or more.
- **What to check:** Check the dates of the rows named in the evidence against the upload time and the period.
- **Possible benign causes:**
  - A date was read in the wrong format (day and month swapped).
  - The upload clock or the statement's date is wrong by a day.
  - A scheduled, future-dated entry the bank prints.

#### `DATE_IMPOSSIBLE`

*A row has a date that does not exist or is out of range.*

- **Severity:** medium.
- **What to check:** Check the rows at the positions named in the evidence on the source document.
- **Possible benign causes:**
  - The date text was damaged by the export or by text extraction.
  - A two-digit year was read in the wrong century.

#### `DATE_OUTSIDE_PERIOD`

*Transactions are dated outside the stated statement period.*

- **Severity:** low.
- **What to check:** Compare the stated period with the dates of the rows named in the evidence.
- **Possible benign causes:**
  - The statement lists back-valued or carried-forward entries.
  - The period was read from a header that states a different range.

### `cheque_clearing_day` (version 1.0.0)

**What it looks at.** Cheque credits dated on a Sunday, on the 2nd or 4th Saturday, or on a configured non-banking day.

**Evaluated when.** At least 1 row. Only what can be verified offline is checked: any other holiday list is an input that starts empty.

#### `CHEQUE_CLEARING_NON_BANKING_DAY`

*A cheque is shown as credited on a day banks do not normally clear cheques.*

- **Severity:** medium for 1 to 2 rows, high above.
- **What to check:** Check the date of the cheque credit against the bank's own record of that day.
- **Possible benign causes:**
  - The bank dates the entry by value date or by the next business day.
  - A special clearing arrangement or an in-house cheque.
  - The date was read wrongly.

### `duplicate_rows` (version 1.0.0)

**What it looks at.** Runs of rows repeated later in the statement, rows identical even in their balance, and near-duplicates.

**Evaluated when.** At least 2 rows.

#### `DUPLICATE_ROW_RUN`

*A run of consecutive rows appears twice.*

- **Severity:** medium for 5 to 9 rows, high for 10 or more.
- **What to check:** Compare the two runs named in the evidence on the source document: a page may have been repeated.
- **Possible benign causes:**
  - Genuinely repeated standing transactions (rare for runs of this length).
  - The same page was exported twice by the bank's tool.

#### `DUPLICATE_ROW_EXACT`

*Rows are identical, including the balance after the transaction.*

- **Severity:** medium for 1 to 2 groups, high above.
- **What to check:** Look at the rows named in the evidence: a repeated balance with a non-zero amount cannot both be genuine.
- **Possible benign causes:**
  - The parser read one row twice (a row split across a page break).

#### `NEAR_DUPLICATE_ROWS`

*Several transactions repeat the same date, direction, amount and counterparty.*

- **Severity:** low.
- **What to check:** Check whether each repetition is a separate real transaction.
- **Possible benign causes:**
  - Repeated purchases at the same place on the same day (fares, cash withdrawals).
  - Instalment or standing payments split into equal parts.

### `period_gaps` (version 1.0.0)

**What it looks at.** Long gaps between transactions, a period that starts or ends away from the rows, a balance that jumps between pages, pages without rows in the middle.

**Evaluated when.** At least 3 rows. Page checks need a PDF.

#### `TRANSACTION_GAP`

*A long stretch of the period has no transaction.*

- **Severity:** low.
- **What to check:** Check whether the account was really quiet, or whether a page or a block of rows is missing.
- **Possible benign causes:**
  - A quiet account (a savings account used rarely).
  - A holiday period.

#### `PERIOD_EDGE_GAP`

*The stated period starts or ends well away from the first or last transaction.*

- **Severity:** low.
- **What to check:** Check the stated period against the first and last rows, and whether the first or last page is missing.
- **Possible benign causes:**
  - A quiet account at the start or end of the period.
  - The period was read from a header that states a wider range (e.g. a financial year).

#### `BALANCE_JUMP_AT_PAGE_BOUNDARY`

*The balance jumps exactly where one page ends and the next begins.*

- **Severity:** medium.
- **What to check:** Check whether a page between the two pages named in the evidence is missing.
- **Possible benign causes:**
  - The parser read the last row of a page wrongly.
  - A page was split differently in the source.

#### `PAGE_NUMBER_GAP`

*Pages with transactions are not consecutive.*

- **Severity:** medium.
- **What to check:** Check whether the pages named in the evidence are missing from the file.
- **Possible benign causes:**
  - A page in the middle has no transactions (a notice page).
  - The file was assembled from separately generated parts.

### `templated_amounts` (version 1.0.0)

**What it looks at.** Many non-recurring credits of exactly the same amount from different counterparties, or credits that are almost all round numbers.

**Evaluated when.** At least 6 non-recurring credits (salary, interest, refunds, recurring items and own-account transfers are left out).

#### `REPEATED_AMOUNT_PATTERN`

*The same exact credit amount arrives from many different counterparties.*

- **Severity:** low, medium when 8 or more different counterparties share the amount.
- **What to check:** Check whether the credits named in the evidence are real, separate receipts.
- **Possible benign causes:**
  - A fixed price or fee (a subscription, a ticket, a fixed rent for several flats).
  - A business with a standard invoice amount.

#### `ROUND_AMOUNT_PATTERN`

*Almost all non-recurring credits are round numbers.*

- **Severity:** low.
- **What to check:** Check whether the round credits are real receipts; real receipts usually include odd amounts.
- **Possible benign causes:**
  - Gifts, family support and rent are often round.
  - A business that quotes in round figures.

### `narration_format` (version 1.0.0)

**What it looks at.** The format of narrations of one mode (delimiter, mode prefix) changes within the statement, or differs from the fictional template's expectation.

**Evaluated when.** Narration shapes (computed from the stored narrations) and at least 8 rows of one mode. Shapes are compared, never narration text.

#### `NARRATION_FORMAT_SHIFT`

*Narrations of one mode change format within the statement.*

- **Severity:** medium when the differing rows are at least 25% of the mode's rows, otherwise low.
- **What to check:** Look at the rows named in the evidence next to rows of the same mode before and after them: is the wording structure the same?
- **Possible benign causes:**
  - The bank changed its narration format during the period (a system migration).
  - Different channels of the same mode format narrations differently (UPI collect vs pay).
  - The statement joins two accounts or two exports.

### `salary_pattern` (version 1.0.0)

**What it looks at.** Salary credits (as Phase 2 detected them) that jump out of the payer's other months, or that are identical to the paise on the same day of every month.

**Evaluated when.** The Phase 2 analysis with a detected salary payer that has credits in at least 3 months.

#### `SALARY_AMOUNT_SPIKE`

*A salary credit is much larger than the same payer's other months.*

- **Severity:** medium from 1.5 times the median of the other months, high from 4 times.
- **What to check:** Check the credit named in the evidence against the payslip or the employer; ask what it was for.
- **Possible benign causes:**
  - A bonus, arrears, a leave encashment or a settlement.
  - A change of salary (a raise or a new job) from that month on.

#### `SALARY_TOO_REGULAR`

*Salary credits are identical to the paise and arrive on the same day every month.*

- **Severity:** low.
- **What to check:** Compare with the payslips: do they show the same fixed amount?
- **Possible benign causes:**
  - Many employers pay a fixed amount on a fixed day; this is common.
  - A pension or a retainer.

### `round_trip` (version 1.0.0)

**What it looks at.** A credit followed within days by a debit of almost the same amount.

**Evaluated when.** At least one credit and one debit above the minimum amount. Own-account transfers, salary and recurring items are left out.

#### `ROUND_TRIP_PAIR`

*A credit is followed shortly by a debit of almost the same amount.*

- **Severity:** low when the pair has no common counterparty; medium when it does; high at 3 or more such pairs.
- **What to check:** Look at the pairs named in the evidence: is the money passing through the account, and to whom does it go?
- **Possible benign causes:**
  - A transfer between the holder's own accounts under different wording.
  - Money collected on behalf of someone and passed on (a deposit, shared expenses, a reimbursement).
  - A refund and a re-payment.

### `circular_flow` (version 1.0.0)

**What it looks at.** A small set of counterparties that both send and receive similar total amounts, alternating over time.

**Evaluated when.** Counterparty hashes on the rows (Phase 2 classification).

#### `CIRCULAR_FLOW`

*Money goes back and forth with a small set of counterparties.*

- **Severity:** medium; high when the circular amounts are at least 30% of all credits.
- **What to check:** Look at the counterparties named in the evidence (by reference): what is the relationship, and is the movement explained?
- **Possible benign causes:**
  - A family member or a business partner who pays and is paid regularly.
  - A joint household or a shared-expenses arrangement.
  - A wallet or a payment app that is credited and debited as an intermediary.

### `window_dressing` (version 1.0.0)

**What it looks at.** Non-salary credits in the last days of the statement far above the earlier weeks.

**Evaluated when.** A statement spanning at least 42 days.

#### `INCOME_SPIKE_BEFORE_END`

*Credits are concentrated in the last days of the statement.*

- **Severity:** medium from 2.5 times the median of the earlier weeks, high from 5 times.
- **What to check:** Check the credits named in the evidence: who paid them, and do similar credits appear in earlier months?
- **Possible benign causes:**
  - A genuine one-off receipt (a sale, a bonus, a maturity, a refund).
  - A business with a seasonal or month-end billing cycle.

### `cash_surge` (version 1.0.0)

**What it looks at.** Cash deposits in the 30 days before the upload far above the earlier months. The reference is the UPLOAD TIME: no application date exists yet.

**Evaluated when.** The statement reaches into the 30 days before the upload time.

#### `CASH_DEPOSIT_SURGE`

*Cash deposits surged shortly before the statement was uploaded.*

- **Severity:** medium; high when the window holds at least 4 deposits and at least 5 times the earlier monthly average (which is above zero).
- **What to check:** Check the source of the cash deposits named in the evidence; the reference date is the upload time, not an application date.
- **Possible benign causes:**
  - Cash from the sale of an asset or a business's cash sales.
  - A gift or a family contribution.
  - The statement was uploaded long after it was generated, so the window is not the time of any application.

