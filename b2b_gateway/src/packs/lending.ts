import type { Cashflow } from '../insights/cashflow.js'
import { attrNumber, emiFor, inrText, pct, round2, valueOf, type HoldingLike } from './format.js'

// Lending pack: DECISION SUPPORT for a credit officer. It never outputs approve or reject: it
// returns a score band, the reason codes behind it, the metrics, data-quality flags, and whether
// a human should review. Every result stores the model id and version that produced it.
//
// All thresholds and haircuts below are part of the versioned model and are illustrative
// defaults to be calibrated with each institution's credit policy; changing any of them is a new
// model version.

export const LENDING_MODEL = {
  id: 'lending-support',
  version: '1.0.0',
  defaultAnnualRatePct: 12,
  cardNotionalObligationPct: 0.05,
  selfDeclaredExtraHaircut: 0.5,
  // Share of value usable as collateral, by asset type (illustrative; not regulatory LTV limits)
  ltv: {
    term_deposit: 0.9, recurring_deposit: 0.85, government_security: 0.8, bond: 0.7, sovereign_gold_bond: 0.7, gold: 0.7,
    mutual_fund: 0.5, equity: 0.5, etf: 0.5, reit: 0.4, invit: 0.4,
    residential_property: 0.6, commercial_property: 0.5, land: 0.4,
  } as Record<string, number>,
  // Not offered as collateral: statutory retirement savings, transaction accounts, insurance cover
  notPledgeable: ['epf', 'ppf', 'nps', 'savings', 'current', 'aif', 'other_investment'],
} as const

export interface LoanRequest { amount?: number; tenureMonths?: number; annualRatePct?: number; proposedEmi?: number }

export interface LendingInputs {
  cashflow: Cashflow | null
  holdings: HoldingLike[]
  liabilitiesConsented: boolean
  request: LoanRequest
  asOf: string
}

interface Component { name: string; points: number; maxPoints: number; assessed: boolean; reasonCodes: string[] }

const REASON_TEXT: Record<string, (m: Record<string, string>) => string> = {
  FOIR_LOW: m => `Existing and proposed EMIs take ${m.foir} of average monthly income, which leaves ample room.`,
  FOIR_MODERATE: m => `Existing and proposed EMIs take ${m.foir} of average monthly income.`,
  FOIR_HIGH: m => `Existing and proposed EMIs take ${m.foir} of average monthly income, which is high.`,
  FOIR_VERY_HIGH: m => `Existing and proposed EMIs take ${m.foir} of average monthly income, which leaves little for living costs.`,
  INCOME_STABLE: () => 'Monthly income has been steady.',
  INCOME_MODERATELY_VARIABLE: () => 'Monthly income varies moderately from month to month.',
  INCOME_VOLATILE: () => 'Monthly income varies a lot from month to month.',
  REGULAR_INCOME_DETECTED: () => 'A regular salary or pension credit was detected.',
  SHORT_HISTORY: m => `Only ${m.fullMonths} full months of transactions were available.`,
  THIN_FILE: m => `Only ${m.fullMonths} full months of transactions were available, too few for a reliable view.`,
  OVERDUE_ON_EXISTING_CREDIT: m => `Existing loans or cards show overdue amounts of ${m.overdue}.`,
  FREQUENT_CHARGES_OR_RETURNS: () => 'Bank charges or returned payments appear in several months.',
  HIGH_CARD_UTILISATION: () => 'Credit card balances are close to their limits.',
  NO_ADVERSE_CONDUCT_SEEN: () => 'No overdue amounts or repeated charges were seen in the shared data.',
  CONDUCT_NOT_ASSESSABLE: () => 'Repayment conduct could not be assessed from the shared data.',
  BUFFER_STRONG: m => `Liquid savings cover about ${m.months} months of EMIs.`,
  BUFFER_ADEQUATE: m => `Liquid savings cover about ${m.months} months of EMIs.`,
  BUFFER_THIN: () => 'Liquid savings are small relative to monthly EMIs.',
  COLLATERAL_COVERS_REQUEST: m => `Pledgeable assets after haircuts (${m.lendable}) cover the amount requested.`,
  COLLATERAL_PARTIAL: m => `Pledgeable assets after haircuts (${m.lendable}) cover part of the amount requested.`,
  COLLATERAL_LOW: () => 'Few pledgeable assets were found relative to the amount requested.',
  INCOME_NOT_DETECTED: () => 'No regular income could be identified, so repayment capacity was not scored.',
}

