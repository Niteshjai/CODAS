import { createHash } from 'node:crypto'
import { counterpartyToken } from '../../ingest/normalise.js'
import { generateStatement } from '../../sandbox/statementFiles.js'
import { buildIntegritySet, kindOracle, type IntegrityCase } from '../../sandbox/statementIntegritySet.js'
import { TRUTH } from '../../sandbox/statementPersonas.js'
import { analyseStatement, type AnalysisRow } from '../analysis/engine.js'
import { parseStatementDoc } from '../parsing/parse.js'
import { statementFlags, withoutMonthNames } from '../rules.js'
import { extractPdf } from '../sandbox/pdf.js'
import { pdfPages } from '../sandbox/lines.js'
import { readCsv, readXlsx } from '../sandbox/tabular.js'
import type { ClassifiedTransaction } from '../store.js'
import type { DocPage, InputKind, PdfExtract, StatementDoc } from '../types.js'
import { buildIntegrityInput } from './input.js'
import { INTEGRITY_METHODOLOGY_LABEL } from './methodology.js'
import { scanPdfStructure } from './pdfStructure.js'
import { DETECTORS, runIntegrity, signalCatalogue } from './registry.js'
import type { Detector, IntegrityResult } from './types.js'

// Evaluation of the integrity detectors on the labelled synthetic set (src/sandbox/statementIntegritySet.ts).
//
// Every case is generated as a file, read back by the real parser (CSV, XLSX, or PDF through pdf.js),
// labelled by the persona answer key (a stand-in for the backend classifier), analysed by the Phase 2
// engine and run through every detector. The result is compared with the case's expected signals.
//
// RESULTS ON SYNTHETIC DATA DO NOT PREDICT REAL-WORLD PERFORMANCE: the set is small, it was written by
// the same people who tuned the thresholds, the anomalies are crude and isolated, and real statements
// have a variety this set does not.

