import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeNetWorth, type HoldingRow } from './networth.js'
import { computeCashflow, groupOf, type TxnRow } from './cashflow.js'
import { computeInsuranceGaps, METHODOLOGY, type GapHolding } from './insuranceGaps.js'

const h = (data_scope: string, asset_type: string, value: number | null, extra: Partial<HoldingRow> = {}): HoldingRow =>
  ({ data_scope, asset_type, current_value: value, value_source: 'reported', valued_at: '2026-11-01', ...extra })

test('net worth: assets minus liabilities, with partial and quality flags', () => {
  const nw = computeNetWorth([
    h('accounts', 'savings', 100000), h('investments', 'mutual_fund', 400000),
    h('property', 'land', 2000000, { value_source: 'self_declared', valued_at: '2025-01-01' }),
    h('liabilities', 'home_loan', 900000), h('insurance', 'life_insurance', null),
  ], [], '2026-11-30')
  assert.deepEqual(nw.totals, { assets: 2500000, liabilities: 900000, netWorth: 1600000, currency: 'INR' })
  assert.deepEqual(nw.valueSources, { reported: 500000, selfDeclared: 2000000 })
  assert.equal(nw.completeness.partial, true)
  assert.deepEqual(nw.completeness.reasons, ['HOLDINGS_WITHOUT_VALUE', 'INCLUDES_SELF_DECLARED_VALUES', 'STALE_VALUATIONS'])
  assert.equal(nw.freshness.staleValuations, 1)
  assert.equal(nw.byCategory[0].category, 'property')

  const noLiabilities = computeNetWorth([h('investments', 'equity', 50)], ['liabilities', 'accounts'], '2026-11-30')
  assert.equal(noLiabilities.completeness.partial, true)
  assert.deepEqual(noLiabilities.completeness.reasons, ['LIABILITIES_NOT_CONSENTED', 'SOME_ASSET_SCOPES_NOT_CONSENTED'])
  assert.equal(computeNetWorth([h('accounts', 'savings', 10)], [], '2026-11-30').completeness.partial, false)
})

// Builds n months of transactions ending in 2026-11 (the current month in these tests is 2026-12)
function months(n: number, fn: (ym: string, i: number) => TxnRow[]): TxnRow[] {
  const out: TxnRow[] = []
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(2026, 10 - (n - 1 - i), 1))
    out.push(...fn(d.toISOString().slice(0, 7), i))
  }
  return out
}
const t = (date: string, direction: 'credit' | 'debit', amount: number, category: string, cp: string | null): TxnRow =>
  ({ booked_on: date, direction, amount, category, counterparty_hash: cp ? cp.padEnd(64, '0') : null })

test('cashflow: groups, averages over full months, and recurring detection', () => {
  const rows = months(7, (ym, i) => [
    t(`${ym}-01`, 'credit', 100000 + (i % 2) * 2000, 'salary', 'aa'),
    t(`${ym}-05`, 'debit', 30000, 'emi', 'bb'),
    t(`${ym}-12`, 'debit', 2000 + i * 100, 'utilities', 'cc'),
    t(`${ym}-15`, 'debit', 5000, 'transfer_out', null),
    // A grocer paid many times a month is spending, not a recurring obligation
    ...[3, 9, 17, 24].map(d => t(`${ym}-${String(d).padStart(2, '0')}`, 'debit', 400, 'shopping', 'dd')),
    // Card bills vary too much to be "recurring" at a typical amount
    t(`${ym}-20`, 'debit', [5000, 21000, 9000, 30000, 4000, 15000, 26000][i], 'credit_card_payment', 'ee'),
    ...(i % 3 === 0 ? [t(`${ym}-10`, 'debit', 6000, 'insurance_premium', 'ff')] : []),
  ])
  const cf = computeCashflow(rows, { months: 12, today: '2026-12-01' })
  assert.equal(cf.period.months, 7)
  assert.equal(cf.period.fullMonths, 7)
  assert.equal(cf.monthly[0].income, 100000)
  assert.equal(cf.monthly[0].otherOutflows, 5000)
  assert.equal(cf.summary.averageMonthlyIncome, 100857.14)
  assert.ok(cf.summary.incomeVariability! > 0 && cf.summary.incomeVariability! < 0.02)
  const obligations = Object.fromEntries(cf.recurring.obligations.map(r => [r.category, r]))
  assert.equal(obligations.emi.frequency, 'monthly')
  assert.equal(obligations.emi.kind, 'obligation')
  assert.equal(obligations.emi.typicalAmount, 30000)
  assert.equal(obligations.emi.dayOfMonth, 5)
  assert.equal(obligations.utilities.kind, 'regular_payment')
  assert.equal(obligations.insurance_premium.frequency, 'quarterly')
  assert.equal(obligations.shopping, undefined)
  assert.equal(obligations.credit_card_payment, undefined)
  assert.equal(cf.recurring.income[0].category, 'salary')
  assert.ok(cf.recurring.obligations.every(r => r.ref.length === 16))
  assert.equal(groupOf('credit', 'unknown_category'), 'otherInflows')
})

