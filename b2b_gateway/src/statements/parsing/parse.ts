import type { InputKind, ParsedRow, ParsedStatement, QualityReport, StatementDoc } from '../types.js'
import { GENERIC_TEMPLATE, detectTemplate, type BankTemplate } from './templates.js'
import type { TableResult } from './table.js'

// Parse a statement document into rows plus a quality report.
//
// CONFIDENCE MODEL (documented in ADR 0014; thresholds are per org in statement_settings, default 0.80).
// Four components, each in [0, 1] or null when it cannot be measured:
//   rowQuality   share of candidate rows (a line with a date-shaped first column) that were accepted,
//                i.e. had a valid, in-range date and exactly one positive amount
//   headerMatch  share of header cells recognised as a known column role, scaled so 80% counts as 1
//   continuity   share of adjacent row pairs with balances where previous balance + credit - debit
//                equals the next balance (rows are first put in oldest-first order if the statement
//                lists newest first). The strongest evidence that amounts and signs were read right
//   totals       opening balance + all credits - all debits equals the closing balance, when both are
//                printed on the statement
// confidence = weighted mean of the available components (weights 0.40 / 0.20 / 0.30 / 0.10,
// renormalised over the available ones), times 0.9 when OCR supplied the text (0.8 when the OCR's own
// mean confidence is below 70). No rows, or no table header, means 0.
// Below the org's threshold the statement is NOT auto-accepted: it goes to needs_manual_review, with
// the rows kept for the reviewer. The parser never guesses to reach the threshold.

const WEIGHTS = { rowQuality: 0.4, headerMatch: 0.2, continuity: 0.3, totals: 0.1 } as const

export interface ParseOptions {
  inputKind: InputKind
  threshold: number
  maxRows: number
}

const r3 = (n: number) => Math.round(n * 1000) / 1000

export function continuity(rows: ParsedRow[], newestFirst: boolean): { checked: number; agree: number; disagreeing: ParsedRow[] } {
  let checked = 0
  let agree = 0
  const disagreeing: ParsedRow[] = []
  for (let i = 1; i < rows.length; i++) {
    // Oldest-first: this row's balance follows from the previous row's. Newest-first: the other way round
    const later = newestFirst ? rows[i - 1] : rows[i]
    const earlier = newestFirst ? rows[i] : rows[i - 1]
    if (later.balancePaise === null || earlier.balancePaise === null) continue
    checked++
    const expected = earlier.balancePaise + (later.creditPaise ?? 0) - (later.debitPaise ?? 0)
    if (expected === later.balancePaise) agree++
    else disagreeing.push(later)
  }
  return { checked, agree, disagreeing }
}

function runTemplate(template: BankTemplate, doc: StatementDoc, maxRows: number): TableResult & { templateWarnings: string[] } {
  return template.parse(doc, { maxRows })
}

const rowQualityOf = (t: TableResult) => (t.candidateRows > 0 ? t.rows.length / t.candidateRows : null)

