import type { StatementAnalysis } from '../analysis/engine.js'
import type { IntegrityResult } from '../integrity/types.js'
import { INTEGRITY_DISCLAIMER, STATEMENT_DISCLAIMER } from './disclaimer.js'

// The standardised statement report (ADR 0014, Phase 4): a pure function from the stored analysis, the stored
// integrity result and the statement's parse quality to one document. No I/O, no clock (the caller passes
// generatedAt), no narration. The same object is the JSON report and the input of the PDF.
// DECISION SUPPORT: measurements and risk signals for human review; nothing here is a verdict or a decision.

export const REPORT_VERSION = '1.0.0'

/** The parse quality as the API shows it (wording: see publicQualityReport in views.ts). Amounts in paise. */
export interface PublicQuality {
  pagesParsed?: number
  rowsParsed?: number
  rowsUnreadable?: number
  unreadableRows?: { code: string; pageNo: number; rowNo: number }[]
  unreadableRowsTruncated?: boolean
  confidence?: number
  threshold?: number
  warnings?: string[]
  order?: string
  [k: string]: unknown
}

/**
 * The parse quality as the API shows it. The stored report uses the parser's internal names; the public
 * wording says "unreadable" for rows the parser could not read, never a word that sounds like a decision.
 */
export function publicQualityReport(raw: unknown): PublicQuality {
  const r = { ...((raw ?? {}) as Record<string, unknown>) }
  if ('rowsRejected' in r) { r.rowsUnreadable = r.rowsRejected; delete r.rowsRejected }
  if ('rejections' in r) { r.unreadableRows = r.rejections; delete r.rejections }
  if ('rejectionsTruncated' in r) { r.unreadableRowsTruncated = r.rejectionsTruncated; delete r.rejectionsTruncated }
  if (Array.isArray(r.warnings)) r.warnings = (r.warnings as string[]).map(w => (w === 'ROWS_REJECTED' ? 'ROWS_UNREADABLE' : w))
  return r as PublicQuality
}

export interface ReportStatement {
  statementId: string
  bankDetected: string | null
  templateVersion: string | null
  accountMasked: string | null
  inputKind: string
  period: { start: string | null; end: string | null }
  pageCount: number | null
  parseConfidence: number | null
  applicationDate: string | null
  quality: PublicQuality
}

export interface ReportInput {
  statement: ReportStatement
  analysis: StatementAnalysis
  analysedAt: string
  integrity: IntegrityResult | null
  generatedAt: string
}

export interface NotEvaluatedItem { item: string; reason: string }

/** Things that could not be measured or checked, with the reason. */
export function notEvaluatedItems(analysis: StatementAnalysis, integrity: IntegrityResult | null): NotEvaluatedItem[] {
  const out: NotEvaluatedItem[] = []
  if (analysis.foir.reason) out.push({ item: 'foir', reason: analysis.foir.reason })
  if (analysis.income.verifiedMonthlyPaise === null) out.push({ item: 'verified_income', reason: 'NO_VERIFIED_INCOME' })
  if (analysis.balance.reason) out.push({ item: 'balance_behaviour', reason: analysis.balance.reason })
  if (!analysis.months.length) out.push({ item: 'monthly_series', reason: 'NO_TRANSACTIONS' })
  if (!integrity) out.push({ item: 'integrity', reason: 'NOT_COMPUTED' })
  else for (const r of integrity.detector_runs) if (r.status === 'not_evaluated') out.push({ item: `integrity.${r.detector}`, reason: r.reason ?? 'NOT_EVALUATED' })
  return out
}

/** Data completeness: what the figures rest on (no personal data: counts, shares and month labels). */
export function dataCompleteness(s: ReportStatement, analysis: StatementAnalysis, integrity: IntegrityResult | null) {
  const c = analysis.completeness
  return {
    monthsCovered: c.monthsCovered, fullMonths: c.fullMonths, partialMonths: c.partialMonths,
    rowsParsed: c.rows, rowsUnreadable: s.quality.rowsUnreadable ?? 0,
    pagesParsed: s.quality.pagesParsed ?? null, pagesTotal: s.pageCount,
    ocrPages: s.inputKind === 'scanned_pdf' ? (s.pageCount ?? 0) : 0,
    unclassifiedShare: c.unclassifiedShare, needsReviewShare: c.needsReviewShare, aiLabelledShare: c.aiLabelledShare, balanceRowsShare: c.balanceRowsShare,
    parseConfidence: c.parseConfidence,
    notEvaluated: notEvaluatedItems(analysis, integrity),
  }
}

