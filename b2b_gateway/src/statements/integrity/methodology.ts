// The versioned methodology behind the document-integrity signals (ADR 0014, Phase 3), in the style of
// analysis/methodology.ts: every threshold below is part of the version. Changing any of them is a new
// version, and every stored result records the id and version that produced it.
//
// RISK SIGNALS FOR HUMAN REVIEW. A signal says "this part of the document is inconsistent or unusual
// and a person should look"; it never says why, never names a cause, and never leads to an approve or
// reject outcome. Every signal documents benign causes. Amounts are in paise.
//
// TODO(verify with real sample): every list and threshold here was set against synthetic statements
// (src/sandbox/statementIntegritySet.ts) and common sense, not against real statements. They will
// need tuning, as a new methodology version, once real samples are available.

export const STATEMENT_INTEGRITY_METHODOLOGY = {
  id: 'statement-integrity',
  version: '1.1.0',      // 1.1.0: the reference of the future-date and cash-surge checks is the application date when one is sent (reference.kind and the evidence's reference_kind say which)

  /** overall_level rule (see overallLevel in summary.ts):
   *   any high signal                                   -> review_strongly_suggested
   *   else any medium signal, or at least lowCountForReview low signals -> review_suggested
   *   else                                              -> clear   (no signal above the threshold: NOT a statement that the document is genuine) */
  level: { lowCountForReview: 3, topSignals: 5, maxChecklist: 12 },

  /** Output caps */
  evidenceListCap: 20,

  balance: {
    /** previous balance + credit - debit may differ from the next balance by at most this (rounding in an export) */
    tolerancePaise: 1,
    minPairs: 3,
    /** breaks: 1 to this many -> medium; more -> high */
    mediumMaxBreaks: 2,
    /** totals mismatch at or above this is high, below medium */
    totalsHighPaise: 1_000_000,
  },

  dates: {
    /** a row dated more than this many days before the one above it (listed order) is out of order */
    orderToleranceDays: 0,
    /** out-of-order rows: up to this many -> low, up to mediumMax -> medium, more -> high */
    orderLowMax: 1, orderMediumMax: 4,
    /** a row later than the reference time by more than this many days is a future date */
    futureToleranceDays: 1,
    /** rows more than this many days outside the stated period */
    outsidePeriodToleranceDays: 1,
  },

  holidays: {
    /** Offline-verifiable only: cheque clearing on Sundays and on the 2nd and 4th Saturday of a month. */
    nonBankingSaturdays: [2, 4],
    /** Any other holiday list is an input of the run (IntegrityInput.extraHolidays) and starts empty. */
    defaultExtraHolidays: [] as string[],
    /** 1 to this many cheque rows on such a day -> medium; more -> high */
    mediumMaxRows: 2,
  },

  duplicates: {
    /** the same date, direction and amount for the same counterparty, on more than one row: near-duplicate */
    nearMinPairs: 3,
    /** a run of at least this many consecutive rows repeated later in the statement */
    runMinRows: 5,
    exactMediumMax: 2,
  },

  gaps: {
    /** no transaction for this many days inside the statement is a gap (quiet accounts exist: low) */
    quietDays: 21,
    /** statement period start / end this many days away from the first / last row */
    edgeDays: 14,
  },

  templated: {
    /** the same exact credit amount from at least this many different counterparties (and rows) */
    repeatedMinCounterparties: 4, repeatedMinRows: 5, repeatedMinAmountPaise: 500_000,
    /** non-recurring credits: share of amounts that are a multiple of roundUnitPaise */
    roundMinCredits: 6, roundShare: 0.8, roundUnitPaise: 100_000,
  },

  narration: {
    /** within-statement consistency per mode (generic fallback) */
    minRowsPerMode: 8, dominantShare: 0.5, rareShare: 0.2, minDeviants: 3, maxAlternateShapes: 2,
    /** against the expected pattern of a fictional template: at least this many rows of one mode that do not match, share of that mode */
    expectedMinMismatches: 3, expectedMismatchShare: 0.15,
  },

  salary: {
    /** a salary-labelled credit this many times the median of the same payer's other months */
    spikeMultiple: 1.5, spikeMinMonths: 3,
    /** amounts identical to the paise AND the same day of month, in at least this many months */
    regularMinMonths: 4,
  },

  roundTrip: {
    windowDays: 3, amountTolerance: 0.02, minAmountPaise: 1_000_000,
    /** pairs: 1-2 -> medium (same counterparty) / low (other), this many or more -> high (same counterparty) */
    highMinPairs: 3,
  },

  circular: {
    /** two to maxSet counterparties (one counterparty going back and forth is a round trip, above) */
    minSet: 2, maxSet: 4, minEachWay: 3, balanceTolerance: 0.15, minTotalPaise: 2_000_000,
  },

  windowDressing: {
    windowDays: 7, minSpanDays: 42, minAmountPaise: 5_000_000,
    /** credits (salary, interest and own transfers left out) in the window vs the median of the earlier same-length windows */
    multiple: 2.5, highMultiple: 5,
  },

  cashSurge: {
    /** the window ends at the reference time: the application date when the upload carried one, else the upload time */
    windowDays: 30, minDeposits: 3, minTotalPaise: 5_000_000, multiple: 2.5,
  },

  pdf: {
    /** CreationDate to ModDate */
    modGapLowDays: 1, modGapMediumDays: 7,
    /** page size, margins */
    sizeTolerancePts: 2, marginTolerancePts: 6, marginMediumPts: 15,
    /** rows that carry a date; font / size outliers */
    fontMinItems: 30, fontMinorityShare: 0.05, sizeTolerancePts2: 0.3,
    /** overlapping text: share of the smaller box covered */
    overlapShare: 0.5, maxItemsPerPage: 2500,
    /** pages after the first are compared for images (first-page logos are common) */
    imageMinPages: 3,
    /** incremental updates: 1 -> medium, this many or more -> high */
    incrementalHigh: 3,
  },
} as const

export type StatementIntegrityMethodology = typeof STATEMENT_INTEGRITY_METHODOLOGY
export const INTEGRITY_METHODOLOGY_LABEL = `${STATEMENT_INTEGRITY_METHODOLOGY.id}@${STATEMENT_INTEGRITY_METHODOLOGY.version}`
