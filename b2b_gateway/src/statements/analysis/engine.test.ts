// The statement analysis engine (ADR 0014, Phase 2): every metric against synthetic statements with a known
// answer key (src/sandbox/statementPersonas.ts) and against small hand-computed fixtures. Pure: no database.
import test from 'node:test'
import assert from 'node:assert/strict'
import { analyseStatement, type AnalysisInput, type AnalysisRow } from './engine.js'
import { STATEMENT_ANALYSIS_METHODOLOGY as M } from './methodology.js'
import { gigPersona, salariedPersona, type PersonaKind } from '../../sandbox/statementPersonas.js'
import { DEFAULT_SETTINGS, fixtureRow, personaRows, rowId } from '../../testing/statementRows.js'

const salaried = salariedPersona()
const gig = gigPersona()
const rs = (rupees: number) => rupees * 100

function input(rows: AnalysisRow[], o: Partial<AnalysisInput> = {}): AnalysisInput {
  const sorted = [...rows].sort((a, b) => (a.date < b.date ? -1 : 1))
  return { rows, periodStart: sorted[0].date.slice(0, 8) + '01', periodEnd: sorted[sorted.length - 1].date, openingBalancePaise: null, closingBalancePaise: null, order: 'oldest_first', parseConfidence: 1, settings: { ...DEFAULT_SETTINGS }, ...o }
}
const salariedInput = (o: Partial<AnalysisInput> = {}, rowOpts = {}) => input(personaRows(salaried, rowOpts), { openingBalancePaise: salaried.script.openingPaise, ...o })
const idsOf = (kind: PersonaKind) => salaried.rows.flatMap((r, i) => (r.kind === kind ? [rowId(i)] : []))
const sumKind = (kind: PersonaKind, f: 'creditPaise' | 'debitPaise') => salaried.rows.filter(r => r.kind === kind).reduce((s, r) => s + (r[f] ?? 0), 0)

// ---- months, averages ------------------------------------------------------------------------------

test('months: six full months, none partial; averages are the sums of the script divided by six', () => {
  const a = analyseStatement(salariedInput())
  assert.deepEqual(a.months.map(m => m.month), salaried.truth.months)
  assert.ok(a.months.every(m => !m.partial))
  assert.deepEqual(a.monthsUsed, { included: salaried.truth.months, partial: [], includedAreFullMonths: true })
  const credits = salaried.rows.reduce((s, r) => s + (r.creditPaise ?? 0), 0)
  const debits = salaried.rows.reduce((s, r) => s + (r.debitPaise ?? 0), 0)
  assert.equal(a.averages.monthlyCreditsPaise, Math.round(credits / 6))
  assert.equal(a.averages.monthlyDebitsPaise, Math.round(debits / 6))
  // own-account transfers (certain: the "self" credit and debit; possible: the round trip) are left out of the "excluding" averages
  const own = sumKind('self_transfer_in', 'creditPaise') + sumKind('round_trip_in', 'creditPaise')
  assert.equal(a.averages.monthlyCreditsExcludingOwnTransfersPaise, Math.round((credits - own) / 6))
  assert.ok(a.assumptions.some(x => x.code === 'MONTHS_USED' && x.text.includes('2026-04')))
})

test('partial months are named, left out of the averages and the assumption says so', () => {
  // The statement starts on 20 April and ends on 10 September: April (11 of 30 days) and September (10 of 30) are partial
  const rows = personaRows(salaried).filter(r => r.date >= '2026-04-20' && r.date <= '2026-09-10')
  const a = analyseStatement(input(rows, { periodStart: '2026-04-20', periodEnd: '2026-09-10', openingBalancePaise: null }))
  assert.deepEqual(a.monthsUsed.partial, ['2026-04', '2026-09'])
  assert.deepEqual(a.monthsUsed.included, ['2026-05', '2026-06', '2026-07', '2026-08'])
  const included = a.months.filter(m => !m.partial)
  assert.equal(a.averages.monthlyCreditsPaise, Math.round(included.reduce((s, m) => s + m.creditsPaise, 0) / 4))
  assert.ok(a.assumptions.find(x => x.code === 'MONTHS_USED')!.text.includes('Partial month(s) left out of averages: 2026-04, 2026-09'))
  assert.deepEqual(a.completeness.partialMonths, ['2026-04', '2026-09'])
})

test('a statement with no full month uses the partial months and says so', () => {
  const rows = [fixtureRow(1, '2026-04-10', 'credit', rs(1000)), fixtureRow(2, '2026-04-20', 'debit', rs(400))]
  const a = analyseStatement(input(rows, { periodStart: '2026-04-10', periodEnd: '2026-04-20' }))
  assert.equal(a.monthsUsed.includedAreFullMonths, false)
  assert.deepEqual(a.monthsUsed.included, ['2026-04'])
  assert.ok(a.assumptions.some(x => x.code === 'NO_FULL_MONTH'))
  assert.equal(a.averages.monthlyCreditsPaise, rs(1000))
})