export function integrityReportSection(i: IntegrityResult | null) {
  if (!i) {
    return { status: 'not_computed' as const, overallLevel: 'not_computed' as const, rule: null, countsBySeverity: { low: 0, medium: 0, high: 0 }, signalCount: 0, signals: [], whatToCheckManually: [],
      detectorsEvaluated: 0, detectorsNotEvaluated: 0, limitedCoverage: true, reference: null, methodology: null, notice: INTEGRITY_DISCLAIMER }
  }
  const s = i.integrity_summary
  return {
    status: 'completed' as const, overallLevel: s.overall_level, rule: s.rule, countsBySeverity: s.counts_by_severity, signalCount: s.signal_count,
    signals: i.signals.map(x => ({ signalCode: x.signal_code, severity: x.severity, explanation: x.explanation, possibleBenignCauses: x.possible_benign_causes, detector: x.detector })),
    whatToCheckManually: s.what_to_check_manually.map(x => ({ signalCode: x.signal_code, check: x.check })),
    detectorsEvaluated: s.detectors_evaluated, detectorsNotEvaluated: s.detectors_not_evaluated, limitedCoverage: s.limited_coverage,
    reference: { kind: i.reference.kind, time: i.reference.time }, methodology: i.methodology, notice: INTEGRITY_DISCLAIMER,
  }
}

