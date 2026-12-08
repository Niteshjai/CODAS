// The labelled synthetic set (ADR 0014, Phase 3): precision and recall floors per detector, no high-severity
// signal on clean statements, the wording rule, and the evidence rule, over the output of every case.
//
// RESULTS ON SYNTHETIC DATA DO NOT PREDICT REAL-WORLD PERFORMANCE. These floors guard against a detector
// regressing on the cases it was written for; they say nothing about real statements.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { evaluateSet, renderEvalReport, scoreDetectors, type CaseOutcome } from './evaluate.js'
import { DETECTORS, signalCatalogue } from './registry.js'
import { evidenceIsClean } from './define.js'
import { buildIntegritySet } from '../../sandbox/statementIntegritySet.js'
import { STATEMENT_INTEGRITY_METHODOLOGY } from './methodology.js'

let outcomes: CaseOutcome[]
before(async () => { outcomes = await evaluateSet() })

const WORDING = /fraud|fake|forg(e|ed|ery)|verdict|approv|reject/i
const doc = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../docs/${rel}`, import.meta.url)), 'utf8')

test('the set is labelled: clean statements, benign look-alikes, and one variant for every anomaly the brief lists', () => {
  const cases = buildIntegritySet()
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length)
  assert.ok(cases.filter(c => c.group === 'clean').length >= 8)
  assert.ok(cases.filter(c => c.group === 'benign').length >= 2)
  const ids = new Set(cases.map(c => c.id))
  for (const id of ['broken_balance', 'edited_amount', 'duplicated_page', 'salary_inflated', 'salary_too_regular', 'round_tripping', 'circular_flow', 'window_dressing', 'cash_surge', 'date_disorder', 'future_date', 'sunday_cheque', 'templated_amounts', 'narration_shape_change',
    'pdf_consumer_editor', 'pdf_mod_gap', 'pdf_incremental', 'pdf_mixed_font', 'pdf_text_over_text', 'pdf_page_margin', 'pdf_page_image']) assert.ok(ids.has(id), id)
  // every signal code the detectors can raise has at least one positive case (nothing is untested by construction), except where documented
  const covered = new Set(cases.flatMap(c => c.expected))
  const untested = signalCatalogue().map(c => c.signal_code).filter(c => !covered.has(c))
  assert.deepEqual(untested.sort(), ['DATE_OUTSIDE_PERIOD', 'DUPLICATE_ROW_EXACT', 'NEAR_DUPLICATE_ROWS', 'PAGE_NUMBER_GAP', 'PDF_CREATED_BEFORE_PERIOD_END', 'PDF_DATES_INVERTED', 'PDF_METADATA_MISSING', 'PDF_TABLE_FONT_SIZE_VARIES', 'PERIOD_EDGE_GAP'].sort(),
    'the codes without a positive case in the synthetic set (covered by the unit tests only)')
})

test('precision and recall floors per detector on the synthetic set', () => {
  const { byDetector } = scoreDetectors(outcomes)
  assert.equal(byDetector.length, DETECTORS.length)
  for (const d of byDetector) {
    if (d.positives === 0) continue
    assert.ok(d.recall !== null && d.recall >= 0.9, `${d.detector} recall ${d.recall} (tp ${d.tp}, fn ${d.fn}, not evaluated on positives ${d.notEvaluatedOnPositive})`)
    assert.ok(d.precision !== null && d.precision >= 0.9, `${d.detector} precision ${d.precision} (tp ${d.tp}, fp ${d.fp})`)
  }
  assert.ok(byDetector.filter(d => d.positives > 0).length >= 20, 'nearly every detector has a positive case')
})

test('clean statements and benign look-alikes produce no high-severity signal (and, today, no signal at all)', () => {
  const clean = outcomes.filter(o => o.group === 'clean' || o.group === 'benign')
  assert.ok(clean.length >= 10)
  for (const o of clean) {
    assert.equal(o.highSignals, 0, `${o.id} has a high-severity signal`)
    assert.deepEqual(o.raised, [], `${o.id} raised ${o.raised.join(', ')}`)
    assert.equal(o.result.integrity_summary.overall_level, 'clear', o.id)
  }
})

test('every anomaly case raises its expected signals and the summary asks for review', () => {
  for (const o of outcomes.filter(o => o.group === 'data' || o.group === 'pdf')) {
    for (const e of o.expected) assert.ok(o.raised.includes(e), `${o.id} should raise ${e}, raised ${o.raised.join(', ') || 'nothing'}`)
    const s = o.result.integrity_summary
    assert.ok(s.signal_count >= o.expected.length)
    assert.ok(s.what_to_check_manually.length >= 1, o.id)
  }
  // the levels follow the documented rule
  const lvl = (id: string) => outcomes.find(o => o.id === id)!.result.integrity_summary.overall_level
  assert.equal(lvl('edited_amount'), 'review_strongly_suggested')
  assert.equal(lvl('broken_balance'), 'review_suggested')
  assert.equal(lvl('salary_too_regular'), 'clear', 'a single low signal stays below the review threshold')
})

test('not-evaluated detectors are listed with a reason: PDF detectors on CSV and XLSX, and on every statement the full list is present', () => {
  for (const o of outcomes) {
    assert.equal(o.result.detector_runs.length, DETECTORS.length, o.id)
    for (const r of o.result.detector_runs) if (r.status === 'not_evaluated') assert.match(r.reason ?? '', /^[A-Z_]+$/, `${o.id} ${r.detector}`)
  }
  const csv = outcomes.find(o => o.id === 'clean_csv_zenith')!
  assert.ok(csv.result.detector_runs.filter(r => r.group === 'pdf').every(r => r.status === 'not_evaluated' && r.reason === 'NOT_A_PDF'))
  const pdf = outcomes.find(o => o.id === 'clean_pdf_saffron')!
  assert.ok(pdf.result.detector_runs.filter(r => r.group === 'pdf').every(r => r.status === 'evaluated'), 'a digital PDF runs every PDF detector')
})

test('evidence holds ids, dates, amounts, positions and counts only: no narration, name or reference appears in any case\'s output', () => {
  const words = ['BLUEHILL', 'BIGBASKET', 'SWIGGY', 'ZOMATO', 'ANITA', 'SHARMA', 'KIRAN', 'BHARAT', 'LAKSHMI', 'DEEPAK', 'ENTERPRISES', 'MEHTA', 'GREENLEAF', 'SKYLINE', 'NIPPON', 'HDFC', 'RAVI', 'KUMAR', 'AMAZON', 'ASHA', 'NAIR', 'CHAI', 'REVERSAL ENTRY', 'Microsoft']
  for (const o of outcomes) {
    const json = JSON.stringify(o.result)
    for (const s of o.result.signals) assert.ok(evidenceIsClean(s.evidence), `${o.id} ${s.signal_code} evidence`)
    for (const w of words) assert.ok(!json.toLowerCase().includes(w.toLowerCase()), `${o.id} output contains "${w}"`)
    assert.ok(!/\d{10,}/.test(json), `${o.id} output contains a long number`)
    assert.ok(!/99900045672381|XX2381/.test(json), `${o.id} output names an account`)
  }
})

test('WORDING: no integrity output, signal catalogue or institution-facing document uses fraud / fake / forged / verdict / approve / reject', () => {
  for (const o of outcomes) assert.ok(!WORDING.test(JSON.stringify(o.result)), `${o.id} output: ${JSON.stringify(o.result).match(WORDING)?.[0]}`)
  assert.ok(!WORDING.test(JSON.stringify(signalCatalogue())), `catalogue: ${JSON.stringify(signalCatalogue()).match(WORDING)?.[0]}`)
  assert.ok(!WORDING.test(JSON.stringify(DETECTORS.map(d => ({ id: d.id, summary: d.summary, requires: d.requires })))))
  assert.ok(!WORDING.test(JSON.stringify(STATEMENT_INTEGRITY_METHODOLOGY)))
  for (const f of ['statement-integrity.md', 'statement-integrity-eval.md']) assert.ok(!WORDING.test(doc(f)), `${f}: ${doc(f).match(WORDING)?.[0]}`)
  assert.ok(!WORDING.test(renderEvalReport(outcomes)))
})

test('there is no verdict or decision in the output: only signals, a review level, counts and a checklist', () => {
  const keys = (v: unknown, acc = new Set<string>()): Set<string> => { if (Array.isArray(v)) v.forEach(x => keys(x, acc)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { acc.add(k); keys(x, acc) } return acc }
  const all = new Set<string>()
  for (const o of outcomes) keys(o.result, all)
  for (const bad of ['decision', 'outcome', 'recommendation', 'score', 'eligible', 'eligibility', 'risk_score']) assert.ok(!all.has(bad), bad)
  assert.deepEqual([...new Set(outcomes.map(o => o.result.integrity_summary.overall_level))].sort(), ['clear', 'review_strongly_suggested', 'review_suggested'])
})

test('the documents describe every signal the detectors can raise, and the eval report states the synthetic-data caveat', () => {
  const d = doc('statement-integrity.md')
  for (const c of signalCatalogue()) assert.ok(d.includes(c.signal_code), `docs/statement-integrity.md should document ${c.signal_code}`)
  for (const det of DETECTORS) assert.ok(d.includes(det.id), `docs/statement-integrity.md should name ${det.id}`)
  assert.match(doc('statement-integrity-eval.md'), /do not predict real-world performance/i)
  assert.match(d, /statement-integrity@1\.1\.0|statement-integrity.*1\.1\.0/)
})