test('an empty statement measures nothing and says why', () => {
  const a = analyseStatement({ rows: [], periodStart: null, periodEnd: null, openingBalancePaise: null, closingBalancePaise: null, order: 'oldest_first', parseConfidence: 0, settings: { ...DEFAULT_SETTINGS } })
  assert.equal(a.months.length, 0)
  assert.equal(a.foir.value, null)
  assert.equal(a.foir.reason, 'NO_TRANSACTIONS')
  assert.equal(a.balance.available, false)
  assert.ok(a.assumptions.some(x => x.code === 'NO_TRANSACTIONS'))
})

// ---- salary ----------------------------------------------------------------------------------------

test('salary: a steady monthly payer is detected with high confidence and the evidence ids are the salary rows', () => {
  const a = analyseStatement(salariedInput())
  assert.equal(a.salary.detected, true)
  assert.equal(a.salary.verifiedMonthlyPaise, salaried.truth.salaryMonthlyPaise)
  const s = a.salary.sources[0]
  assert.equal(s.monthsWithCredit, 6)
  assert.equal(s.longestConsecutiveMonths, 6)
  assert.equal(s.medianMonthlyPaise, rs(62_000))
  assert.ok(s.confidence >= 0.95, `confidence ${s.confidence}`)
  assert.equal(s.confidenceBand, 'high')
  assert.equal(s.countedAsVerified, true)
  assert.deepEqual([...s.evidence.transactionIds].sort(), idsOf('salary').sort())
  assert.equal(s.payerRef.length, 12)
  // the formula is reproducible from the published components and weights
  const w = M.salary.weights
  const c = s.components
  assert.ok(Math.abs(w.amount * c.amountRegularity + w.day * c.dayRegularity + w.consecutive * c.consecutiveShare + w.coverage * c.coverageShare - s.confidence) < 0.002)
  assert.equal(c.amountRegularity, 1)
  assert.equal(c.consecutiveShare, 1)
  assert.equal(c.coverageShare, 1)
  assert.match(a.salary.method, /amount regularity/)
})

test('salary: irregular amounts and days from one payer score low and are not counted as verified', () => {
  const day = [3, 19, 8, 27, 14, 22]
  const amt = [20_000, 55_000, 31_000, 90_000, 12_000, 70_000]
  const rows = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09'].map((m, i) =>
    fixtureRow(i, `${m}-${String(day[i]).padStart(2, '0')}`, 'credit', rs(amt[i]), { category: 'SALARY', subcategory: 'Primary', confidence: 95, counterpartyHash: 'acme traders' }))
  rows.push(fixtureRow(50, '2026-09-30', 'debit', rs(100)))
  const a = analyseStatement(input(rows))
  const s = a.salary.sources[0]
  assert.ok(s.confidence < 0.5, `confidence ${s.confidence}`)
  assert.equal(s.countedAsVerified, false)
  assert.equal(s.notCountedReason, 'IRREGULAR_PATTERN')
  assert.equal(a.salary.detected, false)
  assert.equal(a.income.verifiedMonthlyPaise, null)
  assert.equal(a.foir.value, null)
  assert.equal(a.foir.reason, 'NO_VERIFIED_INCOME')
})

test('salary: a payer seen in one month only is listed but not counted', () => {
  const rows = [fixtureRow(1, '2026-05-01', 'credit', rs(50_000), { category: 'SALARY', confidence: 95, counterpartyHash: 'p' }), fixtureRow(2, '2026-05-31', 'debit', rs(10))]
  const a = analyseStatement(input(rows))
  assert.equal(a.salary.sources[0].notCountedReason, 'SINGLE_MONTH_ONLY')
  assert.equal(a.salary.detected, false)
  assert.equal(a.foir.reason, 'NO_VERIFIED_INCOME')
})

test('salary: persona without any salary has none', () => {
  const a = analyseStatement(input(personaRows(gig), { openingBalancePaise: gig.script.openingPaise }))
  assert.equal(a.salary.detected, false)
  assert.equal(a.salary.sources.length, 0)
  assert.equal(a.salary.verifiedMonthlyPaise, null)
})

// ---- other income ----------------------------------------------------------------------------------

