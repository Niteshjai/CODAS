import type { ScoringInputs } from '../scoringInputs'
import { DimensionResult } from './assetStrengthScore'

export function fraudRiskScore(
  inputs: ScoringInputs
): DimensionResult {

  // Computed in accounts (see accounts/scoringInputs.ts): open agent anomalies de-duplicated and
  // limited to recent, active-asset ones; AI-flagged assets with no anomaly row (never penalised
  // twice); bank accounts that are genuinely new in the last 30 days; critical alerts in 90 days.
  const activeAnomalies   = inputs.anomalies.assetFlagsWithoutAnomaly
  const unresolvedAgentAnomalies = inputs.anomalies.openCount
  const newAccountCount   = inputs.newBankAccounts
  const criticalAlertCount= inputs.alerts.bySeverity['critical'] ?? 0

  let score   = 100  // Start clean, deduct for risks
  const reasons:  string[] = []
  const warnings: string[] = []

  if (activeAnomalies === 0 && unresolvedAgentAnomalies === 0)
    reasons.push('No active anomaly flags on any linked account')
  else if (activeAnomalies > 0) {
    score -= activeAnomalies * 20
    warnings.push(`${activeAnomalies} active anomaly flag(s) detected by AI`)
  }

  if (unresolvedAgentAnomalies > 0) {
    score -= unresolvedAgentAnomalies * 15
    warnings.push(`${unresolvedAgentAnomalies} unresolved financial anomaly alert(s)`)
  }

  if (newAccountCount >= 3) {
    score -= 15
    warnings.push(
      `${newAccountCount} new bank accounts linked in last 30 days — ` +
      `manual review recommended`
    )
  }

  if (criticalAlertCount > 0) {
    score -= criticalAlertCount * 10
    warnings.push(`${criticalAlertCount} critical security alert(s) in last 90 days`)
  }

  if (score === 100)
    reasons.push('Clean fraud risk profile — no suspicious activity detected')

  score = Math.max(0, score)

  return {
    score,
    reasons,
    warnings,
    data: {
      activeAnomalies,
      unresolvedAgentAnomalies,
      anomalyTypes:      inputs.anomalies.types,
      newAccountCount,
      criticalAlertCount
    }
  }
}
