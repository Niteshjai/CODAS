// Unit tests of the document-integrity detectors (ADR 0014, Phase 3): each is pure, so each is tested on
// hand-written input, for a positive, a negative and its "not evaluated" cases. The labelled synthetic
// set (eval.test.ts) tests them end to end.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DETECTORS, runIntegrity, signalCatalogue } from './registry.js'
import { evidenceIsClean, defineDetector } from './define.js'
import { overallLevel, summarise } from './summary.js'
import { narrationShape } from './shape.js'
import { incrementalUpdates, scanPdfStructure } from './pdfStructure.js'
import { parsePdfDate } from './detectors/pdf.js'
import { balanceContinuity, balanceReconciliation, periodGaps } from './detectors/balances.js'
import { chequeHoliday, dateOrder, dateValidity } from './detectors/dates.js'
import { duplicateRows } from './detectors/duplicates.js'
import { templatedAmounts } from './detectors/amounts.js'
import { narrationFormat } from './detectors/narration.js'
import { salaryPattern } from './detectors/salary.js'
import { circularFlow, roundTrip } from './detectors/flows.js'
import { cashSurge, windowDressing } from './detectors/timing.js'
import { pdfDates, pdfFonts, pdfIncremental, pdfOverlap, pdfPageImages, pdfPageMargins, pdfPageSize, pdfProducer } from './detectors/pdf.js'
import { STATEMENT_INTEGRITY_METHODOLOGY as M } from './methodology.js'
import type { Detector, IntegrityInput, IntegrityRow } from './types.js'
import type { ExtractPage, PdfExtract, TextItem } from '../types.js'
import { appendIncrementalUpdate } from '../../sandbox/statementFiles.js'

let n = 0
const row = (date: string, o: Partial<IntegrityRow> = {}): IntegrityRow =>
  ({ id: `r${++n}`, date, debitPaise: null, creditPaise: null, balancePaise: null, mode: 'OTHER', pageNo: 1, rowNo: n, category: null, categoryGroup: null, classifiedBy: 'rules', flags: [], counterpartyHash: null, shape: null, ...o })