test('other income: interest and refunds are reported but are not verified income; business credits and rent received are', () => {
  const a = analyseStatement(salariedInput())
  assert.equal(a.income.byKindMonthlyPaise.interest, Math.round(sumKind('interest', 'creditPaise') / 6))
  assert.equal(a.income.byKindMonthlyPaise.refund, Math.round(sumKind('refund', 'creditPaise') / 6))
  assert.equal(a.income.verifiedMonthlyPaise, rs(62_000), 'only the salary counts')

  const rows = [
    ...['2026-04', '2026-05', '2026-06'].map((m, i) => fixtureRow(i, `${m}-05`, 'credit', rs(10_000), { category: 'BUSINESS_INCOME', subcategory: 'Client', counterpartyHash: 'client' })),
    ...['2026-04', '2026-05', '2026-06'].map((m, i) => fixtureRow(10 + i, `${m}-09`, 'credit', rs(8_000), { category: 'TRANSFERS', subcategory: 'UPI', categoryGroup: 'transfer', confidence: 70, flags: ['rent_hint'], counterpartyHash: 'tenant' })),
    fixtureRow(99, '2026-06-30', 'debit', rs(1)),
  ]
  const b = analyseStatement(input(rows))
  assert.equal(b.income.byKindMonthlyPaise.business, rs(10_000))
  assert.equal(b.income.byKindMonthlyPaise.rent_received, rs(8_000))
  assert.equal(b.income.verifiedMonthlyPaise, rs(18_000))
})

// ---- AI labels -------------------------------------------------------------------------------------

test('AI-labelled credits never count as verified income: they are unverified candidates, shown separately', () => {
  const ai = { classifiedBy: 'ai' as const, category: 'BUSINESS_INCOME', subcategory: 'Client', categoryGroup: 'revenue', confidence: 82, needsReview: false }
  const a = analyseStatement(salariedInput({}, { override: { unsure_credit: ai } }))
  assert.equal(a.income.unverifiedCandidates.count, 1)
  assert.equal(a.income.unverifiedCandidates.totalPaise, rs(7_500))
  assert.deepEqual(a.income.unverifiedCandidates.evidence.transactionIds, idsOf('unsure_credit'))
  assert.equal(a.income.byKindMonthlyPaise.business, 0)
  assert.equal(a.income.verifiedMonthlyPaise, rs(62_000))
  assert.equal(a.completeness.aiLabelledRows, 1)
  assert.ok(a.assumptions.some(x => x.code === 'UNVERIFIED_INCOME_CANDIDATES'))

  // even a regular monthly "salary" that only the AI labelled does not become verified salary
  const rows = ['2026-04', '2026-05', '2026-06', '2026-07'].map((m, i) => fixtureRow(i, `${m}-01`, 'credit', rs(40_000), { category: 'SALARY', classifiedBy: 'ai', confidence: 85, counterpartyHash: 'x' }))
  rows.push(fixtureRow(90, '2026-07-31', 'debit', rs(1)))
  const b = analyseStatement(input(rows))
  assert.equal(b.salary.detected, false)
  assert.equal(b.income.verifiedMonthlyPaise, null)
  assert.equal(b.income.unverifiedCandidates.count, 4)
  assert.equal(b.foir.value, null)
})

test('credits below the classifier acceptance threshold are candidates too, not income', () => {
  const rows = [fixtureRow(1, '2026-05-02', 'credit', rs(30_000), { category: 'SALARY', confidence: 55, needsReview: true, classifiedBy: 'fallback' }), fixtureRow(2, '2026-05-31', 'debit', rs(1))]
  const a = analyseStatement(input(rows))
  assert.equal(a.income.unverifiedCandidates.count, 1)
  assert.equal(a.income.verifiedMonthlyPaise, null)
})

// ---- obligations and FOIR --------------------------------------------------------------------------

test('obligations: the monthly EMI, rent, SIP, insurance and credit-card payment are found, with their evidence', () => {
  const a = analyseStatement(salariedInput())
  const t = salaried.truth.obligationsMonthlyPaise
  assert.deepEqual(a.obligations.byTypeMonthlyPaise, { emi: t.emi, rent: t.rent, sip: t.sip, insurance: t.insurance, credit_card: t.credit_card })
  const counted = a.obligations.items.filter(i => i.countedInFoir)
  assert.equal(counted.length, 5)
  for (const i of counted) {
    assert.equal(i.frequency, 'monthly')
    assert.equal(i.monthsPresent, 6)
    assert.ok(i.confidence >= 0.8, `${i.type} ${i.confidence}`)
    assert.equal(i.estimatedMonthlyPaise, t[i.type])
    assert.equal(i.evidence.transactionIds.length, 6)
  }
  assert.deepEqual([...counted.find(i => i.type === 'emi')!.evidence.transactionIds].sort(), idsOf('emi').sort())
  // the formula is reproducible
  const w = M.obligations.weights
  const emi = counted.find(i => i.type === 'emi')!
  assert.ok(Math.abs(w.category * emi.components.categoryConfidence + w.recurrence * emi.components.recurrenceShare + w.stability * emi.components.amountStability - emi.confidence) < 0.002)
})

