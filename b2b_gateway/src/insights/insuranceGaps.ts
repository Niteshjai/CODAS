// Insurance coverage gaps and nominee gaps. Rule-of-thumb DECISION SUPPORT for the institution's
// adviser, not advice to the customer and not an underwriting decision. Every rule and constant is
// part of a versioned methodology that is returned with each result, so a result can always be
// traced to the rules that produced it.

export const METHODOLOGY = {
  id: 'insurance-gaps',
  version: '1.0.0',
  lifeCoverIncomeMultiple: 10,
  healthCoverBaseline: 500_000,
  expiringWithinDays: 90,
  minFullMonthsForIncome: 3,
  notes: [
    'Life cover need = annual income x 10 + outstanding liabilities (a common rule of thumb; it ignores existing assets, dependants and goals).',
    'Health cover is compared with a baseline of Rs 5,00,000 per customer; family size and city are not known.',
    'Income is the average of full months of categorised income from consented transactions.',
    'Only policies and holdings the customer consented to share are considered.',
  ],
} as const

export interface GapHolding {
  id: string
  data_scope: string
  asset_type: string
  institution_name: string | null
  masked_ref: string | null
  nominee_status: 'registered' | 'not_registered' | 'unknown'
  current_value: string | number | null
  attributes: Record<string, unknown>
}

export interface GapInputs {
  holdings: GapHolding[]
  /** Average monthly income over full months, or null if transactions are not consented or too short. */
  monthlyIncome: number | null
  incomeFullMonths: number
  transactionsConsented: boolean
  /** Outstanding liabilities, or null if liabilities are not consented. */
  liabilities: number | null
  asOf: string
}

const round = (n: number) => Math.round(n)
const num = (v: unknown) => (typeof v === 'number' ? v : null)

export function computeInsuranceGaps(input: GapInputs) {
  const reasonCodes = new Set<string>()
  const expiringBy = new Date(Date.parse(input.asOf) + METHODOLOGY.expiringWithinDays * 86_400_000).toISOString().slice(0, 10)

  const policies = input.holdings.filter(h => h.data_scope === 'insurance').map(h => {
    const end = typeof h.attributes.policyEndDate === 'string' ? h.attributes.policyEndDate : null
    const status = !end ? 'unknown' : end < input.asOf ? 'ended' : end <= expiringBy ? 'expiring' : 'active'
    if (status === 'ended') reasonCodes.add('POLICY_ENDED')
    if (status === 'expiring') reasonCodes.add('POLICY_EXPIRING')
    return {
      holdingId: h.id, type: h.asset_type, institution: h.institution_name, maskedRef: h.masked_ref,
      sumAssured: num(h.attributes.sumAssured), premiumAmount: num(h.attributes.premiumAmount),
      premiumFrequency: typeof h.attributes.premiumFrequency === 'string' ? h.attributes.premiumFrequency : null,
      policyEndDate: end, status, nominee: h.nominee_status,
      ...(status === 'ended' && num(h.attributes.maturityAmount) ? { possiblyUnclaimedAmount: num(h.attributes.maturityAmount) } : {}),
    }
  })
  const inForce = policies.filter(p => p.status !== 'ended')
  const sumOf = (type: string) => inForce.filter(p => p.type === type).reduce((s, p) => s + (p.sumAssured ?? 0), 0)

  // Life cover
  const lifeCover = sumOf('life_insurance')
  let life: { status: string; totalSumAssured: number; estimatedNeed: number | null; gap: number | null; basis: Record<string, unknown> | null; reasons: string[] }
  if (input.monthlyIncome === null || input.monthlyIncome <= 0) {
    const reason = !input.transactionsConsented ? 'INCOME_NOT_CONSENTED' : input.incomeFullMonths < METHODOLOGY.minFullMonthsForIncome ? 'INSUFFICIENT_INCOME_HISTORY' : 'NO_INCOME_DETECTED'
    life = { status: lifeCover > 0 ? 'not_assessed' : 'none', totalSumAssured: lifeCover, estimatedNeed: null, gap: null, basis: null, reasons: [reason] }
    if (lifeCover === 0) reasonCodes.add('NO_LIFE_COVER')
    reasonCodes.add(`LIFE_NEED_NOT_ASSESSED_${reason}`)
  } else {
    const annualIncome = input.monthlyIncome * 12
    const need = annualIncome * METHODOLOGY.lifeCoverIncomeMultiple + (input.liabilities ?? 0)
    const gap = Math.max(0, need - lifeCover)
    const reasons: string[] = []
    if (input.liabilities === null) reasons.push('LIABILITIES_NOT_CONSENTED')
    const status = lifeCover === 0 ? 'none' : gap > 0 ? 'gap' : 'adequate'
    if (status === 'none') reasonCodes.add('NO_LIFE_COVER')
    if (status === 'gap') reasonCodes.add('LIFE_COVER_BELOW_NEED')
    life = {
      status, totalSumAssured: lifeCover, estimatedNeed: round(need), gap: round(gap),
      basis: { annualIncome: round(annualIncome), incomeMultiple: METHODOLOGY.lifeCoverIncomeMultiple, liabilities: input.liabilities === null ? null : round(input.liabilities), incomeFullMonths: input.incomeFullMonths },
      reasons,
    }
  }

  // Health cover
  const healthCover = sumOf('health_insurance')
  const healthStatus = healthCover === 0 ? 'none' : healthCover < METHODOLOGY.healthCoverBaseline ? 'below_baseline' : 'adequate'
  if (healthStatus === 'none') reasonCodes.add('NO_HEALTH_COVER')
  if (healthStatus === 'below_baseline') reasonCodes.add('HEALTH_COVER_BELOW_BASELINE')

  // Nominees: every consented holding that has value or cover
  const nomineeItems = input.holdings
    .filter(h => h.data_scope !== 'liabilities' && h.nominee_status !== 'registered')
    .map(h => ({
      holdingId: h.id, category: h.data_scope, type: h.asset_type, institution: h.institution_name, maskedRef: h.masked_ref,
      nominee: h.nominee_status, value: h.current_value === null ? null : Number(h.current_value),
    }))
  const notRegistered = nomineeItems.filter(i => i.nominee === 'not_registered').length
  const unknown = nomineeItems.filter(i => i.nominee === 'unknown').length
  if (notRegistered) reasonCodes.add('NOMINEE_NOT_REGISTERED')
  if (unknown) reasonCodes.add('NOMINEE_UNKNOWN')

  return {
    methodology: { id: METHODOLOGY.id, version: METHODOLOGY.version, notes: [...METHODOLOGY.notes] },
    coverage: {
      life,
      health: { status: healthStatus, totalSumAssured: healthCover, baseline: METHODOLOGY.healthCoverBaseline },
    },
    policies,
    nomineeGaps: {
      holdingsChecked: input.holdings.filter(h => h.data_scope !== 'liabilities').length,
      notRegistered, unknown,
      valueWithoutNominee: round(nomineeItems.reduce((s, i) => s + (i.value ?? 0), 0)),
      items: nomineeItems,
    },
    reasonCodes: [...reasonCodes].sort(),
    disclaimer: 'Rule-of-thumb decision support for the institution. Not financial advice and not an underwriting decision. Confirm with the customer before acting.',
  }
}
