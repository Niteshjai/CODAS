import 'dotenv/config'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeLendingAssessment, LENDING_MODEL } from './lending.js'
import { computeWealthSummary } from './wealth.js'
import { computeEstateReport, LEAD_DISCLAIMER, PROPERTY_DISCLAIMER } from './estate.js'
import { emiFor, inrText, type HoldingLike } from './format.js'
import { computeCashflow, type TxnRow } from '../insights/cashflow.js'
import { CircuitBreaker, CircuitOpenError, TimeoutError, withTimeout } from '../reliability/circuitBreaker.js'
import { validateNarrative } from '../ai/llm.js'
import { findPii } from '../privacy/piiGuard.js'

let n = 0
const h = (data_scope: string, asset_type: string, value: number | null, extra: Partial<HoldingLike> = {}): HoldingLike => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, data_scope, asset_type, institution_name: 'Bank', masked_ref: 'XX0001',
  holding: 'single', nominee_status: 'registered', current_value: value, value_source: 'reported', valued_at: '2026-11-01', attributes: {}, ...extra,
})

function cashflowOf(monthlyIncome: number, emis: number[], opts: { months?: number; charges?: boolean; jitter?: number } = {}) {
  const rows: TxnRow[] = []
  const months = opts.months ?? 12
  for (let i = 0; i < months; i++) {
    const d = new Date(Date.UTC(2026, 10 - (months - 1 - i), 1)).toISOString().slice(0, 7)
    rows.push({ booked_on: `${d}-01`, direction: 'credit', amount: monthlyIncome * (1 + (opts.jitter ?? 0) * (i % 2 ? 1 : -1)), category: 'salary', counterparty_hash: 'a'.repeat(64) })
    emis.forEach((e, k) => rows.push({ booked_on: `${d}-05`, direction: 'debit', amount: e, category: 'emi', counterparty_hash: String(k + 1).repeat(64) }))
    if (opts.charges) rows.push({ booked_on: `${d}-08`, direction: 'debit', amount: 590, category: 'fees_charges', counterparty_hash: 'f'.repeat(64) })
  }
  return computeCashflow(rows, { months: 12, today: '2026-12-01' })
}
const DECISION = /\b(approv\w*|reject\w*|declin\w*|sanction\w*|eligib\w*)\b/i

test('lending: a steady earner with low EMIs, liquid savings and collateral scores in the top band', () => {
  const r = computeLendingAssessment({
    cashflow: cashflowOf(150_000, [20_000]), liabilitiesConsented: true, asOf: '2026-11-30',
    holdings: [h('accounts', 'savings', 600_000), h('investments', 'mutual_fund', 900_000), h('accounts', 'term_deposit', 500_000),
      h('liabilities', 'home_loan', 2_000_000, { attributes: { emiAmount: 20_000 } })],
    request: { amount: 500_000, tenureMonths: 36, annualRatePct: 11 },
  })
  assert.equal(r.scoreBand, 'A')
  assert.equal(r.model.version, LENDING_MODEL.version)
  assert.equal(r.metrics.existingMonthlyObligations, 20_000, 'declared and detected EMIs are not double counted')
  assert.ok(Math.abs(r.metrics.proposedEmi - emiFor(500_000, 11, 36)) < 0.01)
  assert.ok(r.reasonCodes.includes('INCOME_STABLE') && r.reasonCodes.includes('REGULAR_INCOME_DETECTED'))
  assert.equal(r.collateral.items.find(i => i.type === 'term_deposit')!.lendableValue, 450_000)
  assert.equal(r.collateral.items.some(i => i.type === 'savings'), false, 'transaction accounts are not collateral')
  assert.equal(r.humanReview.required, false)
  assert.equal(r.dataQuality.completeness, 'full')
  assert.ok(!DECISION.test(JSON.stringify(r).replace(r.disclaimer, '')), 'no decision language in the result')
})