test('obligations: a quarterly premium counts at a third of its amount (nine months of statement)', () => {
  const months = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09']
  const rows: AnalysisRow[] = []
  months.forEach((m, i) => {
    rows.push(fixtureRow(i, `${m}-01`, 'credit', rs(50_000), { category: 'SALARY', confidence: 95, counterpartyHash: 'employer' }))
    if (i % 3 === 0) rows.push(fixtureRow(100 + i, `${m}-10`, 'debit', rs(12_000), { category: 'INSURANCE', subcategory: 'Life', confidence: 88, counterpartyHash: 'insurer' }))
  })
  rows.push(fixtureRow(300, '2026-09-30', 'debit', rs(5)))
  const a = analyseStatement(input(rows))
  const ins = a.obligations.items.find(i => i.type === 'insurance')!
  assert.equal(ins.frequency, 'quarterly')
  assert.equal(ins.typicalAmountPaise, rs(12_000))
  assert.equal(ins.estimatedMonthlyPaise, rs(4_000))
  assert.equal(ins.countedInFoir, true)
  assert.equal(a.foir.value, 0.08)
})

test('FOIR: obligations over verified income, with the surplus; every assumption is listed', () => {
  const a = analyseStatement(salariedInput())
  assert.equal(a.foir.value, salaried.truth.foir)
  assert.equal(a.foir.verifiedIncomeMonthlyPaise, rs(62_000))
  assert.equal(a.foir.obligationsMonthlyPaise, rs(47_600))
  assert.equal(a.foir.surplusMonthlyPaise, rs(62_000) - rs(47_600))
  assert.equal(a.foir.reason, null)
  const codes = a.assumptions.map(x => x.code)
  for (const code of ['MONTHS_USED', 'VERIFIED_INCOME', 'POSSIBLE_OWN_TRANSFERS', 'OBLIGATIONS', 'FOIR', 'BALANCE_METHOD']) assert.ok(codes.includes(code), `${code} is listed`)
  assert.match(a.assumptions.find(x => x.code === 'OBLIGATIONS')!.text, /counted, \d+ listed but not counted/)
})

test('FOIR: no verified income gives null with a reason, never a guess', () => {
  const a = analyseStatement(input(personaRows(gig), { openingBalancePaise: gig.script.openingPaise }))
  assert.equal(a.foir.value, null)
  assert.equal(a.foir.reason, 'NO_VERIFIED_INCOME')
  assert.equal(a.foir.verifiedIncomeMonthlyPaise, null)
  assert.equal(a.foir.surplusMonthlyPaise, null)
  assert.ok(a.assumptions.some(x => x.code === 'FOIR_NOT_COMPUTED'))
  assert.equal(a.income.verifiedMonthlyPaise, null)
})

test('obligations: an EMI that stopped is listed as no longer active and not counted; a one-off labelled EMI is not recurring', () => {
  const a = analyseStatement(input(personaRows(gig), { openingBalancePaise: gig.script.openingPaise }))
  const emi = a.obligations.items.find(i => i.type === 'emi')!
  assert.equal(emi.monthsPresent, 3)
  assert.equal(emi.active, false)
  assert.equal(emi.countedInFoir, false)
  assert.equal(emi.notCountedReason, 'NO_LONGER_ACTIVE')
  assert.equal(a.obligations.totalMonthlyPaise, 0)

  const rows = [fixtureRow(1, '2026-04-02', 'credit', rs(1000)), fixtureRow(2, '2026-05-03', 'debit', rs(9000), { category: 'EMI', subcategory: 'Loan EMI', confidence: 90, counterpartyHash: 'l' }), fixtureRow(3, '2026-06-30', 'debit', rs(5))]
  const b = analyseStatement(input(rows))
  const one = b.obligations.items.find(i => i.type === 'emi')!
  assert.equal(one.notCountedReason, 'NOT_RECURRING')
  assert.equal(b.obligations.totalMonthlyPaise, 0)
})

test('obligations labelled by AI are counted but marked as AI-labelled', () => {
  const rows: AnalysisRow[] = ['2026-04', '2026-05', '2026-06'].flatMap((m, i) => [
    fixtureRow(i, `${m}-01`, 'credit', rs(50_000), { category: 'SALARY', confidence: 95, counterpartyHash: 'e' }),
    fixtureRow(10 + i, `${m}-07`, 'debit', rs(7_000), { category: 'EMI', subcategory: 'Loan EMI', classifiedBy: 'ai', confidence: 85, counterpartyHash: 'l' }),
  ])
  rows.push(fixtureRow(99, '2026-06-30', 'debit', rs(1)))
  const a = analyseStatement(input(rows))
  const emi = a.obligations.items.find(i => i.type === 'emi')!
  assert.equal(emi.aiLabelled, true)
  assert.equal(emi.countedInFoir, true)
  assert.ok(emi.components.categoryConfidence <= M.obligations.aiConfidenceCap + 1e-9)
  assert.match(a.assumptions.find(x => x.code === 'OBLIGATIONS')!.text, /labelled by AI/)
})

