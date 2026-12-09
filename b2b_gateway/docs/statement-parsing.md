# Statement parsing: the confidence model

How the statement analyser decides how well it read a file, and when it stops and asks for a person
(ADR 0014, sections 7 and 8; code in `src/statements/parsing/`). Parsing never guesses to reach a
threshold: a low score sends the statement to a reviewer with the rows it did read.

## The score

`parse_confidence` is a number from 0 to 1, a weighted mean of four components. A component that cannot
be measured for a file (for example, no balance column) is left out and the remaining weights are
renormalised, so a file is not punished for something it does not contain.

| Component | Weight | What it measures |
|---|---|---|
| Row quality | 0.40 | Rows read, as a share of the lines that looked like transactions. A line with an impossible date, an amount that is not an amount, both a debit and a credit, or no direction counts against it. |
| Header match | 0.20 | Whether the table header was found and its columns mapped to roles (date, narration, debit, credit, balance...). |
| Balance continuity | 0.30 | Of adjacent rows that both print a balance, the share where previous balance + credit - debit equals the next balance (to the paisa). |
| Totals | 0.10 | Whether the printed opening balance, the sum of movements and the printed closing balance agree. Not measured when either balance is not printed. |

Then three overrides:

- No table header found: confidence 0 (`NO_TABLE_HEADER`).
- A header but no transactions: confidence 0 (`NO_TRANSACTIONS_FOUND`).
- Text read by OCR: the score is multiplied by 0.9, or by 0.8 when the OCR engine's own mean word
  confidence is below 70, and the quality report carries `OCR_LOWER_ACCURACY`.

The result is rounded to three decimals. The four component values are in the quality report
(`confidenceComponents`), so a reviewer can see why a score is what it is.

## Thresholds and `needs_manual_review`

- The threshold is the organisation's `parse_confidence_threshold`: default **0.8**, allowed range 0.5 to
  1.0 (set by AssetMap on the institution's instruction).
- A statement goes to `needs_manual_review` when it has **no rows** or its confidence is **below the
  threshold**. Its rows are kept and shown to a reviewer; no analysis or integrity result is produced for
  it until a person has looked at it.
- The threshold never changes the score, only what happens to it. Raising it sends more files to review.
- Rows that were read keep a per-row confidence (a row whose balance does not follow from the previous
  one is capped at 0.6 and carries `BALANCE_MISMATCH`).

## What the quality report says

Pages parsed, rows parsed, the count of unreadable rows with their page and row positions and a reason
code (never the text), repeated headers removed, continuation lines joined (wrapped narrations), the
detected bank template or the generic fallback and how well detection scored, row order (a newest-first
statement is reversed so balances can be checked), how many balance pairs were checked and agreed,
whether the opening and closing balances were printed or inferred, and warnings. Warnings include:
`OPENING_BALANCE_INFERRED`, `CLOSING_BALANCE_FROM_LAST_ROW`, `PERIOD_FROM_TRANSACTIONS`,
`BALANCE_CONTINUITY_BROKEN`, `NO_BALANCE_COLUMN`, `ROWS_REORDERED_NEWEST_FIRST`, `OCR_LOWER_ACCURACY`,
`OCR_UNAVAILABLE`.

`verifiedAgainstRealSamples` is `false` in every report: see
[statement-verification-status.md](statement-verification-status.md).

## Limits of the model

- It measures internal consistency, not truth. A statement whose amounts and balances were edited
  consistently scores 1.0. Document-level inconsistencies are the job of the integrity signals
  ([statement-integrity.md](statement-integrity.md)), which are separate and are also not a finding.
- A bank layout the templates do not know is read by the generic table parser. It can score well on a
  simple table and poorly on an unusual one; the score tells you which.
- OCR confidence is the engine's own estimate and is not calibrated against real scans.
- The weights and the 0.8 default are design choices that have not been tuned on real statements.