export function buildReport(r: ReportInput) {
  const a = r.analysis
  const s = r.statement
  const integrity = integrityReportSection(r.integrity)
  const completeness = dataCompleteness(s, a, r.integrity)
  return {
    reportVersion: REPORT_VERSION,
    generatedAt: r.generatedAt,
    disclaimer: STATEMENT_DISCLAIMER,
    statement: { statementId: s.statementId, bankDetected: s.bankDetected, accountMasked: s.accountMasked, inputKind: s.inputKind, period: s.period, applicationDate: s.applicationDate },
    methodology: { analysis: a.methodology, integrity: r.integrity ? r.integrity.methodology : null },
    freshness: { analysedAt: r.analysedAt, statementPeriod: a.period, analysisMethodology: a.methodology },
    summary: {
      period: a.period, monthsCovered: completeness.monthsCovered, fullMonths: completeness.fullMonths, partialMonths: completeness.partialMonths,
      verifiedMonthlyIncomePaise: a.income.verifiedMonthlyPaise, salaryDetected: a.salary.detected,
      obligationsMonthlyPaise: a.obligations.totalMonthlyPaise, foir: a.foir.value, foirNotComputedReason: a.foir.reason, surplusMonthlyPaise: a.foir.surplusMonthlyPaise,
      averageMonthEndBalancePaise: a.averages.averageMonthEndBalancePaise, minimumBalancePaise: a.balance.minimum ? a.balance.minimum.balancePaise : null,
      daysBelowLowBalanceThreshold: a.balance.daysBelowThreshold, bounceAndReturnEvents: a.bounces.chequeBounces.count + a.bounces.mandateBounces.count + a.bounces.emiBounces.count,
      integrityLevel: integrity.overallLevel, notEvaluatedCount: completeness.notEvaluated.length,
    },
    income: {
      verifiedMonthlyPaise: a.income.verifiedMonthlyPaise, byKindMonthlyPaise: a.income.byKindMonthlyPaise,
      salary: { detected: a.salary.detected, verifiedMonthlyPaise: a.salary.verifiedMonthlyPaise, confidence: a.salary.confidence, method: a.salary.method,
        sources: a.salary.sources.map(x => ({ payerRef: x.payerRef, monthsWithCredit: x.monthsWithCredit, medianMonthlyPaise: x.medianMonthlyPaise, confidence: x.confidence, confidenceBand: x.confidenceBand, countedAsVerified: x.countedAsVerified, notCountedReason: x.notCountedReason })) },
      unverifiedCandidates: { count: a.income.unverifiedCandidates.count, totalPaise: a.income.unverifiedCandidates.totalPaise, monthlyAveragePaise: a.income.unverifiedCandidates.monthlyAveragePaise, reason: a.income.unverifiedCandidates.reason },
      possibleOwnTransfers: { count: a.income.possibleOwnTransfers.count, totalPaise: a.income.possibleOwnTransfers.totalPaise, countedAsIncome: a.income.possibleOwnTransfers.countedAsIncome },
    },
    obligations: {
      totalMonthlyPaise: a.obligations.totalMonthlyPaise, byTypeMonthlyPaise: a.obligations.byTypeMonthlyPaise, notCounted: a.obligations.notCounted,
      foir: { value: a.foir.value, obligationsMonthlyPaise: a.foir.obligationsMonthlyPaise, verifiedIncomeMonthlyPaise: a.foir.verifiedIncomeMonthlyPaise, surplusMonthlyPaise: a.foir.surplusMonthlyPaise, reason: a.foir.reason },
      items: a.obligations.items.map(o => ({ type: o.type, counterpartyRef: o.counterpartyRef, frequency: o.frequency, estimatedMonthlyPaise: o.estimatedMonthlyPaise, monthsPresent: o.monthsPresent, lastSeen: o.lastSeen,
        active: o.active, confidence: o.confidence, countedInFoir: o.countedInFoir, notCountedReason: o.notCountedReason })),
    },
    cashFlow: {
      monthly: a.months.map(m => ({ month: m.month, partial: m.partial, creditsPaise: m.creditsPaise, debitsPaise: m.debitsPaise, ownTransferCreditsPaise: m.ownTransferCreditsPaise, ownTransferDebitsPaise: m.ownTransferDebitsPaise,
        verifiedIncomePaise: m.verifiedIncomePaise, closingBalancePaise: m.closingBalancePaise, transactions: m.transactions })),
      averages: a.averages,
      balance: { available: a.balance.available, reason: a.balance.reason, lowBalanceThresholdPaise: a.balance.lowBalanceThresholdPaise, minimum: a.balance.minimum ? { balancePaise: a.balance.minimum.balancePaise, date: a.balance.minimum.date } : null,
        daysAssessed: a.balance.daysAssessed, daysBelowThreshold: a.balance.daysBelowThreshold, monthEnd: a.balance.monthEnd, monthEndTrend: a.balance.monthEndTrend },
      bounces: { chequeBounces: a.bounces.chequeBounces.count, mandateBounces: a.bounces.mandateBounces.count, emiBounces: a.bounces.emiBounces.count, returnCharges: a.bounces.returnCharges.count,
        minimumBalanceCharges: a.bounces.minimumBalanceCharges.count, penaltyCharges: a.bounces.penaltyCharges.count, interestCredits: a.bounces.interestCredits.count },
      cash: { depositsCount: a.cash.deposits.count, depositsPaise: a.cash.deposits.totalPaise, withdrawalsCount: a.cash.withdrawals.count, withdrawalsPaise: a.cash.withdrawals.totalPaise, depositShareOfCredits: a.cash.depositShareOfCredits, withdrawalShareOfDebits: a.cash.withdrawalShareOfDebits },
      largeTransactions: { thresholdPaise: a.largeTransactions.thresholdPaise, count: a.largeTransactions.count },
      unusualTransactions: { count: a.unusualTransactions.count, rule: a.unusualTransactions.rule },
      topCategories: a.categories.slice(0, 10),
    },
    integrity,
    parsingQuality: {
      parseConfidence: s.parseConfidence, bankDetected: s.bankDetected, templateVersion: s.templateVersion, inputKind: s.inputKind,
      pagesParsed: completeness.pagesParsed, pagesTotal: completeness.pagesTotal, ocrPages: completeness.ocrPages,
      rowsParsed: completeness.rowsParsed, rowsUnreadable: completeness.rowsUnreadable,
      unclassifiedShare: completeness.unclassifiedShare, needsReviewShare: completeness.needsReviewShare, aiLabelledShare: completeness.aiLabelledShare, balanceRowsShare: completeness.balanceRowsShare,
      warnings: s.quality.warnings ?? [], notEvaluated: completeness.notEvaluated,
      ocrNotice: s.inputKind === 'scanned_pdf' ? 'This statement was read with OCR, which is lower accuracy than a digital file: check figures against the source document.' : null,
    },
    assumptions: a.assumptions,
  }
}

export type StatementReport = ReturnType<typeof buildReport>