// ---- own-account transfers -------------------------------------------------------------------------

test('own-account transfers: wording that says so is excluded; a matching round trip is "possible" and excluded from income by default', () => {
  const a = analyseStatement(salariedInput())
  assert.equal(a.income.possibleOwnTransfers.count, 1)
  assert.equal(a.income.possibleOwnTransfers.totalPaise, rs(40_000))
  assert.equal(a.income.possibleOwnTransfers.countedAsIncome, false)
  assert.deepEqual(a.income.possibleOwnTransfers.evidence.transactionIds, idsOf('round_trip_in'))
  assert.equal(a.income.verifiedMonthlyPaise, rs(62_000), 'neither the "self" credit nor the possible round trip is income')
  assert.match(a.assumptions.find(x => x.code === 'POSSIBLE_OWN_TRANSFERS')!.text, /excluded from income .*count_possible_own_transfers_as_income is false/)
  // the "self" credit and debit leave the income and spend categories altogether
  assert.ok(!a.categories.some(c => c.category === 'TRANSFERS' && c.direction === 'credit' && c.totalPaise === sumKind('self_transfer_in', 'creditPaise')))
})

test('own-account transfers: the organisation setting counts possible ones as income, and the assumption records it; certain ones never count', () => {
  const a = analyseStatement(salariedInput({ settings: { ...DEFAULT_SETTINGS, countPossibleOwnTransfersAsIncome: true } }))
  assert.equal(a.income.possibleOwnTransfers.countedAsIncome, true)
  assert.equal(a.income.byKindMonthlyPaise.possible_own_transfer, Math.round(rs(40_000) / 6))
  assert.equal(a.income.verifiedMonthlyPaise, rs(62_000) + Math.round(rs(40_000) / 6))
  assert.match(a.assumptions.find(x => x.code === 'POSSIBLE_OWN_TRANSFERS')!.text, /count_possible_own_transfers_as_income is true, so they are counted as income/)
  assert.equal(a.income.byKindMonthlyPaise.salary, rs(62_000))
})

test('own-account transfers: only a credit and a debit of the same amount within three days pair up', () => {
  const t = (i: number, date: string, dir: 'credit' | 'debit', amount: number) => fixtureRow(i, date, dir, rs(amount), { category: 'TRANSFERS', subcategory: 'IMPS', categoryGroup: 'transfer', confidence: 70 })
  const rows = [t(1, '2026-05-10', 'credit', 5_000), t(2, '2026-05-14', 'debit', 5_000), t(3, '2026-05-20', 'credit', 7_000), t(4, '2026-05-21', 'debit', 7_001), fixtureRow(5, '2026-05-31', 'debit', rs(1))]
  const a = analyseStatement(input(rows))
  assert.equal(a.income.possibleOwnTransfers.count, 0, '4 days apart and different amounts do not pair')
})

// ---- balance ---------------------------------------------------------------------------------------

test('balance: hand-computed fixture (daily carry-forward, ISO weeks, minimum, days below the threshold, month-end trend)', () => {
  // Thursday 2026-04-02 to Wednesday 2026-04-15. Opening 10,000.
  //  Apr 02 (Thu)  credit 5,000  -> 15,000
  //  Apr 04 (Sat)  debit 14,000  ->  1,000   (the minimum)
  //  Apr 08 (Wed)  credit 9,000  -> 10,000
  //  Apr 15 (Wed)  debit 2,000   ->  8,000
  const rows = [
    fixtureRow(1, '2026-04-02', 'credit', rs(5_000), { balancePaise: rs(15_000) }),
    fixtureRow(2, '2026-04-04', 'debit', rs(14_000), { balancePaise: rs(1_000) }),
    fixtureRow(3, '2026-04-08', 'credit', rs(9_000), { balancePaise: rs(10_000) }),
    fixtureRow(4, '2026-04-15', 'debit', rs(2_000), { balancePaise: rs(8_000) }),
  ]
  const a = analyseStatement(input(rows, { periodStart: '2026-04-02', periodEnd: '2026-04-15', openingBalancePaise: rs(10_000), settings: { ...DEFAULT_SETTINGS, lowBalanceThresholdPaise: rs(5_000) } }))
  assert.equal(a.balance.available, true)
  assert.deepEqual(a.balance.minimum, { balancePaise: rs(1_000), date: '2026-04-04', transactionId: rowId(1002) })
  assert.equal(a.balance.daysAssessed, 14)
  // daily: Apr 2,3 = 15,000; Apr 4..7 = 1,000; Apr 8..14 = 10,000; Apr 15 = 8,000. Below 5,000: Apr 4, 5, 6, 7 = 4 days
  assert.equal(a.balance.daysBelowThreshold, 4)
  assert.equal(a.balance.lowBalanceThresholdPaise, rs(5_000))
  // ISO weeks: 2026-W14 = Mon Mar 30 .. Sun Apr 5 (days Apr 2..5: 15,000 15,000 1,000 1,000 -> mean 8,000);
  // W15 = Apr 6..12 (Apr 6, 7 = 1,000; Apr 8..12 = 10,000 -> (2,000 + 50,000) / 7); W16 = Apr 13..15 (10,000 10,000 8,000)
  assert.deepEqual(a.balance.weekly, [
    { week: '2026-W14', days: 4, averageBalancePaise: rs(8_000) },
    { week: '2026-W15', days: 7, averageBalancePaise: Math.round(rs(52_000) / 7) },
    { week: '2026-W16', days: 3, averageBalancePaise: Math.round(rs(28_000) / 3) },
  ])
  assert.deepEqual(a.balance.monthEnd, [{ month: '2026-04', balancePaise: rs(8_000) }])
  assert.equal(a.balance.monthEndTrend.label, 'insufficient_data')
  assert.equal(a.months[0].closingBalancePaise, rs(8_000))
})

