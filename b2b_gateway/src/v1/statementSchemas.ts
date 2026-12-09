import { ConsentUsed, component } from './schemas.js'

// Response schemas of the Phase 4 statement endpoints (ADR 0014): analysis, integrity, report, transactions and
// statement sets. They serialise the responses (a field not declared here is never sent) and feed the OpenAPI
// document. Amounts are integer paise (the Paise suffix); shares are 0..1. Nothing here is a decision: the
// integrity section keeps the snake_case keys it is stored with.

type S = Record<string, unknown>
const nullable = (s: S): S => ({ ...s, type: [s.type as string, 'null'] })
const str: S = { type: 'string' }
const orNull = (s: S): S => ({ anyOf: [s, { type: 'null' }] })
const nstr = nullable(str)
const int: S = { type: 'integer' }
const nint = nullable(int)
const num: S = { type: 'number' }
const nnum = nullable(num)
const bool: S = { type: 'boolean' }
const date: S = { type: 'string', format: 'date' }
const ndate = nullable(date)
const dateTime: S = { type: 'string', format: 'date-time' }
const ndateTime = nullable(dateTime)
const arr = (items: S): S => ({ type: 'array', items })
const obj = (properties: Record<string, S>, required: string[] = Object.keys(properties)): S => ({ type: 'object', required, properties })
const free: S = { type: 'object', additionalProperties: true }
const uuid: S = { type: 'string', format: 'uuid' }

export const DISCLAIMER_DESCRIPTION = 'Fixed wording: decision support requiring human review, never a decision'
const disclaimer: S = { type: 'string', description: DISCLAIMER_DESCRIPTION }
export const LEVELS = ['clear', 'review_suggested', 'review_strongly_suggested', 'not_computed']
const severity: S = { enum: ['low', 'medium', 'high'] }
const sev3 = obj({ low: int, medium: int, high: int })

const period = obj({ start: ndate, end: ndate })
const methodology = obj({ id: str, version: str })
const evidence = obj({ transactionIds: arr(str), truncated: bool })
const countAmount = obj({ count: int, totalPaise: int, evidence })
const txnRef = obj({ transactionId: str, date, amountPaise: int, direction: { enum: ['credit', 'debit'] }, category: nstr })
const incomeKinds = ['salary', 'business', 'rent_received', 'interest', 'dividend', 'refund', 'other_income', 'possible_own_transfer']
const obligationTypes = ['emi', 'credit_card', 'rent', 'insurance', 'sip']
const kindMap = (keys: string[]) => obj(Object.fromEntries(keys.map(k => [k, int])))

export const NotEvaluatedItem = component('StatementNotEvaluatedItem', obj({ item: { type: 'string', description: 'What could not be measured or checked, e.g. foir, balance_behaviour, integrity.<check>' }, reason: { type: 'string', description: 'A reason code' } }))

export const DataCompleteness = component('StatementDataCompleteness', {
  ...obj({
    monthsCovered: int, fullMonths: int, partialMonths: arr(str), rowsParsed: int, rowsUnreadable: { ...int, description: 'Rows the parser could not read (codes and positions are in the statement quality report)' },
    pagesParsed: nint, pagesTotal: nint, ocrPages: { ...int, description: 'Pages read with OCR (lower accuracy)' },
    unclassifiedShare: num, needsReviewShare: num, aiLabelledShare: num, balanceRowsShare: num, parseConfidence: nnum, notEvaluated: arr(NotEvaluatedItem),
  }),
  description: 'What the figures rest on: months, rows, pages, classification coverage and the items that could not be evaluated',
})

export const Freshness = component('StatementFreshness', {
  ...obj({ analysedAt: dateTime, statementPeriod: period, methodology, applicationDate: ndate, setMethodology: methodology }, ['analysedAt', 'statementPeriod', 'methodology']),
  description: 'When the figures were computed, the period they cover and the methodology version that produced them',
})