test('lending: over-indebted with overdues and bounce charges lands low and asks for review', () => {
  const r = computeLendingAssessment({
    cashflow: cashflowOf(65_000, [14_200, 11_800, 9_600], { charges: true }), liabilitiesConsented: true, asOf: '2026-11-30',
    holdings: [h('accounts', 'savings', 6_000), h('liabilities', 'personal_loan', 245_000, { attributes: { emiAmount: 11_800, overdueAmount: 11_800 } }),
      h('liabilities', 'personal_loan', 310_000, { attributes: { emiAmount: 14_200 } }), h('liabilities', 'personal_loan', 188_000, { attributes: { emiAmount: 9_600 } }),
      h('liabilities', 'credit_card', 142_000, { attributes: { creditLimit: 150_000 } })],
    request: { amount: 200_000, tenureMonths: 24 },
  })
  assert.ok(['D', 'E'].includes(r.scoreBand), r.scoreBand)
  assert.ok(r.reasonCodes.includes('FOIR_VERY_HIGH'))
  assert.ok(r.reasonCodes.includes('OVERDUE_ON_EXISTING_CREDIT'))
  assert.ok(r.dataQuality.flags.includes('NOTIONAL_CARD_OBLIGATION'))
  assert.deepEqual(r.humanReview.reasons.slice(0, 2), ['LOW_SCORE_BAND', 'OVERDUE_ON_EXISTING_CREDIT'])
  assert.ok(r.metrics.foir! >= 0.8)
})

test('lending: without consented transactions there is no score, only insufficient_data', () => {
  const r = computeLendingAssessment({ cashflow: null, liabilitiesConsented: false, holdings: [h('property', 'land', 4_000_000, { value_source: 'self_declared' })], request: { amount: 1_000_000 }, asOf: '2026-11-30' })
  assert.equal(r.scoreBand, 'insufficient_data')
  assert.equal(r.score, null)
  assert.deepEqual(r.dataQuality.flags, ['LIABILITIES_NOT_CONSENTED', 'SELF_DECLARED_COLLATERAL', 'TRANSACTIONS_NOT_CONSENTED'])
  assert.equal(r.collateral.items[0].ltv, 0.2, 'land 40% halved because self-declared')
  assert.deepEqual(r.collateral.items[0].haircutReasons, ['ASSET_TYPE', 'SELF_DECLARED'])
  assert.ok(r.humanReview.required)
  assert.equal(r.dataQuality.completeness, 'insufficient')
})

test('lending: a thin file is capped and flagged; statutory savings are never collateral', () => {
  const r = computeLendingAssessment({
    cashflow: cashflowOf(30_000, [], { months: 4, jitter: 0.4 }), liabilitiesConsented: true, asOf: '2026-11-30',
    holdings: [h('investments', 'epf', 500_000), h('investments', 'ppf', 200_000)], request: {},
  })
  assert.ok(r.dataQuality.flags.includes('THIN_FILE'))
  assert.equal(r.components.find(c => c.name === 'income_stability')!.points, 5)
  assert.equal(r.collateral.items.length, 0)
  assert.equal(r.components.find(c => c.name === 'collateral')!.assessed, false, 'no amount requested: collateral not scored')
  assert.ok(r.humanReview.reasons.includes('THIN_FILE'))
})

test('EMI and rupee formatting', () => {
  assert.equal(Math.round(emiFor(1_000_000, 12, 12) * 100) / 100, 88848.79)
  assert.equal(emiFor(1200, 0, 12), 100)
  assert.equal(inrText(42_300), 'Rs 42,300')
  assert.equal(inrText(1_250_000), 'Rs 12.5 lakh')
  assert.equal(inrText(48_000_000), 'Rs 4.8 crore')
  assert.equal(findPii(inrText(1_500_000_000)), null, 'large amounts carry no long digit runs')
})

test('wealth: allocation, concentration and liquidity flags', () => {
  const w = computeWealthSummary([
    h('investments', 'equity', 8_000_000, { institution_name: 'Broker A' }), h('investments', 'mutual_fund', 1_000_000, { institution_name: 'AMC B' }),
    h('accounts', 'savings', 200_000, { institution_name: 'Bank C' }), h('property', 'residential_property', 30_000_000, { value_source: 'self_declared', nominee_status: 'not_registered' }),
    h('liabilities', 'home_loan', 5_000_000),
  ], { monthlyOutgoings: 400_000, liabilities: 5_000_000 })
  const codes = w.flags.map(f => f.code)
  for (const c of ['CONCENTRATION_SINGLE_HOLDING', 'CONCENTRATION_ASSET_CLASS', 'CONCENTRATION_INSTITUTION', 'ILLIQUID_HEAVY', 'NOMINEE_GAPS']) assert.ok(codes.includes(c), c)
  assert.equal(codes.includes('EMERGENCY_BUFFER_BELOW_6_MONTHS'), false, '9.2M liquid covers 23 months')
  assert.equal(w.allocation[0].assetClass, 'real_estate')
  assert.equal(w.totals.financialAssets, 9_200_000)
  assert.ok(Math.abs(w.allocation.reduce((s, a) => s + a.share, 0) - 1) <= 0.02, 'shares add up to 100% (rounded)')
})

