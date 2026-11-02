import { Pool } from 'pg'
import { DimensionResult } from './assetStrengthScore'

export async function nomineeComplianceScore(
  pool: Pool,
  userId: string
): Promise<DimensionResult> {

  const result = await pool.query(`
    SELECT
      COUNT(*) AS total,
      COUNT(CASE WHEN has_nominee = true THEN 1 END) AS with_nominee,
      COUNT(CASE WHEN has_nominee IS NULL THEN 1 END) AS unverified
    FROM canonical_assets
    WHERE user_id = $1
    AND asset_class IN (
      'BANK_ACCOUNT','FIXED_DEPOSIT','MUTUAL_FUND',
      'EQUITY','NPS','INSURANCE_LIFE','INSURANCE_HEALTH'
    )
    AND is_active = true
  `, [userId])

  const total       = parseInt(result.rows[0].total)       || 0
  const withNominee = parseInt(result.rows[0].with_nominee) || 0
  // has_nominee NULL = the source didn't say. Not counted as compliant, but reported apart
  const unverified  = parseInt(result.rows[0].unverified)   || 0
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