test('balance: the default low-balance threshold is documented and the setting overrides it', () => {
  const rows = [fixtureRow(1, '2026-04-01', 'credit', rs(100), { balancePaise: rs(4_000) }), fixtureRow(2, '2026-04-10', 'credit', rs(100), { balancePaise: rs(6_000) })]
  const dflt = analyseStatement(input(rows, { periodStart: '2026-04-01', periodEnd: '2026-04-10', openingBalancePaise: rs(3_900) }))
  assert.equal(dflt.balance.lowBalanceThresholdPaise, M.balance.defaultLowBalancePaise)
  assert.equal(dflt.balance.daysBelowThreshold, 9, 'Apr 1..9 are below Rs 5,000')
  const custom = analyseStatement(input(rows, { periodStart: '2026-04-01', periodEnd: '2026-04-10', openingBalancePaise: rs(3_900), settings: { ...DEFAULT_SETTINGS, lowBalanceThresholdPaise: rs(3_000) } }))
  assert.equal(custom.balance.daysBelowThreshold, 0)
})

test('balance: month-end trend over several months, and the persona balance matches an independent day-by-day computation', () => {
  const a = analyseStatement(salariedInput())
  assert.equal(a.balance.monthEnd.length, 6)
  // independent check: carry the running balance forward by day
  const byDay = new Map<string, number>()
  let bal = salaried.script.openingPaise
  for (const r of salaried.rows) { bal += (r.creditPaise ?? 0) - (r.debitPaise ?? 0); byDay.set(r.date, bal) }
  let known = salaried.script.openingPaise
  let below = 0, days = 0
  for (let d = Date.UTC(2026, 3, 1); d <= Date.UTC(2026, 8, 30); d += 86_400_000) {
    const iso = new Date(d).toISOString().slice(0, 10)
    if (byDay.has(iso)) known = byDay.get(iso)!
    days++
    if (known < M.balance.defaultLowBalancePaise) below++
  }
  assert.equal(a.balance.daysAssessed, days)
  assert.equal(a.balance.daysBelowThreshold, below)
  assert.equal(a.balance.minimum!.balancePaise, Math.min(salaried.script.openingPaise, ...byDay.values()))
  assert.equal(a.balance.monthEnd[5].balancePaise, bal)
  assert.ok(['rising', 'falling', 'stable'].includes(a.balance.monthEndTrend.label))
  assert.equal(a.averages.averageMonthEndBalancePaise, Math.round(a.balance.monthEnd.reduce((s, m) => s + m.balancePaise, 0) / 6))

  // a clear upward series is called rising, a flat one stable
  const rising = [1, 2, 3, 4].map((m, i) => fixtureRow(i, `2026-0${m}-28`, 'credit', rs(1), { balancePaise: rs(10_000 * m) }))
  assert.equal(analyseStatement(input(rising, { periodStart: '2026-01-01', periodEnd: '2026-04-30', openingBalancePaise: rs(10_000) })).balance.monthEndTrend.label, 'rising')
  const flat = [1, 2, 3, 4].map((m, i) => fixtureRow(i, `2026-0${m}-28`, 'credit', rs(1), { balancePaise: rs(10_000) }))
  assert.equal(analyseStatement(input(flat, { periodStart: '2026-01-01', periodEnd: '2026-04-30', openingBalancePaise: rs(10_000) })).balance.monthEndTrend.label, 'stable')
})