export interface CaseOutcome {
  id: string
  group: IntegrityCase['group']
  description: string
  expected: string[]
  raised: string[]
  highSignals: number
  rowsParsed: number
  result: IntegrityResult
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

export async function evaluateCase(c: IntegrityCase): Promise<CaseOutcome> {
  const g = await generateStatement({ seed: c.seed, layout: c.layout, kind: c.fileKind, script: { openingPaise: c.openingPaise, rows: c.rows }, ...(c.pdf ? { pdf: c.pdf } : {}), ...(c.rowsPerPage ? { rowsPerPage: c.rowsPerPage } : {}) })
  let pages: DocPage[]
  let kind: StatementDoc['kind']
  let inputKind: InputKind
  let pdf: { extract: PdfExtract; structure: ReturnType<typeof scanPdfStructure> } | null = null
  if (c.fileKind === 'pdf') {
    const out = await extractPdf(new Uint8Array(g.bytes), { password: null, maxPages: 100, render: false, renderMaxPages: 0 })
    if (out.status !== 'ok') throw new Error(`case ${c.id}: pdf not readable (${out.status})`)
    pages = pdfPages(out.extract.pages); kind = 'pdf'; inputKind = 'digital_pdf'
    pdf = { extract: out.extract, structure: scanPdfStructure(new Uint8Array(g.bytes)) }
  } else if (c.fileKind === 'csv') {
    pages = readCsv(new Uint8Array(g.bytes), 50_000); kind = 'csv'; inputKind = 'csv'
  } else {
    pages = readXlsx(new Uint8Array(g.bytes), 50_000); kind = 'xlsx'; inputKind = 'xlsx'
  }
  const parsed = parseStatementDoc({ kind, pages }, { inputKind, threshold: 0.8, maxRows: 50_000 })
  const oracle = kindOracle(c.rows)

  // The answer key stands in for the backend classifier
  const narrations = new Map<string, string>()
  const rows: ClassifiedTransaction[] = parsed.rows.map((r, i) => {
    const id = `row-${String(i + 1).padStart(4, '0')}`
    narrations.set(id, r.narration)
    const dir = r.debitPaise ? 'debit' : 'credit'
    const label = oracle(r.narration) ? TRUTH[oracle(r.narration)!] : null
    const flags = new Set<string>(statementFlags(r.narration, dir, r.mode))
    if (label?.isRecurring) flags.add('recurring')
    if (label?.isEmi) flags.add('emi')
    const token = counterpartyToken(withoutMonthNames(r.narration))
    return {
      id, date: r.transactionDate, debitPaise: r.debitPaise, creditPaise: r.creditPaise, balancePaise: r.balancePaise, mode: r.mode, pageNo: r.pageNo, rowNo: r.rowNo,
      category: label?.category ?? (dir === 'credit' ? 'OTHER_INCOME' : 'OTHER_EXPENSE'), subcategory: label?.subcategory ?? 'Other', categoryGroup: label?.categoryGroup ?? (dir === 'credit' ? 'revenue' : 'expense'),
      confidence: label?.confidence ?? 20, classifiedBy: label?.layer ?? 'fallback', needsReview: (label?.confidence ?? 20) < 70, flags: [...flags], counterpartyHash: token ? sha(token) : null,
    }
  })
  const analysis = analyseStatement({
    rows: rows.map(r => ({ ...r }) satisfies AnalysisRow), periodStart: parsed.periodStart, periodEnd: parsed.periodEnd, openingBalancePaise: parsed.openingBalancePaise, closingBalancePaise: parsed.closingBalancePaise,
    order: 'oldest_first', parseConfidence: parsed.report.confidence, settings: { largeTxnThresholdPaise: null, lowBalanceThresholdPaise: null, countPossibleOwnTransfersAsIncome: false },
  })
  const input = buildIntegrityInput({
    rows, narrations, order: 'oldest_first', periodStart: parsed.periodStart, periodEnd: parsed.periodEnd, openingBalancePaise: parsed.openingBalancePaise, closingBalancePaise: parsed.closingBalancePaise,
    bankId: parsed.bankId, inputKind, referenceTime: c.referenceTime, rejections: parsed.report.rejections.map(r => ({ code: r.code, pageNo: r.pageNo, rowNo: r.rowNo })), analysis, pdf,
  })
  const result = runIntegrity(input)
  return {
    id: c.id, group: c.group, description: c.description, expected: c.expected, raised: [...new Set(result.signals.map(s => s.signal_code))],
    highSignals: result.signals.filter(s => s.severity === 'high').length, rowsParsed: parsed.rows.length, result,
  }
}

export async function evaluateSet(cases: IntegrityCase[] = buildIntegritySet()): Promise<CaseOutcome[]> {
  const out: CaseOutcome[] = []
  for (const c of cases) out.push(await evaluateCase(c))
  return out
}

// ---- scoring ----------------------------------------------------------------------------------

export interface Score { tp: number; fp: number; fn: number; tn: number; notEvaluatedOnPositive: number; precision: number | null; recall: number | null }
export interface DetectorScore extends Score { detector: string; version: string; group: 'pdf' | 'data'; positives: number }
export interface CodeScore extends Score { code: string; detector: string; positives: number }

function tally(flags: { positive: boolean; predicted: boolean; notEvaluated: boolean }[]): Score {
  let tp = 0, fp = 0, fn = 0, tn = 0, ne = 0
  for (const f of flags) {
    if (f.positive && f.predicted) tp++
    else if (f.positive) { fn++; if (f.notEvaluated) ne++ }
    else if (f.predicted) fp++
    else tn++
  }
  return { tp, fp, fn, tn, notEvaluatedOnPositive: ne, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null }
}

export function scoreDetectors(outcomes: CaseOutcome[], detectors: Detector[] = DETECTORS): { byDetector: DetectorScore[]; byCode: CodeScore[] } {
  const byDetector: DetectorScore[] = detectors.map(d => {
    const codes = new Set(Object.keys(d.signals))
    const flags = outcomes.map(o => ({
      positive: o.expected.some(e => codes.has(e)), predicted: o.result.signals.some(s => s.detector === d.id),
      notEvaluated: o.result.detector_runs.find(r => r.detector === d.id)?.status === 'not_evaluated',
    }))
    return { detector: d.id, version: d.version, group: d.group, positives: flags.filter(f => f.positive).length, ...tally(flags) }
  })
  const byCode: CodeScore[] = signalCatalogue(detectors).map(e => {
    const flags = outcomes.map(o => ({
      positive: o.expected.includes(e.signal_code), predicted: o.result.signals.some(s => s.signal_code === e.signal_code),
      notEvaluated: o.result.detector_runs.find(r => r.detector === e.detector)?.status === 'not_evaluated',
    }))
    return { code: e.signal_code, detector: e.detector, positives: flags.filter(f => f.positive).length, ...tally(flags) }
  })
  return { byDetector, byCode }
}

const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(0)}%`)

export function renderEvalReport(outcomes: CaseOutcome[]): string {
  const { byDetector, byCode } = scoreDetectors(outcomes)
  const clean = outcomes.filter(o => o.group === 'clean' || o.group === 'benign')
  const lines: string[] = []
  lines.push('# Statement integrity: evaluation on the synthetic set', '')
  lines.push(`Methodology \`${INTEGRITY_METHODOLOGY_LABEL}\`. Generated by \`npm run statements:eval-integrity\`; do not edit by hand.`, '')
  lines.push('> **Results on synthetic data do not predict real-world performance.** The set is small (' + outcomes.length + ' statements), invented, and was written by the same people who tuned the thresholds, so the numbers below measure whether each detector does what it was written to do on crude, isolated, injected anomalies. They say nothing about how often a detector fires on real statements, how many real irregularities it would miss, or how many genuine documents it would flag. Every threshold and heuristic list is marked `TODO(verify with real sample)`.', '')
  lines.push('## How the set was built', '')
  lines.push('- Clean statements (8) and benign look-alikes (2: a fixed salary on varying days; a modest bonus month and a round UPI credit on a Sunday): six months of a salaried customer as a fictional bank statement engine writes them, in CSV, XLSX and digital PDF, in the layouts of the five fictional sandbox banks. Salary varies a little in amount and day, as real payroll does.')
  lines.push('- One variant per injected anomaly (15 data-level, 9 PDF-level). Each case lists the signal codes that SHOULD be raised, written down from how the anomaly was injected, including its unavoidable side effects (an edited amount breaks the balance chain and the totals).')
  lines.push('- Every file is generated, read back by the real parser (CSV, XLSX, or PDF through pdf.js), labelled by the persona answer key (standing in for the backend classifier), analysed by the Phase 2 engine, then run through every detector. A detector counts as "raising" a case when it emits at least one signal.', '')
  lines.push('## Per detector', '')
  lines.push('Positive = the case expects one of the detector\'s signals. Not-evaluated counts as no prediction.', '')
  lines.push('| Detector | Group | Positives | TP | FP | FN | TN | Precision | Recall |', '|---|---|---|---|---|---|---|---|---|')
  for (const d of byDetector) lines.push(`| ${d.detector} | ${d.group} | ${d.positives} | ${d.tp} | ${d.fp} | ${d.fn} | ${d.tn} | ${pct(d.precision)} | ${pct(d.recall)} |`)
  lines.push('', '## Per signal code', '', '| Signal | Detector | Positives | TP | FP | FN | Precision | Recall |', '|---|---|---|---|---|---|---|---|')
  for (const c of byCode) lines.push(`| ${c.code} | ${c.detector} | ${c.positives} | ${c.tp} | ${c.fp} | ${c.fn} | ${pct(c.precision)} | ${pct(c.recall)} |`)
  lines.push('', '`n/a` means there was nothing to divide by: a detector with no positive case has no recall, and one that never fired has no precision. A signal with no positive case in the set is untested here, not good.', '')
  lines.push('## Clean statements and benign look-alikes', '')
  lines.push(`${clean.length} statements with nothing injected (8 clean, 2 benign look-alikes of an anomaly); high-severity signals on them: ${clean.reduce((s, o) => s + o.highSignals, 0)}; any signal: ${clean.filter(o => o.raised.length).length}.`, '')
  lines.push('## Cases', '', '| Case | Group | Expected | Raised | Overall level |', '|---|---|---|---|---|')
  for (const o of outcomes) lines.push(`| ${o.id} | ${o.group} | ${o.expected.join(', ') || '(none)'} | ${o.raised.join(', ') || '(none)'} | ${o.result.integrity_summary.overall_level} |`)
  lines.push('', '## Limits of this evaluation', '')
  lines.push('- Thresholds were tuned while building the set: the same data tuned and scored the detectors, so the scores are optimistic.')
  lines.push('- Real statements have natural variety (irregular salaries, bonuses, shared accounts, banks that format narrations in several ways) that the clean statements here do not have; expect false positives there. Each signal documents its benign causes.')
  lines.push('- The anomalies are injected one at a time. Real irregularities are subtler, combined, and made by people who know what checks exist.')
  lines.push('- Detectors that need a template expectation (producer, narration format) are exercised only on the five fictional banks. No real bank is covered.')
  lines.push('- The classifier is replaced by an answer key, so classification errors are not part of this evaluation.')
  lines.push('')
  return lines.join('\n')
}