export const AnalysisSections = component('StatementAnalysisSections', obj({
  period,
  months: arr(obj({ month: str, partial: bool, coveredDays: int, daysInMonth: int, transactions: int, creditsPaise: int, debitsPaise: int, ownTransferCreditsPaise: int, ownTransferDebitsPaise: int, verifiedIncomePaise: int, closingBalancePaise: nint })),
  monthsUsed: obj({ included: arr(str), partial: arr(str), includedAreFullMonths: bool }),
  averages: obj({ monthlyCreditsPaise: nint, monthlyDebitsPaise: nint, monthlyCreditsExcludingOwnTransfersPaise: nint, monthlyDebitsExcludingOwnTransfersPaise: nint, averageMonthEndBalancePaise: nint }),
  salary: obj({
    detected: bool, verifiedMonthlyPaise: nint, confidence: nnum, method: str,
    sources: arr(obj({
      payerRef: str, monthsWithCredit: int, medianMonthlyPaise: int, amountCv: nnum, dayOfMonthSd: nnum, longestConsecutiveMonths: int, confidence: num, confidenceBand: { enum: ['high', 'medium', 'low'] },
      components: obj({ amountRegularity: num, dayRegularity: num, consecutiveShare: num, coverageShare: num }), countedAsVerified: bool, notCountedReason: nstr, evidence,
    })),
  }),
  income: obj({
    verifiedMonthlyPaise: nint, byKindMonthlyPaise: kindMap(incomeKinds),
    unverifiedCandidates: obj({ count: int, totalPaise: int, monthlyAveragePaise: int, reason: str, evidence }),
    possibleOwnTransfers: obj({ count: int, totalPaise: int, countedAsIncome: bool, evidence }),
  }),
  obligations: obj({
    items: arr(obj({
      type: { enum: obligationTypes }, counterpartyRef: nstr, frequency: { enum: ['monthly', 'quarterly'] }, estimatedMonthlyPaise: int, typicalAmountPaise: int, monthsPresent: int, occurrences: int, lastSeen: date,
      active: bool, confidence: num, components: obj({ categoryConfidence: num, recurrenceShare: num, amountStability: num }), aiLabelled: bool, countedInFoir: bool, notCountedReason: nstr, evidence,
    })),
    totalMonthlyPaise: int, byTypeMonthlyPaise: kindMap(obligationTypes), notCounted: int,
  }),
  foir: obj({ value: nnum, obligationsMonthlyPaise: int, verifiedIncomeMonthlyPaise: nint, surplusMonthlyPaise: nint, reason: nstr }),
  balance: obj({
    available: bool, reason: nstr, method: str, lowBalanceThresholdPaise: int,
    minimum: orNull(obj({ balancePaise: int, date, transactionId: nstr })),
    daysAssessed: int, daysBelowThreshold: int,
    weekly: arr(obj({ week: str, days: int, averageBalancePaise: int })), monthEnd: arr(obj({ month: str, balancePaise: int })),
    monthEndTrend: obj({ label: { enum: ['rising', 'falling', 'stable', 'insufficient_data'] }, changePerMonthPaise: nint, points: int }),
  }),
  bounces: obj({ chequeBounces: countAmount, mandateBounces: countAmount, emiBounces: countAmount, returnCharges: countAmount, minimumBalanceCharges: countAmount, penaltyCharges: countAmount, interestCredits: countAmount, chequeEntries: obj({ count: int }) }),
  cash: obj({ deposits: countAmount, withdrawals: countAmount, depositShareOfCredits: nnum, withdrawalShareOfDebits: nnum }),
  largeTransactions: obj({ thresholdPaise: int, thresholdSource: { enum: ['organisation_setting', 'methodology_default'] }, count: int, items: arr(txnRef), truncated: bool }),
  unusualTransactions: obj({ rule: str, count: int, items: arr({ ...txnRef, required: [...(txnRef.required as string[]), 'robustZ', 'multipleOfMedian'], properties: { ...(txnRef.properties as S), robustZ: nnum, multipleOfMedian: num } }), truncated: bool }),
  categories: arr(obj({ category: str, direction: { enum: ['credit', 'debit'] }, count: int, totalPaise: int })),
  assumptions: arr(obj({ code: str, text: str })),
}))