const input = (rows: IntegrityRow[], o: Partial<IntegrityInput> = {}): IntegrityInput => ({
  rows, periodStart: null, periodEnd: null, openingBalancePaise: null, closingBalancePaise: null, bankId: 'generic', inputKind: 'csv', referenceTime: '2026-10-02T09:00:00Z',
  rejections: [], salaryGroups: null, pdf: null, extraHolidays: [], ...o,
})
const run = (d: Detector, i: IntegrityInput) => d.run(i)
const codes = (d: Detector, i: IntegrityInput): string[] => { const o = run(d, i); assert.ok('signals' in o, `expected evaluated, got ${JSON.stringify(o)}`); return o.signals.map(s => s.signal_code) }
const notEvaluated = (d: Detector, i: IntegrityInput): string => { const o = run(d, i); assert.ok('notEvaluated' in o, 'expected not evaluated'); return o.notEvaluated }
const sevOf = (d: Detector, i: IntegrityInput) => { const o = run(d, i); assert.ok('signals' in o); return o.signals.map(s => s.severity) }
const hash = (c: string) => c.repeat(64).slice(0, 64)
const day = (offset: number, from = '2026-04-01') => new Date(Date.parse(`${from}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10)

// ---- balances --------------------------------------------------------------------------------------------------

test('balance_continuity: reports the first break, the count, and honours the tolerance', () => {
  const ok = [row('2026-04-01', { balancePaise: 100_000 }), row('2026-04-02', { debitPaise: 1_000, balancePaise: 99_000 }), row('2026-04-03', { creditPaise: 5_000, balancePaise: 104_000 }), row('2026-04-04', { debitPaise: 4_000, balancePaise: 100_000 })]
  assert.deepEqual(codes(balanceContinuity, input(ok)), [])
  const bad = ok.map(r => ({ ...r }))
  bad[2].balancePaise = 108_000
  const o = run(balanceContinuity, input(bad))
  assert.ok('signals' in o)
  const ev = o.signals[0].evidence as { first_break: { row_id: string; expected_balance_paise: number; actual_balance_paise: number }; break_count: number }
  assert.equal(ev.break_count, 2, 'a wrong balance breaks the chain into and out of the row')
  assert.equal(ev.first_break.row_id, bad[2].id)
  assert.equal(ev.first_break.expected_balance_paise, 104_000)
  assert.equal(ev.first_break.actual_balance_paise, 108_000)
  assert.deepEqual(sevOf(balanceContinuity, input(bad)), ['medium'])
  const slightly = ok.map(r => ({ ...r })); slightly[1].balancePaise = 99_001
  slightly[2].balancePaise = 104_001
  slightly[3].balancePaise = 100_001
  assert.deepEqual(codes(balanceContinuity, input(slightly)), [], 'one paise of drift is within the tolerance')
  const many = Array.from({ length: 8 }, (_, i) => row(day(i), { creditPaise: 100, balancePaise: 1_000 + i * 100 + (i % 2 ? 500 : 0) }))
  assert.deepEqual(sevOf(balanceContinuity, input(many)), ['high'], 'three or more breaks is high')
  assert.equal(notEvaluated(balanceContinuity, input([row('2026-04-01'), row('2026-04-02')])), 'TOO_FEW_BALANCES')
})

test('balance_reconciliation: opening + credits - debits against closing; not evaluated without balances', () => {
  const rows = [row('2026-04-02', { creditPaise: 50_000 }), row('2026-04-03', { debitPaise: 20_000 })]
  assert.deepEqual(codes(balanceReconciliation, input(rows, { openingBalancePaise: 100_000, closingBalancePaise: 130_000 })), [])
  const o = run(balanceReconciliation, input(rows, { openingBalancePaise: 100_000, closingBalancePaise: 135_000 }))
  assert.ok('signals' in o)
  assert.equal((o.signals[0].evidence as { difference_paise: number }).difference_paise, 5_000)
  assert.deepEqual(sevOf(balanceReconciliation, input(rows, { openingBalancePaise: 100_000, closingBalancePaise: 135_000 })), ['medium'])
  assert.deepEqual(sevOf(balanceReconciliation, input(rows, { openingBalancePaise: 100_000, closingBalancePaise: 3_000_000 })), ['high'])
  assert.equal(notEvaluated(balanceReconciliation, input(rows)), 'BALANCES_NOT_AVAILABLE')
})

test('period_gaps: long quiet stretches, period edges, a balance jump at a page boundary, pages without rows', () => {
  const dense = Array.from({ length: 10 }, (_, i) => row(day(i * 3)))
  assert.deepEqual(codes(periodGaps, input(dense, { periodStart: '2026-04-01', periodEnd: day(27) })), [])
  const gappy = [...dense.slice(0, 5), ...dense.slice(5).map((r, i) => ({ ...r, id: `g${i}`, date: day(60 + i * 3) }))]
  assert.deepEqual(codes(periodGaps, input(gappy)), ['TRANSACTION_GAP'])
  assert.deepEqual(codes(periodGaps, input(dense, { periodStart: '2026-01-01', periodEnd: day(27) })), ['PERIOD_EDGE_GAP'])
  // one out-of-order row is not a gap
  const shuffled = dense.map(r => ({ ...r })); shuffled[5].date = day(0)
  assert.deepEqual(codes(periodGaps, input(shuffled)), [])
  // page boundary and page numbers (PDF)
  const paged = [row('2026-04-01', { pageNo: 1, balancePaise: 1000 }), row('2026-04-02', { pageNo: 1, creditPaise: 100, balancePaise: 1100 }), row('2026-04-03', { pageNo: 2, creditPaise: 100, balancePaise: 5000 }), row('2026-04-04', { pageNo: 4, creditPaise: 100, balancePaise: 5100 })]
  const got = codes(periodGaps, input(paged, { inputKind: 'digital_pdf' }))
  assert.ok(got.includes('BALANCE_JUMP_AT_PAGE_BOUNDARY') && got.includes('PAGE_NUMBER_GAP'))
  assert.ok(!codes(periodGaps, input(paged, { inputKind: 'csv' })).some(c => c.startsWith('BALANCE_JUMP') || c === 'PAGE_NUMBER_GAP'), 'page checks are for PDFs')
  assert.equal(notEvaluated(periodGaps, input(dense.slice(0, 2))), 'TOO_FEW_ROWS')
})

// ---- dates -----------------------------------------------------------------------------------------------------

test('date_order: counts rows dated before the row above, severity by count', () => {
  assert.deepEqual(codes(dateOrder, input([row('2026-04-01'), row('2026-04-02'), row('2026-04-02')])), [])
  assert.deepEqual(sevOf(dateOrder, input([row('2026-04-05'), row('2026-04-02'), row('2026-04-06')])), ['low'])
  const three = [row('2026-04-05'), row('2026-04-02'), row('2026-04-09'), row('2026-04-03'), row('2026-04-10'), row('2026-04-04')]
  assert.deepEqual(sevOf(dateOrder, input(three)), ['medium'])
  assert.equal(notEvaluated(dateOrder, input([row('2026-04-05')])), 'TOO_FEW_ROWS')
})

test('date_validity: after the upload time, impossible dates (rejections), outside the stated period', () => {
  const rows = [row('2026-09-30'), row('2026-10-02'), row('2026-10-03')]
  assert.deepEqual(codes(dateValidity, input(rows.slice(0, 2))), [], 'the upload day and the day after are within the tolerance')
  const o = run(dateValidity, input([row('2026-09-30'), row('2026-10-09'), row('2026-10-12')]))
  assert.ok('signals' in o)
  assert.equal(o.signals[0].signal_code, 'DATE_AFTER_UPLOAD')
  assert.deepEqual((o.signals[0].evidence as Record<string, unknown>).reference_kind, 'upload_time', 'says what the reference is')
  const imp = input([row('2026-04-01')], { rejections: [{ code: 'INVALID_DATE', pageNo: 1, rowNo: 7 }, { code: 'INVALID_AMOUNT', pageNo: 1, rowNo: 8 }] })
  assert.deepEqual(codes(dateValidity, imp), ['DATE_IMPOSSIBLE'])
  assert.equal(((run(dateValidity, imp) as unknown as { signals: { evidence: { rows: number } }[] }).signals[0].evidence).rows, 1, 'only date rejections count')
  assert.deepEqual(codes(dateValidity, input([row('2026-03-01'), row('2026-04-02')], { periodStart: '2026-04-01', periodEnd: '2026-04-30' })), ['DATE_OUTSIDE_PERIOD'])
  assert.equal(notEvaluated(dateValidity, input([])), 'NO_ROWS')
})

test('cheque_clearing_day: Sundays and the 2nd / 4th Saturday only; other holidays come from the input and start empty', () => {
  const chq = (date: string) => row(date, { creditPaise: 10_000, mode: 'CHEQUE', flags: ['cheque'] })
  // 2026-06-14 is a Sunday; 2026-07-11 the 2nd Saturday; 2026-07-04 the 1st Saturday; 2026-07-25 the 4th Saturday; 2026-06-09 a Tuesday
  assert.deepEqual(codes(chequeHoliday, input([chq('2026-06-09'), chq('2026-07-04')])), [], 'a weekday and a 1st Saturday are ordinary')
  const o = run(chequeHoliday, input([chq('2026-06-14'), chq('2026-07-11'), chq('2026-07-25')]))
  assert.ok('signals' in o)
  assert.deepEqual((o.signals[0].evidence as { reasons: string[] }).reasons, ['sunday', 'saturday_2', 'saturday_4'])
  assert.equal(o.signals[0].severity, 'high', 'more than two rows')
  assert.deepEqual(sevOf(chequeHoliday, input([chq('2026-06-14')])), ['medium'])
  assert.deepEqual(codes(chequeHoliday, input([row('2026-06-14', { creditPaise: 10_000, mode: 'UPI' })])), [], 'only cheques')
  assert.deepEqual(codes(chequeHoliday, input([chq('2026-06-09')], { extraHolidays: ['2026-06-09'] })), ['CHEQUE_CLEARING_NON_BANKING_DAY'], 'a configured holiday counts')
  assert.deepEqual([...M.holidays.defaultExtraHolidays], [], 'no holiday list is shipped')
})

// ---- duplicates, templating, narration -----------------------------------------------------------------------

test('duplicate_rows: a repeated run, identical rows including the balance, near-duplicates', () => {
  const mk = (i: number) => row(day(Math.floor(i / 2)), { debitPaise: 100 * (i + 1), counterpartyHash: hash(String(i % 10)), balancePaise: 1_000_000 - i * 100 })
  const base = Array.from({ length: 20 }, (_, i) => mk(i))
  assert.deepEqual(codes(duplicateRows, input(base)), [])
  const repeated = [...base, ...base.slice(4, 14).map(r => ({ ...r, id: `d${r.id}` }))]
  const o = run(duplicateRows, input(repeated))
  assert.ok('signals' in o)
  assert.equal(o.signals[0].signal_code, 'DUPLICATE_ROW_RUN')
  assert.equal(o.signals[0].severity, 'high', '10 or more rows')
  assert.equal((o.signals[0].evidence as { longest_run_rows: number }).longest_run_rows, 10)
  const short = [...base, ...base.slice(4, 9).map(r => ({ ...r, id: `s${r.id}` }))]
  assert.deepEqual(sevOf(duplicateRows, input(short)), ['medium'])
  // exact duplicate (balance included) outside a run
  const dup = [...base.slice(0, 5), { ...base[3], id: 'dup' }]
  assert.ok(codes(duplicateRows, input(dup)).includes('DUPLICATE_ROW_EXACT'))
  // near duplicates: same date, amount and counterparty, different balances, three groups
  const nd = Array.from({ length: 6 }, (_, g) => [row(day(g), { debitPaise: 5_000, counterpartyHash: hash('a'), balancePaise: 900_000 - g * 20_000 }), row(day(g), { debitPaise: 5_000, counterpartyHash: hash('a'), balancePaise: 895_000 - g * 20_000 })]).flat()
  assert.deepEqual(codes(duplicateRows, input(nd)), ['NEAR_DUPLICATE_ROWS'])
  assert.equal(notEvaluated(duplicateRows, input([row('2026-04-01')])), 'TOO_FEW_ROWS')
})

test('templated_amounts: the same exact credit from many counterparties; mostly round credits; recurring and salary left out', () => {
  const cr = (i: number, amount: number, o: Partial<IntegrityRow> = {}) => row(day(i), { creditPaise: amount, category: 'TRANSFERS', counterpartyHash: hash(String.fromCharCode(97 + i)), ...o })
  const same = Array.from({ length: 6 }, (_, i) => cr(i, 4_900_000))
  assert.deepEqual(codes(templatedAmounts, input(same)), ['REPEATED_AMOUNT_PATTERN', 'ROUND_AMOUNT_PATTERN'])
  assert.deepEqual(sevOf(templatedAmounts, input(same)), ['low', 'low'])
  const varied = Array.from({ length: 8 }, (_, i) => cr(i, 1_234_567 + i * 9_111))
  assert.deepEqual(codes(templatedAmounts, input(varied)), [])
  const one = Array.from({ length: 6 }, (_, i) => cr(i, 4_900_000, { counterpartyHash: hash('z') }))
  assert.ok(!codes(templatedAmounts, input(one)).includes('REPEATED_AMOUNT_PATTERN'), 'one payer repeating is a recurring payment, not a template')
  const salary = Array.from({ length: 6 }, (_, i) => cr(i, 6_200_000, { category: 'SALARY' }))
  assert.equal(notEvaluated(templatedAmounts, input(salary)), 'TOO_FEW_CREDITS')
  const flagged = Array.from({ length: 6 }, (_, i) => cr(i, 4_900_000, { flags: ['recurring'] }))
  assert.equal(notEvaluated(templatedAmounts, input(flagged)), 'TOO_FEW_CREDITS')
})

test('narration shapes carry structure only, never words', () => {
  const s = narrationShape('UPI-RAVI KUMAR-RENT APR-123456789012', 'UPI')!
  assert.equal(s.delimiter, '-'); assert.equal(s.modePrefixed, true); assert.equal(s.tail, 'N'); assert.equal(s.segments, 4)
  assert.match(s.key, /^[0-9a-f]{8}$/)
  assert.ok(!JSON.stringify(s).includes('RAVI'))
  assert.equal(narrationShape('ATM WDL MG ROAD 1234', 'ATM')!.delimiter, 'space')
  assert.equal(narrationShape('UPI/RAVI/RENT', 'UPI')!.delimiter, '/')
  assert.equal(narrationShape('   ', 'UPI'), null)
})

test('narration_format: a format shift within one mode (generic: within-statement; fictional: against the template)', () => {
  const upi = (i: number, narration: string, bank: string | null = null) => row(day(i), { mode: 'UPI', debitPaise: 100, shape: narrationShape(narration, 'UPI'), ...(bank ? {} : {}) })
  const hyphen = (i: number) => upi(i, `UPI-SHOP${i}-PAYMENT-12345678901${i}`)
  const slash = (i: number) => upi(i, `UPI/SHOP${i}/PAYMENT/12345678901${i}`)
  const consistent = Array.from({ length: 12 }, (_, i) => hyphen(i))
  assert.deepEqual(codes(narrationFormat, input(consistent)), [])
  const shifted = [...Array.from({ length: 8 }, (_, i) => hyphen(i)), ...Array.from({ length: 5 }, (_, i) => slash(8 + i))]
  const g = run(narrationFormat, input(shifted, { bankId: 'generic' }))
  assert.ok('signals' in g)
  assert.equal(g.signals[0].signal_code, 'NARRATION_FORMAT_SHIFT')
  assert.equal((g.signals[0].evidence as { basis: string }).basis, 'within_statement')
  assert.deepEqual(sevOf(narrationFormat, input(shifted, { bankId: 'generic' })), ['medium'])
  const f = run(narrationFormat, input(shifted, { bankId: 'zenith' }))
  assert.ok('signals' in f)
  assert.equal((f.signals[0].evidence as { basis: string }).basis, 'template_expectation')
  // alternating formats are not a shift
  const mixed = Array.from({ length: 12 }, (_, i) => (i % 3 === 2 ? slash(i) : hyphen(i)))
  assert.deepEqual(codes(narrationFormat, input(mixed)), [])
  // an all-slash statement is consistent in itself, but not what a fictional template writes
  const allSlash = Array.from({ length: 12 }, (_, i) => slash(i))
  assert.deepEqual(codes(narrationFormat, input(allSlash, { bankId: 'generic' })), [])
  assert.deepEqual(codes(narrationFormat, input(allSlash, { bankId: 'zenith' })), ['NARRATION_FORMAT_SHIFT'])
  assert.equal(notEvaluated(narrationFormat, input(consistent.map(r => ({ ...r, shape: null })))), 'NARRATION_SHAPES_UNAVAILABLE')
  assert.equal(notEvaluated(narrationFormat, input(consistent.slice(0, 4))), 'TOO_FEW_ROWS_PER_MODE')
})

test('salary_pattern: a spike against the same payer, identical amounts on the same day; not evaluated without Phase 2', () => {
  const months = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08']
  const mk = (amounts: number[], dayOf: (i: number) => number) => months.map((m, i) => row(`${m}-${String(dayOf(i)).padStart(2, '0')}`, { creditPaise: amounts[i], category: 'SALARY' }))
  const groups = (rows: IntegrityRow[]) => [{ payerRef: 'abc123', transactionIds: rows.map(r => r.id) }]
  const varied = mk([6_200_000, 6_150_000, 6_240_000, 6_180_000, 6_210_000], i => 1 + (i % 3))
  assert.deepEqual(codes(salaryPattern, input(varied, { salaryGroups: groups(varied) })), [])
  const spike = mk([6_200_000, 6_150_000, 16_000_000, 6_180_000, 6_210_000], i => 1 + (i % 3))
  const o = run(salaryPattern, input(spike, { salaryGroups: groups(spike) }))
  assert.ok('signals' in o)
  assert.equal(o.signals[0].signal_code, 'SALARY_AMOUNT_SPIKE')
  assert.equal(o.signals[0].severity, 'medium')
  const huge = mk([6_200_000, 6_150_000, 29_000_000, 6_180_000, 6_210_000], i => 1 + (i % 3))
  assert.deepEqual(sevOf(salaryPattern, input(huge, { salaryGroups: groups(huge) })), ['high'])
  const fixed = mk([6_200_000, 6_200_000, 6_200_000, 6_200_000, 6_200_000], () => 1)
  assert.deepEqual(codes(salaryPattern, input(fixed, { salaryGroups: groups(fixed) })), ['SALARY_TOO_REGULAR'])
  const fixedVaryingDay = mk([6_200_000, 6_200_000, 6_200_000, 6_200_000, 6_200_000], i => 1 + (i % 3))
  assert.deepEqual(codes(salaryPattern, input(fixedVaryingDay, { salaryGroups: groups(fixedVaryingDay) })), [], 'a fixed salary paid on varying days is ordinary')
  assert.equal(notEvaluated(salaryPattern, input(varied)), 'ANALYSIS_UNAVAILABLE')
  assert.equal(notEvaluated(salaryPattern, input(varied, { salaryGroups: [] })), 'NO_SALARY_DETECTED')
  assert.equal(notEvaluated(salaryPattern, input(varied.slice(0, 2), { salaryGroups: groups(varied.slice(0, 2)) })), 'SALARY_PAYER_SEEN_IN_TOO_FEW_MONTHS')
})

// ---- flows and timing ------------------------------------------------------------------------------------------

test('round_trip: credit then near-equal debit within the window; severity by counterparty; own transfers and salary excluded', () => {
  const pair = (d: number, a: number, b: number, cp1 = 'a', cp2 = 'a', o: Partial<IntegrityRow> = {}) => [row(day(d), { creditPaise: a, counterpartyHash: hash(cp1), ...o }), row(day(d + 1), { debitPaise: b, counterpartyHash: hash(cp2), ...o })]
  assert.deepEqual(codes(roundTrip, input(pair(0, 5_000_000, 4_950_000, 'a', 'b'))), ['ROUND_TRIP_PAIR'])
  assert.deepEqual(sevOf(roundTrip, input(pair(0, 5_000_000, 4_950_000, 'a', 'b'))), ['low'])
  assert.deepEqual(sevOf(roundTrip, input(pair(0, 5_000_000, 4_950_000))), ['medium'])
  assert.deepEqual(sevOf(roundTrip, input([...pair(0, 5_000_000, 4_950_000), ...pair(10, 6_000_000, 5_900_000), ...pair(20, 7_000_000, 6_900_000)])), ['high'])
  assert.deepEqual(codes(roundTrip, input(pair(0, 5_000_000, 3_000_000))), [], 'not near-equal')
  assert.deepEqual(codes(roundTrip, input([row(day(0), { creditPaise: 5_000_000 }), row(day(9), { debitPaise: 5_000_000 })])), [], 'outside the window')
  assert.equal(notEvaluated(roundTrip, input(pair(0, 5_000_000, 4_950_000, 'a', 'a', { flags: ['own_transfer'] }))), 'NO_CREDITS_ABOVE_MINIMUM', 'own-account transfers are left out')
  assert.equal(notEvaluated(roundTrip, input([row(day(0), { creditPaise: 100 })])), 'NO_CREDITS_ABOVE_MINIMUM')
})

test('circular_flow: two to four counterparties that both send and receive similar totals, alternating; one counterparty is a round trip, not a circle', () => {
  const flows = (set: string[], rounds = 3) => Array.from({ length: rounds }, (_, k) => set.flatMap((cp, j) => [
    row(day(k * 30 + j * 10), { creditPaise: 10_000_000, counterpartyHash: hash(cp) }), row(day(k * 30 + j * 10 + 5), { debitPaise: 9_700_000, counterpartyHash: hash(set[(j + 1) % set.length]) }),
  ])).flat()
  assert.deepEqual(codes(circularFlow, input(flows(['a', 'b']))), ['CIRCULAR_FLOW'])
  assert.deepEqual(codes(circularFlow, input(flows(['a']))), [], 'one counterparty')
  assert.deepEqual(codes(circularFlow, input(flows(['a', 'b', 'c', 'd', 'e']))), [], 'too many counterparties to be "a small set"')
  const oneWay = Array.from({ length: 6 }, (_, i) => row(day(i * 5), { creditPaise: 10_000_000, counterpartyHash: hash(i % 2 ? 'a' : 'b') }))
  assert.deepEqual(codes(circularFlow, input(oneWay)), [])
  const lopsided = flows(['a', 'b']).map(r => (r.debitPaise ? { ...r, debitPaise: 2_000_000 } : r))
  assert.deepEqual(codes(circularFlow, input(lopsided)), [], 'credits and debits must be of similar size')
  assert.equal(notEvaluated(circularFlow, input([row(day(0), { creditPaise: 1 })])), 'NO_COUNTERPARTIES')
})

test('window_dressing: non-salary credits in the last week against the earlier weeks; salary left out; short statements not evaluated', () => {
  const weekly = Array.from({ length: 12 }, (_, i) => row(day(i * 7 + 2), { creditPaise: 300_000, category: 'TRANSFERS' }))
  const end = day(12 * 7)
  const spike = [row(day(12 * 7 - 3), { creditPaise: 14_000_000, category: 'OTHER_INCOME' })]
  assert.deepEqual(codes(windowDressing, input(weekly, { periodEnd: end })), [])
  const o = run(windowDressing, input([...weekly, ...spike], { periodEnd: end }))
  assert.ok('signals' in o)
  assert.equal(o.signals[0].signal_code, 'INCOME_SPIKE_BEFORE_END')
  assert.equal(o.signals[0].severity, 'high')
  assert.deepEqual(codes(windowDressing, input([...weekly, row(day(12 * 7 - 3), { creditPaise: 14_000_000, category: 'SALARY' })], { periodEnd: end })), [], 'month-end salary is not a spike')
  assert.deepEqual(codes(windowDressing, input([...weekly, row(day(12 * 7 - 3), { creditPaise: 400_000, category: 'OTHER_INCOME' })], { periodEnd: end })), [], 'below the minimum amount')
  assert.equal(notEvaluated(windowDressing, input(weekly.slice(0, 3), { periodEnd: day(21) })), 'PERIOD_TOO_SHORT')
})

test('cash_surge: deposits in the 30 days before the UPLOAD time (no application date exists); not evaluated when the statement does not reach it', () => {
  const cash = (d: string, a: number) => row(d, { creditPaise: a, flags: ['cash_deposit'] })
  const rows = [row('2026-06-01', { creditPaise: 100 }), cash('2026-06-10', 1_500_000), cash('2026-09-08', 6_000_000), cash('2026-09-15', 4_500_000), cash('2026-09-25', 7_000_000), row('2026-09-30', { creditPaise: 100 })]
  const o = run(cashSurge, input(rows))
  assert.ok('signals' in o)
  assert.equal(o.signals[0].signal_code, 'CASH_DEPOSIT_SURGE')
  const ev = o.signals[0].evidence as Record<string, unknown>
  assert.equal(ev.reference_kind, 'upload_time')
  assert.equal(ev.reference_date, '2026-10-02')
  assert.match(o.signals[0].explanation, /upload time/)
  assert.deepEqual(codes(cashSurge, input(rows.filter(r => r.id !== rows[3].id && r.id !== rows[4].id))), [], 'fewer than three deposits')
  assert.deepEqual(codes(cashSurge, input([cash('2026-06-10', 1_500_000), cash('2026-07-10', 1_500_000), cash('2026-08-10', 1_500_000), cash('2026-09-10', 1_500_000), cash('2026-09-20', 1_500_000), cash('2026-09-28', 1_500_000), row('2026-09-30', { creditPaise: 1 })])), [], 'a steady habit is not a surge')
  assert.equal(notEvaluated(cashSurge, input(rows, { referenceTime: '2027-03-01T00:00:00Z' })), 'WINDOW_NOT_COVERED')
})

// ---- PDF -------------------------------------------------------------------------------------------------------

const item = (s: string, x: number, y: number, o: Partial<TextItem> = {}): TextItem => ({ s, x, y, w: Math.max(8, s.length * 3.2), h: 7, f: 'g_d0_f1', ...o })
const tableRow = (y: number, o: { amountFont?: string; amountSize?: number; dx?: number } = {}): TextItem[] => [
  item('01/04/26', 36 + (o.dx ?? 0), y), item('UPI-SOME-NARRATION', 88 + (o.dx ?? 0), y), item('1,200.00', 312 + (o.dx ?? 0), y, { f: o.amountFont ?? 'g_d0_f1', h: o.amountSize ?? 7 }), item('52,000.00 Cr', 448 + (o.dx ?? 0), y),
]
const page = (pageNo: number, items: TextItem[], extra: Partial<ExtractPage> = {}): ExtractPage => ({ pageNo, width: 595.28, height: 841.89, items, ...extra })
const pagesOf = (count: number, rowsPer = 12, mod?: (p: number, r: number) => Parameters<typeof tableRow>[1]) =>
  Array.from({ length: count }, (_, p) => page(p + 1, Array.from({ length: rowsPer }, (_, r) => tableRow(700 - r * 11, mod?.(p + 1, r)).map(i => ({ ...i }))).flat()))
const extractOf = (pages: ExtractPage[], meta: Partial<PdfExtract['meta']> = {}): PdfExtract =>
  ({ version: 1, kind: 'pdf', pageCount: pages.length, meta: { producer: 'Saffron Statement Engine 1.0', creator: 'Saffron Statement Engine 1.0', creationDate: 'D:20261001000000Z', modDate: null, encrypted: false, ...meta }, pages, renderedPages: [] })
const pdfIn = (e: PdfExtract, o: Partial<IntegrityInput> = {}) => input([], { bankId: 'saffron', inputKind: 'digital_pdf', periodEnd: '2026-09-28', pdf: { extract: e, structure: { eof_count: 1, startxref_count: 1, prev_count: 0, xref_stream_count: 0, linearized: false, size_bytes: 1000 } }, ...o })

test('PDF detectors are not evaluated for CSV and XLSX input', () => {
  for (const d of [pdfProducer, pdfDates, pdfIncremental, pdfFonts, pdfOverlap, pdfPageSize, pdfPageMargins, pdfPageImages]) assert.equal(notEvaluated(d, input([row('2026-04-01')])), 'NOT_A_PDF', d.id)
})

test('pdf_producer: consumer editors, a mismatch with the fictional template, missing metadata (low at most); an unknown bank is never flagged for a mismatch', () => {
  assert.deepEqual(codes(pdfProducer, pdfIn(extractOf(pagesOf(1)))), [])
  const word = pdfIn(extractOf(pagesOf(1), { producer: 'Microsoft Word', creator: 'Microsoft Word' }))
  assert.deepEqual(codes(pdfProducer, word), ['PDF_PRODUCER_CONSUMER_EDITOR', 'PDF_PRODUCER_UNEXPECTED'])
  assert.deepEqual(sevOf(pdfProducer, word), ['high', 'medium'])
  const unknownBank = pdfIn(extractOf(pagesOf(1), { producer: 'ilovepdf', creator: null }), { bankId: 'generic' })
  assert.deepEqual(codes(pdfProducer, unknownBank), ['PDF_PRODUCER_CONSUMER_EDITOR'])
  assert.deepEqual(sevOf(pdfProducer, unknownBank), ['medium'], 'an editor alone is medium when no template expectation exists')
  assert.deepEqual(codes(pdfProducer, pdfIn(extractOf(pagesOf(1), { producer: 'Some Other Engine 9' }), { bankId: 'generic' })), [], 'an unknown producer of an unknown bank says nothing')
  const none = pdfIn(extractOf(pagesOf(1), { producer: null, creator: null }))
  assert.deepEqual(codes(pdfProducer, none), ['PDF_METADATA_MISSING'])
  assert.deepEqual(sevOf(pdfProducer, none), ['low'])
  const ev = (run(pdfProducer, word) as unknown as { signals: { evidence: Record<string, unknown> }[] }).signals[0].evidence
  assert.ok(!JSON.stringify(ev).includes('Microsoft'), 'the producer string itself is not evidence: a hash and the list entry are')
})

test('pdf_dates: modification gap, inverted dates, created before the period ended, no dates', () => {
  assert.deepEqual(codes(pdfDates, pdfIn(extractOf(pagesOf(1)))), [])
  assert.deepEqual(sevOf(pdfDates, pdfIn(extractOf(pagesOf(1), { modDate: 'D:20261002120000Z' }))), ['low'])
  assert.deepEqual(sevOf(pdfDates, pdfIn(extractOf(pagesOf(1), { modDate: 'D:20261120000000Z' }))), ['medium'])
  assert.deepEqual(codes(pdfDates, pdfIn(extractOf(pagesOf(1), { modDate: 'D:20260901000000Z' }))), ['PDF_DATES_INVERTED'])
  assert.deepEqual(codes(pdfDates, pdfIn(extractOf(pagesOf(1), { creationDate: 'D:20260915000000Z' }))), ['PDF_CREATED_BEFORE_PERIOD_END'])
  assert.equal(notEvaluated(pdfDates, pdfIn(extractOf(pagesOf(1), { creationDate: null, modDate: null }))), 'NO_DATES_IN_METADATA')
  assert.equal(parsePdfDate("D:20260101120000+05'30'"), Date.UTC(2026, 0, 1, 6, 30))
  assert.equal(parsePdfDate('garbage'), null)
})

test('pdf structure: counts of the plaintext markers, linearized files, and the appended revision the generator writes', () => {
  const s = scanPdfStructure(Buffer.from('%PDF-1.4\n1 0 obj\n<< >>\nendobj\nxref\ntrailer\n<< /Size 2 >>\nstartxref\n100\n%%EOF\n'))
  assert.deepEqual([s.eof_count, s.startxref_count, s.prev_count, s.linearized], [1, 1, 0, false])
  assert.equal(incrementalUpdates(s), 0)
  const twice = scanPdfStructure(Buffer.from('%PDF-1.4\nstartxref\n1\n%%EOF\nstartxref\n2\n%%EOF\ntrailer << /Prev 1 >>'))
  assert.equal(incrementalUpdates(twice), 1)
  const lin = scanPdfStructure(Buffer.from('%PDF-1.4\n<< /Linearized 1 >>\nstartxref\n1\n%%EOF\nstartxref\n2\n%%EOF\n'))
  assert.equal(incrementalUpdates(lin), 0, 'a linearized file legitimately has two sections')
  const ext = (structure: Parameters<typeof incrementalUpdates>[0]) => pdfIn(extractOf(pagesOf(1)), { pdf: { extract: extractOf(pagesOf(1)), structure } })
  assert.deepEqual(codes(pdfIncremental, ext({ ...s })), [])
  assert.deepEqual(sevOf(pdfIncremental, ext(twice)), ['medium'])
  assert.deepEqual(sevOf(pdfIncremental, ext({ ...twice, startxref_count: 4, eof_count: 4 })), ['high'])
  assert.equal(notEvaluated(pdfIncremental, pdfIn(extractOf(pagesOf(1)), { pdf: { extract: extractOf(pagesOf(1)), structure: null } })), 'STRUCTURE_UNAVAILABLE')
})

test('pdf_table_fonts: a font or size used by few items in the transaction rows; amount-like items raise the severity', () => {
  assert.deepEqual(codes(pdfFonts, pdfIn(extractOf(pagesOf(2)))), [])
  const font = pagesOf(3, 12, (p, r) => (p === 2 && r === 4 ? { amountFont: 'g_d0_f9' } : {}))
  assert.deepEqual(codes(pdfFonts, pdfIn(extractOf(font))), ['PDF_TABLE_FONT_MIXED'])
  assert.deepEqual(sevOf(pdfFonts, pdfIn(extractOf(font))), ['high'])
  const size = pagesOf(3, 12, (p, r) => (p === 2 && r === 4 ? { amountSize: 9 } : {}))
  assert.deepEqual(codes(pdfFonts, pdfIn(extractOf(size))), ['PDF_TABLE_FONT_SIZE_VARIES'])
  assert.equal(notEvaluated(pdfFonts, pdfIn(extractOf(pagesOf(1, 3)))), 'TOO_FEW_TABLE_ITEMS')
  assert.equal(notEvaluated(pdfFonts, pdfIn(extractOf(pagesOf(2)), { inputKind: 'scanned_pdf' })), 'NO_TEXT_LAYER', 'no font checks on OCR\'d pages')
})

test('pdf_text_overlap: different text over text; identical text (fake bold) ignored', () => {
  const base = pagesOf(1)
  assert.deepEqual(codes(pdfOverlap, pdfIn(extractOf(base))), [])
  const over = [page(1, [...base[0].items, item('9,999.00', 312, 700), item('REVERSED', 90, 700)])]
  assert.deepEqual(codes(pdfOverlap, pdfIn(extractOf(over))), ['PDF_TEXT_OVERLAP'])
  assert.deepEqual(sevOf(pdfOverlap, pdfIn(extractOf(over))), ['high'])
  const bold = [page(1, [...base[0].items, ...base[0].items.map(i => ({ ...i, x: i.x + 0.3 }))])]
  assert.deepEqual(codes(pdfOverlap, pdfIn(extractOf(bold))), [], 'the same text printed twice is how some generators make bold')
  const huge = [page(1, Array.from({ length: M.pdf.maxItemsPerPage + 1 }, (_, i) => item('x', i, 1)))]
  assert.equal(notEvaluated(pdfOverlap, pdfIn(extractOf(huge))), 'TOO_MANY_ITEMS')
})

test('pdf page checks: size, margins and images (images need the Phase 3 extract; first-page logos are ignored)', () => {
  const pages = pagesOf(5)
  assert.deepEqual(codes(pdfPageSize, pdfIn(extractOf(pages))), [])
  const odd = pages.map(p => ({ ...p })); odd[2].width = 612; odd[2].height = 792
  assert.deepEqual(codes(pdfPageSize, pdfIn(extractOf(odd))), ['PDF_PAGE_SIZE_DIFFERS'])
  assert.equal(notEvaluated(pdfPageSize, pdfIn(extractOf(pagesOf(1)))), 'SINGLE_PAGE')

  assert.deepEqual(codes(pdfPageMargins, pdfIn(extractOf(pages))), [])
  const shifted = pagesOf(5, 12, p => (p === 3 ? { dx: 24 } : {}))
  assert.deepEqual(codes(pdfPageMargins, pdfIn(extractOf(shifted))), ['PDF_PAGE_MARGIN_DIFFERS'])
  assert.deepEqual(sevOf(pdfPageMargins, pdfIn(extractOf(shifted))), ['medium'])
  assert.deepEqual(sevOf(pdfPageMargins, pdfIn(extractOf(pagesOf(5, 12, p => (p === 3 ? { dx: 8 } : {}))))), ['low'])
  assert.equal(notEvaluated(pdfPageMargins, pdfIn(extractOf(pagesOf(2)))), 'TOO_FEW_TABLE_PAGES')

  const withImages = (counts: number[]) => extractOf(pagesOf(counts.length).map((p, i) => ({ ...p, images: { count: counts[i], boxes: [] } })))
  assert.deepEqual(codes(pdfPageImages, pdfIn(withImages([0, 0, 0, 0, 0]))), [])
  assert.deepEqual(codes(pdfPageImages, pdfIn(withImages([1, 0, 0, 0, 0]))), [], 'a first-page letterhead is ordinary')
  assert.deepEqual(codes(pdfPageImages, pdfIn(withImages([0, 0, 1, 0, 0]))), ['PDF_PAGE_IMAGES_DIFFER'])
  assert.equal(notEvaluated(pdfPageImages, pdfIn(extractOf(pagesOf(5)))), 'IMAGE_INFO_UNAVAILABLE', 'an extract stored before Phase 3 has no image information')
  assert.equal(notEvaluated(pdfPageImages, pdfIn(withImages([0, 0]))), 'TOO_FEW_PAGES')
})

test('the generator\'s appended revision is a structure the detector counts, and the file stays a PDF', async () => {
  const { generateStatement } = await import('../../sandbox/statementFiles.js')
  const g = await generateStatement({ seed: 'rev', layout: 'saffron', kind: 'pdf', rows: 6 })
  assert.equal(incrementalUpdates(scanPdfStructure(g.bytes)), 0)
  const revised = appendIncrementalUpdate(g.bytes)
  assert.equal(incrementalUpdates(scanPdfStructure(revised)), 1)
  const { extractPdf } = await import('../sandbox/pdf.js')
  const out = await extractPdf(new Uint8Array(revised), { password: null, maxPages: 10, render: false, renderMaxPages: 0 })
  assert.equal(out.status, 'ok', 'pdf.js still opens the revised file')
})

// ---- framework -------------------------------------------------------------------------------------------------

test('every detector declares its signals with benign causes, a check text and a severity rule; codes are unique', () => {
  const cat = signalCatalogue()
  assert.equal(new Set(cat.map(c => c.signal_code)).size, cat.length)
  assert.equal(new Set(DETECTORS.map(d => d.id)).size, DETECTORS.length)
  for (const c of cat) {
    assert.ok(c.possible_benign_causes.length >= 1, `${c.signal_code} has benign causes`)
    assert.ok(c.check.length > 20 && c.title.length > 10 && c.severity_rule.length > 2, c.signal_code)
    assert.match(c.signal_code, /^[A-Z][A-Z_]+$/)
  }
  assert.ok(DETECTORS.every(d => d.version.match(/^\d+\.\d+\.\d+$/) && d.summary && d.requires))
})

test('evidence rules: single tokens, numbers, booleans; no sentence, no spaces; a signal with dirty evidence is refused by the runner', () => {
  assert.ok(evidenceIsClean({ row_ids: ['0f8fad5b-d9cb-469f-a165-70867728950e'], amount_paise: 12_000, date: '2026-04-01', ok: true, nested: { page_no: 2 } }))
  assert.ok(!evidenceIsClean({ note: 'UPI-RAVI KUMAR rent' }), 'a narration-like string has spaces')
  assert.ok(!evidenceIsClean({ Bad_Key: 1 }))
  assert.ok(!evidenceIsClean({ x: 'a'.repeat(70) }))
  const leaky = defineDetector({
    id: 'leaky', version: '1.0.0', group: 'data', summary: 's', requires: 'r',
    signals: { LEAKY_SIGNAL: { title: 'leaky signal title', check: 'check something specific here', benign: ['innocent'], severity_rule: 'low' } },
    run(_i, emit) { emit('LEAKY_SIGNAL', 'low', { text: 'a name and an account' }, 'x') },
  })
  const r = runIntegrity(input([row('2026-04-01')]), [leaky])
  assert.equal(r.signals.length, 0)
  assert.deepEqual(r.detector_runs[0], { detector: 'leaky', version: '1.0.0', group: 'data', status: 'not_evaluated', reason: 'EVIDENCE_NOT_CLEAN' })
})

test('a detector that throws is recorded as not evaluated with a code only: the run and the other detectors go on', () => {
  const boom: Detector = { id: 'boom', version: '1.0.0', group: 'data', summary: 's', requires: 'r', signals: {}, run() { throw new Error('secret narration text UPI-RAVI KUMAR') } }
  const r = runIntegrity(input([row('2026-04-01'), row('2026-04-02', { balancePaise: 1 }), row('2026-04-03', { balancePaise: 2 }), row('2026-04-04', { balancePaise: 3 })]), [boom, balanceContinuity])
  assert.deepEqual(r.detector_runs[0], { detector: 'boom', version: '1.0.0', group: 'data', status: 'not_evaluated', reason: 'DETECTOR_ERROR' })
  assert.equal(r.detector_runs[1].detector, 'balance_continuity')
  assert.ok(!JSON.stringify(r).includes('secret') && !JSON.stringify(r).includes('RAVI'), 'the error message never reaches the result')
})

test('overall_level rule and the summary: any high is strongly suggested, any medium or 3 lows suggested, otherwise clear; checklist from signal check texts', () => {
  assert.equal(overallLevel({ low: 0, medium: 0, high: 0 }), 'clear')
  assert.equal(overallLevel({ low: M.level.lowCountForReview - 1, medium: 0, high: 0 }), 'clear')
  assert.equal(overallLevel({ low: M.level.lowCountForReview, medium: 0, high: 0 }), 'review_suggested')
  assert.equal(overallLevel({ low: 0, medium: 1, high: 0 }), 'review_suggested')
  assert.equal(overallLevel({ low: 5, medium: 5, high: 1 }), 'review_strongly_suggested')
  const r = runIntegrity(input([row('2026-04-01', { balancePaise: 100 }), row('2026-04-02', { creditPaise: 10, balancePaise: 500 }), row('2026-04-03', { creditPaise: 10, balancePaise: 900 }), row('2026-04-04', { creditPaise: 10, balancePaise: 1300 })]))
  assert.equal(r.integrity_summary.overall_level, 'review_strongly_suggested')
  assert.equal(r.integrity_summary.counts_by_severity.high, 1)
  assert.equal(r.integrity_summary.top_signals[0].signal_code, 'BALANCE_CONTINUITY_BREAK')
  assert.ok(r.integrity_summary.what_to_check_manually.some(c => c.signal_code === 'BALANCE_CONTINUITY_BREAK' && c.check.length > 20))
  assert.equal(r.integrity_summary.detectors_evaluated + r.integrity_summary.detectors_not_evaluated, DETECTORS.length)
  assert.ok(r.integrity_summary.detectors_not_evaluated >= 8, 'the PDF detectors are listed as not evaluated for a CSV')
  assert.ok(r.detector_runs.filter(d => d.group === 'pdf').every(d => d.status === 'not_evaluated' && d.reason))
  assert.equal(r.reference.kind, 'upload_time')
  assert.deepEqual(r.methodology, { id: 'statement-integrity', version: '1.0.0' })
  const empty = summarise([], [], DETECTORS)
  assert.equal(empty.overall_level, 'clear')
  assert.match(empty.rule, /not a statement that the document is genuine/)
})