test('cashflow: the current month and a part-started first month are partial; short history has no variability', () => {
  const rows = [
    t('2026-09-20', 'credit', 10000, 'business_income', 'aa'), t('2026-10-02', 'credit', 12000, 'business_income', 'aa'),
    t('2026-11-03', 'credit', 9000, 'business_income', 'aa'), t('2026-12-01', 'credit', 500, 'business_income', 'aa'),
  ]
  const cf = computeCashflow(rows, { months: 12, today: '2026-12-01' })
  assert.deepEqual(cf.monthly.map(m => [m.month, m.partial]), [['2026-09', true], ['2026-10', false], ['2026-11', false], ['2026-12', true]])
  assert.equal(cf.summary.averageMonthlyIncome, 10500)
  assert.equal(cf.summary.incomeVariability, null)
  const window = computeCashflow(rows, { months: 2, today: '2026-12-01' })
  assert.deepEqual(window.monthly.map(m => m.month), ['2026-11', '2026-12'])
  assert.equal(computeCashflow([], { months: 12, today: '2026-12-01' }).period.months, 0)
})

const g = (data_scope: string, asset_type: string, value: number | null, nominee: GapHolding['nominee_status'], attributes: Record<string, unknown> = {}): GapHolding =>
  ({ id: crypto.randomUUID(), data_scope, asset_type, institution_name: 'X', masked_ref: 'XX0001', nominee_status: nominee, current_value: value, attributes })

test('insurance gaps: life need from income and liabilities, health baseline, ended policies, nominees', () => {
  const r = computeInsuranceGaps({
    holdings: [
      g('insurance', 'life_insurance', 0, 'registered', { sumAssured: 5_000_000, policyEndDate: '2040-01-01' }),
      g('insurance', 'life_insurance', 0, 'not_registered', { sumAssured: 250_000, policyEndDate: '2026-01-01', maturityAmount: 418_000 }),
      g('insurance', 'health_insurance', 0, 'registered', { sumAssured: 300_000, policyEndDate: '2027-01-15' }),
      g('accounts', 'savings', 50_000, 'unknown'), g('investments', 'equity', 200_000, 'not_registered'),
      g('liabilities', 'home_loan', 2_000_000, 'unknown'),
    ],
    monthlyIncome: 100_000, incomeFullMonths: 12, transactionsConsented: true, liabilities: 2_000_000, asOf: '2026-11-30',
  })
  assert.equal(r.methodology.version, METHODOLOGY.version)
  assert.equal(r.coverage.life.estimatedNeed, 100_000 * 12 * 10 + 2_000_000)
  assert.equal(r.coverage.life.totalSumAssured, 5_000_000, 'the ended policy does not count')
  assert.equal(r.coverage.life.gap, 9_000_000)
  assert.equal(r.coverage.life.status, 'gap')
  assert.equal(r.coverage.health.status, 'below_baseline')
  const ended = r.policies.find(p => p.status === 'ended')!
  assert.equal(ended.possiblyUnclaimedAmount, 418_000)
  assert.equal(r.policies.find(p => p.type === 'health_insurance')!.status, 'expiring')
  assert.equal(r.nomineeGaps.notRegistered, 2)
  assert.equal(r.nomineeGaps.unknown, 1, 'liabilities are not nominee gaps')
  assert.equal(r.nomineeGaps.valueWithoutNominee, 250_000)
  assert.deepEqual(r.reasonCodes, ['HEALTH_COVER_BELOW_BASELINE', 'LIFE_COVER_BELOW_NEED', 'NOMINEE_NOT_REGISTERED', 'NOMINEE_UNKNOWN', 'POLICY_ENDED', 'POLICY_EXPIRING'])
})

test('insurance gaps: without consented income the life need is not assessed, and says why', () => {
  const none = computeInsuranceGaps({ holdings: [], monthlyIncome: null, incomeFullMonths: 0, transactionsConsented: false, liabilities: null, asOf: '2026-11-30' })
  assert.equal(none.coverage.life.status, 'none')
  assert.deepEqual(none.coverage.life.reasons, ['INCOME_NOT_CONSENTED'])
  assert.equal(none.coverage.health.status, 'none')
  assert.ok(none.reasonCodes.includes('NO_LIFE_COVER') && none.reasonCodes.includes('NO_HEALTH_COVER'))
  const short = computeInsuranceGaps({
    holdings: [g('insurance', 'life_insurance', 0, 'registered', { sumAssured: 1_000_000 })],
    monthlyIncome: null, incomeFullMonths: 2, transactionsConsented: true, liabilities: null, asOf: '2026-11-30',
  })
  assert.equal(short.coverage.life.status, 'not_assessed')
  assert.deepEqual(short.coverage.life.reasons, ['INSUFFICIENT_INCOME_HISTORY'])
})