test('estate: inventory, nominee gaps, and leads with confidence and disclaimers', () => {
  const r = computeEstateReport([
    h('accounts', 'savings', 214_380, { attributes: { accountStatus: 'dormant' }, nominee_status: 'not_registered' }),
    h('accounts', 'term_deposit', 362_000, { attributes: { maturityDate: '2021-09-15' }, nominee_status: 'not_registered' }),
    h('insurance', 'life_insurance', 0, { attributes: { policyEndDate: '2024-05-15', maturityAmount: 418_000 } }),
    h('investments', 'equity', 510_000, { institution_name: 'Registrar folio (physical shares)' }),
    h('property', 'land', 900_000, { value_source: 'self_declared', attributes: { accountStatus: 'dormant' } }),
    h('liabilities', 'gold_loan', 85_000),
  ], '2026-11-30')
  const rules = Object.fromEntries(r.probableUnclaimed.filter(l => l.type !== 'land').map(l => [l.rule, l]))
  assert.equal(rules.DORMANT_ACCOUNT.confidence, 'high')
  assert.equal(rules.MATURED_DEPOSIT_NOT_RENEWED.confidence, 'high')
  assert.equal(rules.POLICY_ENDED_WITH_MATURITY_AMOUNT.estimatedValue, 418_000)
  assert.equal(rules.PHYSICAL_SHARES.confidence, 'medium')
  assert.ok(r.probableUnclaimed.some(l => l.type === 'land' && l.confidence === 'low'), 'self-declared leads are low confidence')
  assert.ok(r.probableUnclaimed.every(l => l.disclaimer === LEAD_DISCLAIMER))
  assert.ok(r.disclaimers.includes(PROPERTY_DISCLAIMER))
  assert.equal(r.inventory.find(i => i.type === 'land')!.verification, 'unverified')
  assert.equal(r.summary.netEstate, 214_380 + 362_000 + 510_000 + 900_000 - 85_000)
  assert.equal(r.summary.withoutRegisteredNominee, 2)
})

test('circuit breaker: opens after repeated failures, lets one trial through, closes on success', async () => {
  let now = 0
  const b = new CircuitBreaker('v', { failureThreshold: 3, coolDownMs: 1000, now: () => now })
  const fail = () => b.run(async () => { throw new Error('x') })
  for (let i = 0; i < 3; i++) await assert.rejects(fail(), /x/)
  assert.equal(b.state, 'open')
  await assert.rejects(b.run(async () => 1), CircuitOpenError)
  now = 1000
  assert.equal(b.state, 'half_open')
  await assert.rejects(fail(), /x/)
  assert.equal(b.state, 'open', 'a failed trial reopens it')
  now = 2000
  assert.equal(await b.run(async () => 42), 42)
  assert.equal(b.state, 'closed')
  await assert.rejects(withTimeout(() => new Promise(r => setTimeout(r, 200)), 20), TimeoutError)
  assert.equal(await withTimeout(async () => 'fast', 200), 'fast')
})

test('narrative validation rejects decision language, identifiers and odd lengths', () => {
  assert.equal(validateNarrative('The customer has a steady income and moderate EMIs relative to it, with a comfortable buffer of savings.'), null)
  assert.equal(validateNarrative('Based on these figures the loan should be approved for this customer without further checks.'), 'decision_language')
  assert.equal(validateNarrative('This applicant is not eligible because the income is irregular and the obligations are high.'), 'decision_language')
  assert.equal(validateNarrative('Income is steady. Contact the customer at 9876543210 to confirm the employer and salary details.'), 'identifier')
  assert.equal(validateNarrative('Too short.'), 'length')
})

test('estate: one lead per holding even when several rules match', () => {
  const r = computeEstateReport([
    h('accounts', 'term_deposit', 362_000, { attributes: { maturityDate: '2021-09-15', accountStatus: 'dormant' } }),
  ], '2026-11-30')
  assert.equal(r.probableUnclaimed.length, 1)
  assert.equal(r.summary.leads, 1)
  assert.match(r.probableUnclaimed[0].explanation, /dormant.*matured/)
})