export function computeLendingAssessment(input: LendingInputs) {
  const flags = new Set<string>()
  const cf = input.cashflow
  if (!cf) flags.add('TRANSACTIONS_NOT_CONSENTED')
  if (!input.liabilitiesConsented) flags.add('LIABILITIES_NOT_CONSENTED')
  const fullMonths = cf?.period.fullMonths ?? 0
  const income = cf && fullMonths >= 3 ? cf.summary.averageMonthlyIncome : 0
  if (cf && fullMonths < 6) flags.add('THIN_FILE')
  else if (cf && fullMonths < 9) flags.add('SHORT_HISTORY')
  if (cf && income <= 0) flags.add('INCOME_NOT_DETECTED')

  // ---- obligations ----------------------------------------------------------------------------
  const obligations: { source: 'declared' | 'detected'; type: string; monthlyAmount: number; notional: boolean }[] = []
  let overdue = 0
  let cardUtilisationHigh = false
  for (const h of input.holdings.filter(x => x.data_scope === 'liabilities')) {
    overdue += attrNumber(h, 'overdueAmount') ?? 0
    if (h.asset_type === 'credit_card') {
      const limit = attrNumber(h, 'creditLimit')
      if (limit && valueOf(h) / limit > 0.8) cardUtilisationHigh = true
      if (valueOf(h) > 0) {
        obligations.push({ source: 'declared', type: 'credit_card', monthlyAmount: round2(valueOf(h) * LENDING_MODEL.cardNotionalObligationPct), notional: true })
        flags.add('NOTIONAL_CARD_OBLIGATION')
      }
    } else {
      const emi = attrNumber(h, 'emiAmount')
      if (emi) obligations.push({ source: 'declared', type: h.asset_type, monthlyAmount: emi, notional: false })
    }
  }
  const declared = obligations.reduce((s, o) => s + o.monthlyAmount, 0)
  for (const r of cf?.recurring.obligations ?? []) {
    if (!r.active || !['emi', 'mandate_debit'].includes(r.category)) continue
    obligations.push({ source: 'detected', type: r.category, monthlyAmount: round2(r.frequency === 'quarterly' ? r.typicalAmount / 3 : r.typicalAmount), notional: false })
  }
  const detected = obligations.filter(o => o.source === 'detected').reduce((s, o) => s + o.monthlyAmount, 0)
  // Declared and detected EMIs describe the same loans: take the larger, never the sum
  const existing = round2(Math.max(declared, detected))
  const req = input.request
  const proposedEmi = round2(req.proposedEmi ?? (req.amount && req.tenureMonths ? emiFor(req.amount, req.annualRatePct ?? LENDING_MODEL.defaultAnnualRatePct, req.tenureMonths) : 0))
  const foir = income > 0 ? round2((existing + proposedEmi) / income) : null

  // ---- collateral -----------------------------------------------------------------------------
  const collateral = input.holdings.filter(h => h.data_scope !== 'liabilities' && h.data_scope !== 'insurance').flatMap(h => {
    const base = LENDING_MODEL.ltv[h.asset_type]
    const value = valueOf(h)
    if (base === undefined || value <= 0 || h.attributes.accountStatus === 'dormant' || h.attributes.accountStatus === 'closed') return []
    const selfDeclared = h.value_source === 'self_declared'
    if (selfDeclared) flags.add('SELF_DECLARED_COLLATERAL')
    const ltv = round2(base * (selfDeclared ? LENDING_MODEL.selfDeclaredExtraHaircut : 1))
    return [{ holdingId: h.id, type: h.asset_type, value, valueSource: h.value_source, ltv, haircutReasons: selfDeclared ? ['ASSET_TYPE', 'SELF_DECLARED'] : ['ASSET_TYPE'], lendableValue: round2(value * ltv) }]
  })
  const lendable = round2(collateral.reduce((s, c) => s + c.lendableValue, 0))
  const coverage = req.amount ? round2(lendable / req.amount) : null
  const staleBefore = new Date(Date.parse(input.asOf) - 180 * 86_400_000).toISOString().slice(0, 10)
  if (input.holdings.some(h => h.valued_at && h.valued_at < staleBefore && LENDING_MODEL.ltv[h.asset_type] !== undefined)) flags.add('STALE_VALUATIONS')

  // ---- liquidity --------------------------------------------------------------------------------
  const liquid = input.holdings
    .filter(h => ['savings', 'current', 'term_deposit', 'recurring_deposit', 'mutual_fund', 'equity', 'etf'].includes(h.asset_type) && h.attributes.accountStatus !== 'dormant')
    .reduce((s, h) => s + valueOf(h), 0)
  const monthlyBurden = existing + proposedEmi
  const monthsCovered = monthlyBurden > 0 ? round2(liquid / monthlyBurden) : null

  // ---- components -------------------------------------------------------------------------------
  const components: Component[] = []
  const incomeOk = cf !== null && fullMonths >= 3 && income > 0
  {
    const c: Component = { name: 'repayment_capacity', points: 0, maxPoints: 35, assessed: incomeOk, reasonCodes: [] }
    if (incomeOk && foir !== null) {
      const [points, code] = foir <= 0.3 ? [35, 'FOIR_LOW'] : foir <= 0.4 ? [30, 'FOIR_LOW'] : foir <= 0.5 ? [22, 'FOIR_MODERATE'] : foir <= 0.6 ? [12, 'FOIR_HIGH'] : foir <= 0.7 ? [5, 'FOIR_HIGH'] : [0, 'FOIR_VERY_HIGH']
      c.points = points as number; c.reasonCodes.push(code as string)
    } else if (cf) c.reasonCodes.push('INCOME_NOT_DETECTED')
    components.push(c)
  }
  {
    const c: Component = { name: 'income_stability', points: 0, maxPoints: 25, assessed: incomeOk, reasonCodes: [] }
    if (incomeOk) {
      const v = cf!.summary.incomeVariability ?? 1
      if (fullMonths < 6) { c.points = 5; c.reasonCodes.push('THIN_FILE') }
      else {
        const [points, code] = v <= 0.15 ? [25, 'INCOME_STABLE'] : v <= 0.3 ? [17, 'INCOME_MODERATELY_VARIABLE'] : [8, 'INCOME_VOLATILE']
        c.points = fullMonths < 9 ? Math.min(points as number, 15) : points as number
        c.reasonCodes.push(code as string)
        if (fullMonths < 9) c.reasonCodes.push('SHORT_HISTORY')
      }
      if (cf!.recurring.income.some(r => r.active && ['salary', 'pension'].includes(r.category))) c.reasonCodes.push('REGULAR_INCOME_DETECTED')
    }
    components.push(c)
  }
  {
    const assessable = input.liabilitiesConsented || cf !== null
    const c: Component = { name: 'credit_conduct', points: 0, maxPoints: 20, assessed: assessable, reasonCodes: [] }
    if (!assessable) c.reasonCodes.push('CONDUCT_NOT_ASSESSABLE')
    else if (overdue > 0) c.reasonCodes.push('OVERDUE_ON_EXISTING_CREDIT')
    else {
      const chargeMonths = cf?.categories.find(x => x.category === 'fees_charges')?.monthsPresent ?? 0
      if (chargeMonths >= 3) { c.points = 8; c.reasonCodes.push('FREQUENT_CHARGES_OR_RETURNS') } else { c.points = 20; c.reasonCodes.push('NO_ADVERSE_CONDUCT_SEEN') }
      if (cardUtilisationHigh) { c.points = Math.max(0, c.points - 5); c.reasonCodes.push('HIGH_CARD_UTILISATION') }
    }
    components.push(c)
  }
  {
    const c: Component = { name: 'liquidity_buffer', points: 0, maxPoints: 10, assessed: monthsCovered !== null, reasonCodes: [] }
    if (monthsCovered !== null) {
      const [points, code] = monthsCovered >= 6 ? [10, 'BUFFER_STRONG'] : monthsCovered >= 3 ? [6, 'BUFFER_ADEQUATE'] : [0, 'BUFFER_THIN']
      c.points = points as number; c.reasonCodes.push(code as string)
    }
    components.push(c)
  }
  {
    const c: Component = { name: 'collateral', points: 0, maxPoints: 10, assessed: coverage !== null, reasonCodes: [] }
    if (coverage !== null) {
      const [points, code] = coverage >= 1 ? [10, 'COLLATERAL_COVERS_REQUEST'] : coverage >= 0.5 ? [5, 'COLLATERAL_PARTIAL'] : [0, 'COLLATERAL_LOW']
      c.points = points as number; c.reasonCodes.push(code as string)
    }
    components.push(c)
  }

  // Score over the components that could be assessed; no score at all without income
  const assessed = components.filter(c => c.assessed)
  const max = assessed.reduce((s, c) => s + c.maxPoints, 0)
  const score = incomeOk && max > 0 ? Math.round((assessed.reduce((s, c) => s + c.points, 0) / max) * 100) : null
  const scoreBand = score === null ? 'insufficient_data' : score >= 80 ? 'A' : score >= 65 ? 'B' : score >= 50 ? 'C' : score >= 35 ? 'D' : 'E'

  // Reason codes, the ones that cost most points first
  const reasonCodes = [...new Set(components.sort((a, b) => (b.maxPoints - b.points) - (a.maxPoints - a.points)).flatMap(c => c.reasonCodes))]

  const reviewReasons: string[] = []
  if (scoreBand === 'insufficient_data') reviewReasons.push('INSUFFICIENT_DATA')
  if (scoreBand === 'D' || scoreBand === 'E') reviewReasons.push('LOW_SCORE_BAND')
  if (overdue > 0) reviewReasons.push('OVERDUE_ON_EXISTING_CREDIT')
  for (const f of ['THIN_FILE', 'TRANSACTIONS_NOT_CONSENTED', 'LIABILITIES_NOT_CONSENTED']) if (flags.has(f)) reviewReasons.push(f)

  const textVars: Record<string, string> = {
    foir: foir === null ? 'n/a' : pct(foir), fullMonths: String(fullMonths), overdue: inrText(overdue),
    months: monthsCovered === null ? 'n/a' : String(Math.round(monthsCovered)), lendable: inrText(lendable),
  }
  const reasons = reasonCodes.filter(c => REASON_TEXT[c]).map(c => REASON_TEXT[c](textVars))
  const completeness = flags.has('TRANSACTIONS_NOT_CONSENTED') || flags.has('INCOME_NOT_DETECTED') ? 'insufficient'
    : flags.has('LIABILITIES_NOT_CONSENTED') || flags.has('THIN_FILE') || flags.has('SHORT_HISTORY') ? 'partial' : 'full'

  return {
    model: { id: LENDING_MODEL.id, version: LENDING_MODEL.version },
    scoreBand, score,
    components: components.map(({ name, points, maxPoints, assessed: a, reasonCodes: rc }) => ({ name, points, maxPoints, assessed: a, reasonCodes: rc })),
    reasonCodes,
    reasons,
    metrics: {
      averageMonthlyIncome: income, incomeVariability: cf?.summary.incomeVariability ?? null, fullMonthsOfHistory: fullMonths,
      existingMonthlyObligations: existing, proposedEmi, foir, liquidAssets: round2(liquid), monthsOfObligationsCovered: monthsCovered, overdueAmount: overdue,
    },
    obligations,
    collateral: { items: collateral, totalLendable: lendable, coverageOfRequest: coverage },
    dataQuality: { completeness, flags: [...flags].sort() },
    humanReview: { required: reviewReasons.length > 0, reasons: reviewReasons },
    disclaimer: 'Decision support only. This is not a credit decision: the institution decides under its own credit policy, after its own checks.',
  }
}

export type LendingResult = ReturnType<typeof computeLendingAssessment>

export function lendingFacts(r: LendingResult) {
  return {
    headline: r.score === null ? 'Repayment capacity could not be scored from the shared data.' : `Decision-support score band ${r.scoreBand} (${r.score} of 100) under model ${r.model.id} ${r.model.version}.`,
    reasons: r.reasons,
    metrics: {
      averageMonthlyIncome: inrText(r.metrics.averageMonthlyIncome), existingMonthlyObligations: inrText(r.metrics.existingMonthlyObligations),
      proposedEmi: inrText(r.metrics.proposedEmi), foir: r.metrics.foir === null ? null : pct(r.metrics.foir), monthsOfHistory: r.metrics.fullMonthsOfHistory,
    },
    dataQuality: r.dataQuality,
  }
}

export const lendingTemplate = (r: LendingResult) => [lendingFacts(r).headline, ...r.reasons,
  r.dataQuality.flags.length ? `Data-quality notes: ${r.dataQuality.flags.join(', ').toLowerCase().replace(/_/g, ' ')}.` : ''].filter(Boolean).join(' ')