test('balance: newest-first statements take the last row of a day by position; rows without balances give "not available"', () => {
  // Two rows on one day. Newest first: the row listed FIRST is the later one, so its balance is the day's
  const rows = [fixtureRow(1, '2026-04-05', 'debit', rs(100), { balancePaise: rs(900), pageNo: 1, rowNo: 1 }), fixtureRow(2, '2026-04-05', 'credit', rs(1000), { balancePaise: rs(1000), pageNo: 1, rowNo: 2 })]
  const a = analyseStatement(input(rows, { periodStart: '2026-04-05', periodEnd: '2026-04-05', openingBalancePaise: rs(0), order: 'newest_first' }))
  assert.equal(a.months[0].closingBalancePaise, rs(900))
  const none = analyseStatement(input([fixtureRow(1, '2026-04-05', 'credit', rs(1))]))
  assert.equal(none.balance.available, false)
  assert.equal(none.balance.reason, 'BALANCE_NOT_AVAILABLE')
  assert.equal(none.balance.minimum, null)
  assert.equal(none.averages.averageMonthEndBalancePaise, null)
})

// ---- bounces, charges, interest, cash --------------------------------------------------------------

test('bounces, return charges, minimum-balance charges and interest: counts, amounts and evidence ids match the script', () => {
  const a = analyseStatement(salariedInput())
  const b = a.bounces
  assert.equal(b.chequeBounces.count, salaried.truth.chequeBounces.count)
  assert.equal(b.chequeBounces.totalPaise, salaried.truth.chequeBounces.totalPaise)
  assert.deepEqual(b.chequeBounces.evidence.transactionIds, idsOf('cheque_bounce'))
  assert.equal(b.emiBounces.count, 1)
  assert.equal(b.emiBounces.totalPaise, salaried.truth.emiBounces.totalPaise)
  assert.deepEqual(b.emiBounces.evidence.transactionIds, idsOf('emi_bounce'))
  assert.equal(b.mandateBounces.count, 1, 'an EMI return is also a mandate return')
  assert.equal(b.returnCharges.count, salaried.truth.returnCharges.count)
  assert.equal(b.returnCharges.totalPaise, salaried.truth.returnCharges.totalPaise)
  assert.deepEqual([...b.returnCharges.evidence.transactionIds].sort(), idsOf('return_charge').sort())
  assert.equal(b.minimumBalanceCharges.count, 1)
  assert.equal(b.minimumBalanceCharges.totalPaise, salaried.truth.minBalanceCharges.totalPaise)
  assert.equal(b.penaltyCharges.count, 0)
  assert.equal(b.interestCredits.count, salaried.truth.interestCredits.count)
  assert.equal(b.interestCredits.totalPaise, salaried.truth.interestCredits.totalPaise)
  assert.ok(b.chequeEntries.count >= 2, 'the cheque return and the cheque-mode row')
})

test('cash dependency: deposits and withdrawals as a share of total credits and debits (own-account transfers left out)', () => {
  const a = analyseStatement(salariedInput())
  assert.equal(a.cash.deposits.count, 1)
  assert.equal(a.cash.deposits.totalPaise, salaried.truth.cashDeposits.totalPaise)
  assert.equal(a.cash.withdrawals.count, salaried.truth.cashWithdrawals.count)
  assert.equal(a.cash.withdrawals.totalPaise, salaried.truth.cashWithdrawals.totalPaise)
  const credits = salaried.rows.filter(r => r.creditPaise && r.kind !== 'self_transfer_in').reduce((s, r) => s + r.creditPaise!, 0)
  const debits = salaried.rows.filter(r => r.debitPaise && r.kind !== 'self_transfer_out').reduce((s, r) => s + r.debitPaise!, 0)
  assert.equal(a.cash.depositShareOfCredits, Math.round((salaried.truth.cashDeposits.totalPaise / credits) * 10000) / 10000)
  assert.equal(a.cash.withdrawalShareOfDebits, Math.round((salaried.truth.cashWithdrawals.totalPaise / debits) * 10000) / 10000)
  assert.equal(analyseStatement(input([fixtureRow(1, '2026-04-01', 'debit', rs(5))])).cash.depositShareOfCredits, null)
})

// ---- large and unusual -----------------------------------------------------------------------------

test('large transactions: the default threshold, and the organisation threshold when set', () => {
  const dflt = analyseStatement(salariedInput())
  assert.equal(dflt.largeTransactions.thresholdPaise, M.largeTransaction.defaultPaise)
  assert.equal(dflt.largeTransactions.thresholdSource, 'methodology_default')
  assert.equal(dflt.largeTransactions.count, salaried.truth.largeCredits)
  assert.deepEqual(dflt.largeTransactions.items.map(i => i.transactionId), idsOf('large_credit'))
  const custom = analyseStatement(salariedInput({ settings: { ...DEFAULT_SETTINGS, largeTxnThresholdPaise: rs(30_000) } }))
  assert.equal(custom.largeTransactions.thresholdSource, 'organisation_setting')
  const expected = salaried.rows.filter(r => (r.creditPaise ?? r.debitPaise!) >= rs(30_000)).length
  assert.equal(custom.largeTransactions.count, expected)
  assert.ok(expected > 1)
  for (const i of custom.largeTransactions.items) assert.ok(i.amountPaise >= rs(30_000))
})

