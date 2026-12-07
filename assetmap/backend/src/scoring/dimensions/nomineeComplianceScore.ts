import type { ScoringInputs } from '../scoringInputs'
import { DimensionResult } from './assetStrengthScore'

export function nomineeComplianceScore(
  inputs: ScoringInputs
): DimensionResult {

  const eligible = new Set([
    'BANK_ACCOUNT','FIXED_DEPOSIT','MUTUAL_FUND',
    'EQUITY','NPS','INSURANCE_LIFE','INSURANCE_HEALTH',
  ])
  const rows = inputs.assets.filter(a => a.is_active && eligible.has(a.asset_class))
  const total       = rows.length
  const withNominee = rows.filter(a => a.has_nominee === true).length
  // has_nominee NULL = the source didn't say. Not counted as compliant, but reported apart
  const unverified  = rows.filter(a => a.has_nominee == null).length
  const pct         = total > 0 ? withNominee / total : 0

  // No nominee-eligible accounts linked: nothing to assess, so a neutral score rather than 0
  // with a "most accounts lack nominees" warning.
  if (total === 0) {
    return {
      score:    50,
      reasons:  ['No nominee-eligible accounts linked yet — nominee coverage not assessed'],
      warnings: [],
      data: {
        totalAccounts:        0,
        accountsWithNominee:  0,
        unverifiedAccounts:   0,
        nomineeCompletionPct: null,
        assessed:             false,
      },
    }
  }

  const score   = Math.round(pct * 100)
  const reasons:  string[] = []
  const warnings: string[] = []

  if (pct >= 0.9)
    reasons.push(`${withNominee}/${total} accounts have nominees — excellent compliance`)
  else if (pct >= 0.5)
    warnings.push(`Only ${withNominee}/${total} accounts have nominees`)
  else
    warnings.push(`Most accounts lack nominees — risk of estate complications`)
  if (unverified > 0 && pct < 0.9)
    warnings.push(`${unverified} account(s) could not be checked for a nominee`)

  return {
    score,
    reasons,
    warnings,
    data: {
      totalAccounts:         total,
      accountsWithNominee:   withNominee,
      unverifiedAccounts:    unverified,
      nomineeCompletionPct:  Math.round(pct * 100),
      assessed:              true,
    }
  }
}
