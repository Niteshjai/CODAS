import type { ScoringInputs } from '../scoringInputs'
import { DimensionResult } from './assetStrengthScore'

export function behavioralScore(
  inputs: ScoringInputs
): DimensionResult {

  // Transaction regularity analysis (12-month totals computed in accounts)
  const tx = inputs.transactions.behaviour12m

  const totalTx         = tx.totalTx
  const activeMonths    = tx.activeMonths
  const totalCredits    = tx.creditsPaise
  const totalDebits     = tx.debitsPaise
  const bounceCount     = tx.bounceCount
  const investmentTx    = tx.investmentTxCount

  // Savings ratio
  const netCashflow   = totalCredits - totalDebits
  const savingsRatio  = totalCredits > 0 ? netCashflow / totalCredits : 0

  // Investment behaviour (SIPs, NPS contributions = financial discipline)
  const investsRegularly = investmentTx >= 6  // 6+ investment transactions in 12 months

  let score   = 50  // Start at 50
  const reasons:  string[] = []
  const warnings: string[] = []

  // Account activity
  if (activeMonths >= 12)     score += 15
  else if (activeMonths >= 9) score += 10
  else if (activeMonths >= 6) score += 5

  // Savings behaviour
  if (savingsRatio >= 0.25)        score += 20
  else if (savingsRatio >= 0.15)   score += 14
  else if (savingsRatio >= 0.05)   score += 7
  else if (savingsRatio < 0)       { score -= 15; warnings.push('Spending exceeds income') }

  // Investment discipline
  if (investsRegularly) {
    score += 15
    reasons.push('Regular investment contributions (SIP/NPS) detected')
  }

  // Bounce penalty
  if (bounceCount === 0)      { score += 10; reasons.push('Clean payment history — no bounced payments') }
  else if (bounceCount <= 2)  score -= 10
  else                        { score -= 25; warnings.push(`${bounceCount} bounced payments in 12 months`) }

  score = Math.max(0, Math.min(100, score))

  if (savingsRatio >= 0.2)
    reasons.push(`Healthy savings rate of ${Math.round(savingsRatio*100)}%`)

  return {
    score,
    reasons,
    warnings,
    data: {
      totalTransactions: totalTx,
      activeMonths,
      savingsRatioPct:   Math.round(savingsRatio * 100),
      bounceCount,
      investsRegularly,
      investmentTxCount: investmentTx
    }
  }
}
