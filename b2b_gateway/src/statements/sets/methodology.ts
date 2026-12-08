// The versioned method of a statement set (ADR 0014, Phase 4): a customer's statements analysed together.
// Like the analysis and integrity methodologies, every rule below is part of the version.
//
// DECISION SUPPORT only: the combined result is measurements with their assumptions. Nothing here is a
// verdict, and merging never hides a signal: integrity summaries of the members are aggregated, not recomputed.

export const STATEMENT_SET_METHODOLOGY = {
  id: 'statement-set',
  version: '1.0.0',
  minMembers: 2,
  maxMembers: 12,

  /**
   * Same account (same keyed account hash), overlapping periods: a row of the later statement that lies inside the
   * period of an earlier one is a duplicate of an earlier row when date, direction, amount and the printed balance
   * match, and, when both rows carry a payment reference, the reference matches too (compared as a keyed hash).
   * One earlier row can account for one later row only.
   */
  dedupe: { keys: ['date', 'direction', 'amount', 'balance'], reference: 'when both rows have one' },

  /**
   * Different accounts of the same customer: a debit in one account and a credit of the same amount in another,
   * not more than this many days apart, are the two legs of one own-account transfer. Each row pairs once, the
   * closest date first. Both rows get the own_transfer flag, so the analysis leaves them out of income and of spending.
   */
  ownTransfers: { pairWindowDays: 2 },

  /** Largest number of the most frequent signal codes listed in the aggregated integrity summary */
  topSignalCodes: 10,
} as const

export const SET_METHODOLOGY_LABEL = `${STATEMENT_SET_METHODOLOGY.id}@${STATEMENT_SET_METHODOLOGY.version}`
