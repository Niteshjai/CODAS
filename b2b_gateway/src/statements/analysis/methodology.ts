// The versioned methodology behind the statement analysis (ADR 0014, Phase 2), like the lending and
// estate packs: every threshold and weight below is part of the version. Changing any of them is a
// new version, and every stored analysis records the id and version that produced it.
//
// DECISION SUPPORT only. Nothing here produces an approve or reject outcome, an eligibility verdict
// or a judgement about a person: the result is measurements, each with the assumptions it rests on and
// the transaction ids that support it. Amounts are in paise.

export const STATEMENT_ANALYSIS_METHODOLOGY = {
  id: 'statement-analysis',
  version: '1.0.0',

  /** A calendar month is "full" when the statement period covers at least this share of its days. */
  minFullMonthCoverage: 0.9,

  salary: {
    // confidence = 0.35 * amountRegularity + 0.25 * dayRegularity + 0.25 * consecutiveShare + 0.15 * coverageShare
    weights: { amount: 0.35, day: 0.25, consecutive: 0.25, coverage: 0.15 },
    /** amountRegularity = max(0, 1 - CV / cvZero): a coefficient of variation of this or more scores 0 */
    cvZero: 0.25,
    /** dayRegularity = max(0, 1 - sd / dayZero): a standard deviation of the day of month of this many days or more scores 0 */
    dayZero: 7,
    /** A payer counts as verified salary from this confidence, and from this many months with a credit */
    minConfidence: 0.5,
    minMonths: 2,
    bands: { high: 0.75, medium: 0.5 },
  },

  obligations: {
    // confidence = 0.4 * categoryConfidence + 0.4 * recurrenceShare + 0.2 * amountStability
    weights: { category: 0.4, recurrence: 0.4, stability: 0.2 },
    /** Classifier confidence of an AI-labelled row is capped here before it is averaged */
    aiConfidenceCap: 0.6,
    /** stability = max(0, 1 - CV / cvZero) */
    cvZero: 0.2,
    minConfidence: 0.5,
    /** A group must repeat in min(this, months covered) distinct months, never fewer than 2 */
    recurrenceMonths: 3,
    maxListed: 40,
  },

  balance: {
    /** Days below this balance are counted. Overridden by the organisation's low_balance_threshold_paise. */
    defaultLowBalancePaise: 500_000,                // Rs 5,000
    /** Month-end balances: "rising" / "falling" when the fitted change across the period is at least this share of the mean balance */
    trendShare: 0.10,
    trendMinPoints: 3,
  },

  largeTransaction: {
    /** Overridden by the organisation's large_txn_threshold_paise */
    defaultPaise: 10_000_000,                       // Rs 1,00,000
  },

  unusualTransaction: {
    // A transaction is "unusual" when, within its direction (credits or debits, own-account transfers
    // left out): robust z = (amount - median) / (1.4826 * MAD) is at least robustZ, AND the amount is at
    // least multipleOfMedian times the median, AND at least floorPaise, AND the direction has minSample
    // or more transactions. MAD = 0 falls back to 10% of the median.
    robustZ: 5,
    multipleOfMedian: 3,
    floorPaise: 1_000_000,                          // Rs 10,000
    minSample: 20,
  },

  ownTransfers: {
    /** A transfer-category credit and debit of the same amount within this many days are "possible own-account transfers" */
    possibleWindowDays: 3,
  },

  /** Longest list of transaction ids returned as evidence for one finding */
  evidenceCap: 50,
  listCap: 50,
} as const

export type StatementAnalysisMethodology = typeof STATEMENT_ANALYSIS_METHODOLOGY