export function parseStatementDoc(doc: StatementDoc, opts: ParseOptions): ParsedStatement {
  const picked = detectTemplate(doc)
  let template = picked.template
  let table = runTemplate(template, doc, opts.maxRows)
  let fellBack = false
  if (template.id !== 'generic' && (table.rows.length === 0 || (rowQualityOf(table) ?? 0) < 0.5)) {
    const generic = runTemplate(GENERIC_TEMPLATE, doc, opts.maxRows)
    if (generic.rows.length > table.rows.length) { template = GENERIC_TEMPLATE; table = generic; fellBack = true }
  }

  let rows = table.rows.map(r => ({ ...r, warnings: [...r.warnings] }))
  const warnings = [...table.templateWarnings]

  // Order: put the rows oldest-first when the balances only make sense the other way round
  const fwd = continuity(rows, false)
  const rev = continuity(rows, true)
  let order: QualityReport['order'] = 'oldest_first'
  if (rev.agree > fwd.agree && rev.agree >= Math.max(2, Math.ceil(rev.checked * 0.6))) {
    rows = rows.reverse()
    order = 'newest_first'
    warnings.push('ROWS_REORDERED_NEWEST_FIRST')
  }
  const cont = continuity(rows, false)
  for (const r of cont.disagreeing) {
    r.warnings.push('BALANCE_MISMATCH')
    r.rowConfidence = Math.min(r.rowConfidence, 0.6)
  }

  // Statement-level balances: printed ones win; otherwise taken from the first / last row's balance
  const first = rows[0]
  const last = rows[rows.length - 1]
  let opening = table.opening
  let closing = table.closing
  if (!opening && first?.balancePaise != null) {
    opening = { paise: first.balancePaise - (first.creditPaise ?? 0) + (first.debitPaise ?? 0), fromRow: false }
    warnings.push('OPENING_BALANCE_INFERRED')
  }
  if (!closing && last?.balancePaise != null) {
    closing = { paise: last.balancePaise, fromRow: false }
    warnings.push('CLOSING_BALANCE_FROM_LAST_ROW')
  }
  let totalsAgree: boolean | null = null
  if (table.opening && table.closing && rows.length) {
    const credits = rows.reduce((s, r) => s + (r.creditPaise ?? 0), 0)
    const debits = rows.reduce((s, r) => s + (r.debitPaise ?? 0), 0)
    totalsAgree = table.opening.paise + credits - debits === table.closing.paise
  }

  const dates = rows.map(r => r.transactionDate).sort()
  let periodStart = table.periodStart
  let periodEnd = table.periodEnd
  if (!periodStart && dates.length) {
    periodStart = dates[0]
    periodEnd = dates[dates.length - 1]
    warnings.push('PERIOD_FROM_TRANSACTIONS')
  }

  const components = {
    rowQuality: rowQualityOf(table),
    headerMatch: table.headerStrength === null ? null : Math.min(1, table.headerStrength / 0.8),
    continuity: cont.checked ? cont.agree / cont.checked : null,
    totals: totalsAgree === null ? null : totalsAgree ? 1 : 0,
  }
  let weighted = 0
  let weightSum = 0
  for (const [k, w] of Object.entries(WEIGHTS) as [keyof typeof WEIGHTS, number][]) {
    const v = components[k]
    if (v === null) continue
    weighted += v * w
    weightSum += w
  }
  let confidence = weightSum ? weighted / weightSum : 0
  if (table.noHeader) { confidence = 0; warnings.push('NO_TABLE_HEADER') }
  else if (!rows.length) { confidence = 0; warnings.push('NO_TRANSACTIONS_FOUND') }
  if (doc.ocr?.used) {
    confidence *= doc.ocr.meanConfidence !== null && doc.ocr.meanConfidence < 70 ? 0.8 : 0.9
    warnings.push('OCR_LOWER_ACCURACY')
  }
  if (table.rejectedCount) warnings.push('ROWS_REJECTED')
  if (cont.checked && cont.agree < cont.checked) warnings.push('BALANCE_CONTINUITY_BROKEN')
  if (!rows.some(r => r.balancePaise !== null)) warnings.push('NO_BALANCE_COLUMN')
  confidence = r3(confidence)

  const accountNumber = table.accountNumber ? table.accountNumber.replace(/[^A-Za-z0-9]/g, '').toUpperCase() : null
  const report: QualityReport = {
    template: { id: template.id, version: template.version, verifiedAgainstRealSamples: false, detectScore: picked.detection.score, evidence: picked.detection.evidence, fellBackToGeneric: fellBack },
    inputKind: opts.inputKind,
    pagesParsed: table.pagesWithRows,
    rowsParsed: rows.length,
    rowsRejected: table.rejectedCount,
    rejections: table.rejections,
    rejectionsTruncated: table.rejectedCount > table.rejections.length,
    ignoredLines: table.ignoredLines,
    repeatedHeaders: table.repeatedHeaders,
    continuationLines: table.continuationLines,
    headerRoles: table.headerRoles,
    order,
    balances: { pairsChecked: cont.checked, pairsAgree: cont.agree, openingFromRow: !!table.opening?.fromRow, closingFromRow: !!table.closing?.fromRow, totalsAgree },
    confidence,
    confidenceComponents: {
      rowQuality: components.rowQuality === null ? null : r3(components.rowQuality), headerMatch: components.headerMatch === null ? null : r3(components.headerMatch),
      continuity: components.continuity === null ? null : r3(components.continuity), totals: components.totals,
    },
    threshold: opts.threshold,
    warnings: [...new Set(warnings)],
  }
  return {
    rows, periodStart, periodEnd, openingBalancePaise: opening?.paise ?? null, closingBalancePaise: closing?.paise ?? null,
    accountMasked: accountNumber && accountNumber.length >= 4 ? `XX${accountNumber.slice(-4)}` : null, accountNumber,
    bankId: template.id, templateVersion: template.version, report,
  }
}

/** The status the confidence model implies. */
export const needsReview = (s: ParsedStatement): boolean => s.rows.length === 0 || s.report.confidence < s.report.threshold
