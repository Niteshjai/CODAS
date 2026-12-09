# Using statement results responsibly

A guide for institutions that use the bank statement analyser. **Everything the analyser returns is
decision support for a person. It makes no decision about a customer and must not be used as one.**

## What the results are

- **Parsed transactions and an analysis** (income, obligations, cash flow, balance behaviour): measurements
  taken from the statement the customer supplied, with the assumptions shown. They are only as good as the
  file and the parse (check `parse_confidence` and the quality report).
- **Integrity signals**: places where the file or its data is internally inconsistent or unusual. Each
  carries a severity, the evidence (row ids, dates, amounts, positions), a plain-language explanation and a
  list of possible innocent explanations. A signal is a reason for a person to look, not a finding. The
  summary level (`clear`, `review_suggested`, `review_strongly_suggested`) says how much looking is
  suggested; `clear` does **not** mean the document is genuine.

## Rules for use

1. **A person reviews before anything is done with a signal.** No automated step should act on a signal or
   on the summary level.
2. **Never decline, price or otherwise decide against a customer on a signal alone.** A signal prompts a
   question; the answer comes from the customer, the bank or another source.
3. **Read the possible benign causes first.** Typical ones: the customer downloaded a statement from a
   mobile app or converted it (producer metadata and fonts differ from the bank's usual tool), the bank
   re-issued it, rows listed in a different order than the bank applied them, a salary that really is
   identical every month, a repayment to family that looks circular, an end-of-period balance top-up for
   an innocent reason, a quiet account. Each signal's page in [statement-integrity.md](statement-integrity.md)
   lists its own.
4. **Treat low parse confidence as a reading problem, not a customer problem.** A statement in
   `needs_manual_review` was not read well enough: look at the source page, correct nothing silently, and
   ask for a better file if needed.
5. **Record what you found.** Use the review actions (Reviewed: benign, Reviewed: concern, Escalated) with
   a note. They are stored with the statement, shown to colleagues with review permission, and counted per
   detector in the review statistics. The statistics are observed review outcomes, not detector accuracy.
6. **Use overrides to correct, with a reason.** A reviewer can reclassify a transaction, mark a credit as
   not income, or mark a transfer as the customer's own. Each one recalculates the analysis and is audited.
   Overrides teach the classifier for your organisation only.
7. **Tell the customer what you relied on, and let them respond.** If a signal led you to ask for more
   documents, say what you are asking about and why. Do not describe a signal to a customer as a finding.

## What reviewers should do

- Open the statement beside the source page image; check the flagged rows on the page.
- For balance and total signals: check the figures on the page against the parsed rows (a misread digit is
  the common cause), then check the opening and closing balances.
- For PDF-structure signals: ask where the customer got the file. If it is in doubt, ask for the statement
  from the bank's own channel or an account aggregator, which the analyser does not replace.
- For pattern signals (round amounts, repeated amounts, round trips, window dressing, cash surges): look at
  the customer's business or circumstances before reading anything into them.
- Escalate to your compliance or risk team by your own process when a combination of signals and an
  explanation that does not hold together make you concerned. The analyser does not do that for you.

## Consent and retention duties

- The customer must have given consent for **bank statement analysis** before you upload (purpose
  `bank_statement_analysis`, scope `statements`); every endpoint checks it on every request. If consent is
  revoked or expires, access stops at once and the statement and everything derived from it are deleted.
- You, as the data fiduciary, decide the retention period (default 30 days, 1 to 365; AssetMap sets it on
  your instruction). When it ends, the file and all derived data are deleted automatically and a deletion
  record (ids and counts only) remains.
- Statements contain account numbers and narrations. The analyser stores them encrypted and shows masked
  account numbers and, unless your contract allows raw narrations, merchants and categories instead of
  narrations. Do not copy statement data into other systems without a lawful basis and a retention rule.
- Classification calls persist nothing and the shared merchant map is never taught from statements;
  reviewer reclassifications are remembered for your organisation only. The optional AI step is off unless
  your organisation opts in (production only): it sends masked text and amount bands, never the customer,
  organisation or statement. Zero retention with the AI provider is a contract arrangement that has not
  been verified ([statement-verification-status.md](statement-verification-status.md)).

## What the analyser does not do

It does not verify identity, the owner of the account or the genuineness of the bank's own record. It does
not replace an account aggregator or a bank-verified source. It has been tested on synthetic statements,
not on real ones ([statement-verification-status.md](statement-verification-status.md)). Its thresholds have
not been validated on real statements, so expect both missed signals and signals with innocent causes.