export const StatementAnalysisView = component('StatementAnalysis', obj({
  statementId: uuid, customerId: uuid, consent: ConsentUsed, freshness: Freshness, dataCompleteness: DataCompleteness, analysis: AnalysisSections,
  revision: { type: 'integer', minimum: 1, description: 'Revision of this analysis: 1 is the first; it increases each time a reviewer override is applied or reverted and the analysis is recomputed' },
  overrideCount: { type: 'integer', minimum: 0, description: 'How many reviewer overrides of a row classification this revision includes (see override on GET .../transactions)' },
  disclaimer,
}))

// ---- integrity ---------------------------------------------------------------------------------------------

const integritySignal = obj({
  signal_code: str, severity, evidence: { ...free, description: 'Ids, dates, amounts, positions, counts and hashes: never text from the document' }, explanation: str, possible_benign_causes: arr(str), detector: str, detector_version: str,
  signal_key: { type: 'string', description: 'Stable key of this signal instance (a hash of detector, code and the row ids in its evidence): the same across recomputations of the statement' },
  review: { anyOf: [obj({ outcome: { enum: ['reviewed_benign', 'reviewed_concern', 'escalated'] }, label: { enum: ['Reviewed: benign', 'Reviewed: concern', 'Escalated'] }, reviewed_at: dateTime }), { type: 'null' }], description: 'The latest outcome a reviewer at your institution recorded for this signal in the console; null when none. No note and no reviewer identity are returned' },
})
const integritySummary = obj({
  overall_level: { enum: LEVELS.slice(0, 3) }, rule: str, counts_by_severity: sev3, signal_count: int,
  top_signals: arr(obj({ signal_code: str, severity, detector: str, explanation: str })), what_to_check_manually: arr(obj({ signal_code: str, check: str })),
  detectors_evaluated: int, detectors_not_evaluated: int, limited_coverage: bool, notice: str,
})

export const StatementIntegrityView = component('StatementIntegrity', obj({
  statementId: uuid, customerId: uuid, consent: ConsentUsed, computedAt: dateTime, methodology,
  reference: obj({ kind: { enum: ['upload_time', 'application_date'] }, time: dateTime, note: str }),
  integrity_summary: integritySummary, signals: arr(integritySignal),
  detector_runs: arr(obj({ detector: str, version: str, group: { enum: ['pdf', 'data'] }, status: { enum: ['evaluated', 'not_evaluated'] }, reason: str, signal_count: int }, ['detector', 'version', 'group', 'status'])),
  notEvaluated: arr(NotEvaluatedItem),
  disclaimer: { type: 'string', description: 'Fixed short notice: risk signals for human review, not conclusions' },
}))

// ---- report ------------------------------------------------------------------------------------------------

const reportIntegrity = obj({
  status: { enum: ['completed', 'not_computed'] }, overallLevel: { enum: LEVELS }, rule: nstr, countsBySeverity: sev3, signalCount: int,
  signals: arr(obj({ signalCode: str, severity, explanation: str, possibleBenignCauses: arr(str), detector: str })),
  whatToCheckManually: arr(obj({ signalCode: str, check: str })), detectorsEvaluated: int, detectorsNotEvaluated: int, limitedCoverage: bool,
  reference: orNull(obj({ kind: { enum: ['upload_time', 'application_date'] }, time: dateTime })), methodology: orNull(methodology), notice: str,
})