test('unusual transactions: the statistical rule (robust z, multiple of the median, floor, minimum sample)', () => {
  const rows: AnalysisRow[] = []
  for (let i = 0; i < 30; i++) rows.push(fixtureRow(i, `2026-04-${String((i % 27) + 1).padStart(2, '0')}`, 'debit', rs(1000 + (i % 5) * 10)))
  rows.push(fixtureRow(100, '2026-04-20', 'debit', rs(60_000)))             // far outside the usual
  rows.push(fixtureRow(101, '2026-04-21', 'debit', rs(2_500)))              // above the median but not by 3x: not unusual
  const a = analyseStatement(input(rows))
  assert.equal(a.unusualTransactions.count, 1)
  assert.equal(a.unusualTransactions.items[0].transactionId, rowId(1100))
  assert.ok(a.unusualTransactions.items[0].robustZ! >= M.unusualTransaction.robustZ)
  assert.ok(a.unusualTransactions.items[0].multipleOfMedian >= M.unusualTransaction.multipleOfMedian)
  assert.match(a.unusualTransactions.rule, /robust z-score/)
  // the same outlier among too few transactions is not judged
  const few = analyseStatement(input([...rows.slice(0, 10), rows[30]]))
  assert.equal(few.unusualTransactions.count, 0)
  // and a large amount under the floor is not unusual
  const small: AnalysisRow[] = []
  for (let i = 0; i < 30; i++) small.push(fixtureRow(i, `2026-04-${String((i % 27) + 1).padStart(2, '0')}`, 'debit', rs(100)))
  small.push(fixtureRow(100, '2026-04-20', 'debit', rs(5_000)))
  assert.equal(analyseStatement(input(small)).unusualTransactions.count, 0)
})

// ---- completeness, evidence, vocabulary ------------------------------------------------------------

test('completeness: months, shares of unclassified, needing review and AI-labelled rows, parse confidence', () => {
  const a = analyseStatement(salariedInput({ parseConfidence: 0.93 }))
  const c = a.completeness
  assert.equal(c.monthsCovered, 6)
  assert.equal(c.fullMonths, 6)
  assert.equal(c.rows, salaried.rows.length)
  assert.equal(c.parseConfidence, 0.93)
  const review = salaried.rows.filter(r => ['cash_deposit', 'cheque_bounce', 'emi_bounce', 'large_credit', 'unsure_credit'].includes(r.kind)).length
  assert.equal(c.needsReviewShare, Math.round((review / salaried.rows.length) * 10000) / 10000)
  assert.equal(c.unclassifiedShare, Math.round((review / salaried.rows.length) * 10000) / 10000)
  assert.equal(c.aiLabelledShare, 0)
  assert.equal(c.balanceRowsShare, 1)
  assert.deepEqual(a.completeness, c)
})

test('every evidence id refers to a transaction of the statement; amounts are integers in paise', () => {
  const input1 = salariedInput()
  const a = analyseStatement(input1)
  const known = new Set(input1.rows.map(r => r.id))
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${path}[${i}]`)); return }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'transactionIds') for (const id of x as string[]) assert.ok(known.has(id), `${path}.${k} has an unknown id`)
        else if (k === 'transactionId' && x !== null) assert.ok(known.has(x as string), `${path}.${k} is unknown`)
        else walk(x, `${path}.${k}`)
      }
    } else if (typeof v === 'number' && path.endsWith('Paise')) assert.ok(Number.isInteger(v), `${path} = ${v} is not whole paise`)
  }
  walk(a, 'analysis')
})

test('the result is decision support: no approve / reject / eligibility wording, no accusation wording, no narration text', () => {
  const a = analyseStatement(salariedInput())
  const json = JSON.stringify(a)
  assert.ok(!/fraud|fake|forged|approv|reject|declin|eligib|creditworth|sanction/i.test(json))
  for (const r of salaried.rows) {
    for (const piece of r.narration.split(/[-]/).filter(p => p.length > 8)) assert.ok(!json.includes(piece), `narration piece "${piece.slice(0, 5)}..." appears in the result`)
  }
  assert.ok(!/RAVI KUMAR|BLUEHILL|ANITA SHARMA|HDFC/.test(json))
  assert.deepEqual(a.methodology, { id: 'statement-analysis', version: '1.0.0' })
})

test('the same input always gives the same result (pure and deterministic)', () => {
  assert.deepEqual(analyseStatement(salariedInput()), analyseStatement(salariedInput()))
})
