import type { ScoringInputs } from '../scoringInputs'
import { DimensionResult } from './assetStrengthScore'

export function liabilityBurdenScore(
  inputs: ScoringInputs
): DimensionResult {

  // Existing loans from transaction patterns (counted in accounts: one loan's EMIs count once)
  const loanCount     = inputs.transactions.loans3m.count
  const monthlyEMI    = Math.round(inputs.transactions.loans3m.totalPaise / 3)

  // Detect credit card usage (the agent tags card accounts by institution_type; older rows by subtype)
  const creditCardCount = inputs.assets.filter(a =>
    a.is_active && (
      ['CREDIT_CARD', 'CREDITCARD'].includes((a.institution_type ?? '').toUpperCase())
      || (a.asset_class === 'OTHER' && /credit.*card/is.test(a.asset_subtype ?? ''))
    )
  ).length

  // Bounced/returned payments (NSF) over 12 months
  const nsfCount = inputs.transactions.bounces12m

  let score   = 70  // Start high, deduct for negatives
  const reasons:  string[] = []
  const warnings: string[] = []

  // Loan count deductions
  if (loanCount === 0)       { score += 20; reasons.push('No existing loans detected') }
  else if (loanCount <= 2)   score += 10
  else if (loanCount <= 4)   score -= 10
  else                       { score -= 25; warnings.push(`${loanCount} active loans detected`) }

  // Monthly EMI burden
  if (monthlyEMI === 0)      score += 10
  else if (monthlyEMI < 1000000)  score += 5  // < ₹10K
  else if (monthlyEMI < 3000000)  score -= 0  // ₹10–30K
  else if (monthlyEMI < 5000000)  score -= 10 // ₹30–50K
  else { score -= 20; warnings.push(`High EMI burden of ${fmt(monthlyEMI)}/month`) }

  // Credit card penalty
  if (creditCardCount >= 4) {
    score -= 10
    warnings.push(`${creditCardCount} credit cards detected`)
  }

  // NSF / bounce deductions — serious negative signal
  if (nsfCount === 0)      { score += 10; reasons.push('No bounced payments in 12 months') }
  else if (nsfCount <= 2)  { score -= 10; warnings.push(`${nsfCount} bounced payment(s) detected`) }
  else                     { score -= 25; warnings.push(`${nsfCount} bounced payments — serious risk`) }

  score = Math.max(0, Math.min(100, score))

  if (loanCount === 0 && monthlyEMI === 0)
    reasons.push('Debt-free profile — strong repayment capacity')

  return {
    score,
    reasons,
    warnings,
    data: {
      activeLoansCount:      loanCount,
      monthlyEMIBurdenPaise: monthlyEMI,
      creditCardCount,
      bouncedPayments:       nsfCount
    }
  }
}

function fmt(paise: number): string {
  const v = paise / 100
  if (v >= 100000) return `₹${(v/100000).toFixed(1)}L`
  return `₹${Math.round(v).toLocaleString('en-IN')}`
}