export const StatementReportView = component('StatementReport', {
  ...obj({
    reportVersion: str, generatedAt: dateTime, consent: ConsentUsed, disclaimer,
    statement: obj({ statementId: uuid, bankDetected: nstr, accountMasked: nstr, inputKind: str, period, applicationDate: ndate }),
    methodology: obj({ analysis: methodology, integrity: orNull(methodology) }),
    freshness: obj({ analysedAt: dateTime, statementPeriod: period, analysisMethodology: methodology }),
    summary: obj({
      period, monthsCovered: int, fullMonths: int, partialMonths: arr(str), verifiedMonthlyIncomePaise: nint, salaryDetected: bool, obligationsMonthlyPaise: int, foir: nnum, foirNotComputedReason: nstr, surplusMonthlyPaise: nint,
      averageMonthEndBalancePaise: nint, minimumBalancePaise: nint, daysBelowLowBalanceThreshold: int, bounceAndReturnEvents: int, integrityLevel: { enum: LEVELS }, notEvaluatedCount: int,
    }),
    income: obj({
      verifiedMonthlyPaise: nint, byKindMonthlyPaise: kindMap(incomeKinds),
      salary: obj({ detected: bool, verifiedMonthlyPaise: nint, confidence: nnum, method: str, sources: arr(obj({ payerRef: str, monthsWithCredit: int, medianMonthlyPaise: int, confidence: num, confidenceBand: str, countedAsVerified: bool, notCountedReason: nstr })) }),
      unverifiedCandidates: obj({ count: int, totalPaise: int, monthlyAveragePaise: int, reason: str }),
      possibleOwnTransfers: obj({ count: int, totalPaise: int, countedAsIncome: bool }),
    }),
    obligations: obj({
      totalMonthlyPaise: int, byTypeMonthlyPaise: kindMap(obligationTypes), notCounted: int,
      foir: obj({ value: nnum, obligationsMonthlyPaise: int, verifiedIncomeMonthlyPaise: nint, surplusMonthlyPaise: nint, reason: nstr }),
      items: arr(obj({ type: str, counterpartyRef: nstr, frequency: str, estimatedMonthlyPaise: int, monthsPresent: int, lastSeen: date, active: bool, confidence: num, countedInFoir: bool, notCountedReason: nstr })),
    }),
    cashFlow: obj({
      monthly: arr(obj({ month: str, partial: bool, creditsPaise: int, debitsPaise: int, ownTransferCreditsPaise: int, ownTransferDebitsPaise: int, verifiedIncomePaise: int, closingBalancePaise: nint, transactions: int })),
      averages: obj({ monthlyCreditsPaise: nint, monthlyDebitsPaise: nint, monthlyCreditsExcludingOwnTransfersPaise: nint, monthlyDebitsExcludingOwnTransfersPaise: nint, averageMonthEndBalancePaise: nint }),
      balance: obj({
        available: bool, reason: nstr, lowBalanceThresholdPaise: int, minimum: orNull(obj({ balancePaise: int, date })), daysAssessed: int, daysBelowThreshold: int,
        monthEnd: arr(obj({ month: str, balancePaise: int })), monthEndTrend: obj({ label: str, changePerMonthPaise: nint, points: int }),
      }),
      bounces: obj({ chequeBounces: int, mandateBounces: int, emiBounces: int, returnCharges: int, minimumBalanceCharges: int, penaltyCharges: int, interestCredits: int }),
      cash: obj({ depositsCount: int, depositsPaise: int, withdrawalsCount: int, withdrawalsPaise: int, depositShareOfCredits: nnum, withdrawalShareOfDebits: nnum }),
      largeTransactions: obj({ thresholdPaise: int, count: int }), unusualTransactions: obj({ count: int, rule: str }),
      topCategories: arr(obj({ category: str, direction: { enum: ['credit', 'debit'] }, count: int, totalPaise: int })),
    }),
    integrity: reportIntegrity,
    parsingQuality: obj({
      parseConfidence: nnum, bankDetected: nstr, templateVersion: nstr, inputKind: str, pagesParsed: nint, pagesTotal: nint, ocrPages: int, rowsParsed: int, rowsUnreadable: int,
      unclassifiedShare: num, needsReviewShare: num, aiLabelledShare: num, balanceRowsShare: num, warnings: arr(str), notEvaluated: arr(NotEvaluatedItem), ocrNotice: nstr,
    }),
    assumptions: arr(obj({ code: str, text: str })),
  }),
  description: 'The standardised statement report: summary, income, obligations, cash flow, integrity signals, parsing quality and assumptions, with the decision-support disclaimer',
})

// ---- transactions ------------------------------------------------------------------------------------------

export const StatementTransaction = component('StatementTransaction', {
  type: 'object',
  required: ['id', 'date', 'valueDate', 'debitPaise', 'creditPaise', 'balancePaise', 'mode', 'category', 'subcategory', 'categoryGroup', 'confidence', 'classifiedBy', 'needsReview', 'flags', 'override', 'merchant'],
  properties: {
    id: uuid, date, valueDate: ndate, debitPaise: nint, creditPaise: nint, balancePaise: nint,
    mode: { enum: ['UPI', 'NEFT', 'RTGS', 'IMPS', 'ATM', 'POS', 'NACH', 'CHEQUE', 'BBPS', 'OTHER'] },
    category: nstr, subcategory: nstr, categoryGroup: { type: ['string', 'null'], enum: ['expense', 'revenue', 'transfer', 'ignore', null] },
    confidence: { ...nint, description: '0 to 100' }, classifiedBy: { type: ['string', 'null'], enum: ['rules', 'global_map', 'ai', 'fallback', null] },
    needsReview: bool, flags: arr(str),
    override: { anyOf: [obj({ overrideId: uuid, kind: { enum: ['reclassify', 'non_income', 'confirm_income', 'own_transfer'] }, category: nstr, subcategory: nstr, categoryGroup: { type: ['string', 'null'], enum: ['expense', 'revenue', 'transfer', 'ignore', null] }, createdAt: dateTime }), { type: 'null' }], description: 'The active override of this row; the classification fields above stay the original and the analysis is computed with the override applied. Null when none' },
    merchant: { ...nstr, description: 'The merchant or counterparty the classifier recognised; null when none' },
    narration: { type: 'string', description: 'The raw narration. Present ONLY when the organisation\'s allow_raw_narration setting is on (default off); otherwise merchant and category are the description' },
  },
})

// ---- statement sets ----------------------------------------------------------------------------------------

export const StatementSetCreated = component('StatementSetCreated', obj({ statementSetId: uuid, status: { const: 'queued', description: 'Processing is asynchronous: poll GET /v1/statement-sets/{statementSetId} or wait for statement_set.analysis_completed' } }))

const setMember = obj({
  statementId: uuid, position: int, bankDetected: nstr, accountMasked: nstr, inputKind: str, period, rowsRead: nint, duplicatesRemoved: nint, rowsKept: nint,
}, ['statementId', 'position', 'bankDetected', 'accountMasked', 'inputKind', 'period', 'rowsRead', 'duplicatesRemoved', 'rowsKept'])

export const StatementSetView = component('StatementSet', {
  ...obj({
    statementSetId: uuid, customerId: uuid, consent: ConsentUsed, status: { enum: ['queued', 'processing', 'completed', 'failed'] }, failureCode: nstr,
    createdAt: dateTime, completedAt: ndateTime, members: arr(setMember),
    methodology: orNull(methodology),
    dedupe: orNull(obj({
      rowsBefore: int, rowsAfter: int, duplicatesRemoved: int,
      overlaps: arr(obj({ earlierStatementId: uuid, laterStatementId: uuid, periodOverlap: obj({ start: date, end: date }), duplicatesRemoved: int })),
    })),
    ownTransfers: orNull(obj({ pairs: int, windowDays: int })),
    accounts: orNull(obj({ distinct: int, unknown: int, allSameAccount: bool })),
    freshness: orNull(Freshness),
    dataCompleteness: orNull(DataCompleteness),
    analysis: orNull(AnalysisSections),
    integrity: orNull(obj({
      status: { enum: ['completed', 'not_computed'] }, overallLevel: { enum: LEVELS }, rule: str, countsBySeverity: sev3, signalCount: int,
      members: arr(obj({ statementId: str, overallLevel: { enum: LEVELS }, countsBySeverity: sev3 })),
      topSignalCodes: arr(obj({ signalCode: str, highestSeverity: severity, memberCount: int, occurrences: int })), membersWithoutResult: int, note: str, notice: str,
    })),
    disclaimer,
  }),
  description: 'A customer\'s statements analysed together: duplicates of overlapping periods removed, own-account transfers paired, the combined analysis and the members\' integrity summaries aggregated',
})
