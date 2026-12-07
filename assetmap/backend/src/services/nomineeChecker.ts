import { Pool } from 'pg'
import { encryptPII as encrypt, decryptPII as decrypt } from '../utils/encryption'
import { alertService } from './alertService'
import { getOpenNomineeTasks } from '../platform/legacyClient'
import { logger } from '../utils/logger'

export const nomineeChecker = {

  async processAAData(
    pool: Pool,
    userId: string,
    aaFinancialData: any[]
  ): Promise<{ withNominee: number; withoutNominee: number }> {
    let withNominee    = 0
    let withoutNominee = 0

    for (const account of aaFinancialData) {
      const hasNominee = !!(
        account.nominee?.name ||
        account.nominees?.length > 0 ||
        account.nomineeRegistered === true
      )

      const nomineeName = account.nominee?.name ||
                          account.nominees?.[0]?.name || null

      await pool.query(`
        INSERT INTO nominee_status (
          user_id, account_ref, institution_name,
          fi_type, has_nominee, nominee_name_enc,
          last_checked_at
        ) VALUES ($1,$2,$3,$4,$5,$6,NOW())
        ON CONFLICT (user_id, account_ref)
        DO UPDATE SET
          has_nominee       = EXCLUDED.has_nominee,
          nominee_name_enc  = EXCLUDED.nominee_name_enc,
          last_checked_at   = NOW(),
          updated_at        = NOW()
      `, [
        userId,
        account.accountRef || account.id || 'unknown_ref',
        account.fipName || account.institutionName || 'Unknown FI',
        account.fiType || 'UNKNOWN',
        hasNominee,
        nomineeName ? encrypt(nomineeName) : null
      ])

      if (hasNominee) withNominee++
      else            withoutNominee++
    }

    // Fire alert if any accounts lack nominee
    if (withoutNominee > 0) {
      const existing = await pool.query(`
        SELECT id FROM user_alerts
        WHERE user_id = $1
        AND alert_type = 'nominee_missing'
        AND created_at > NOW() - INTERVAL '30 days'
        LIMIT 1
      `, [userId])

      if (!existing.rows.length) {
        await alertService.createAlert(pool, {
          userId,
          type:     'nominee_missing',
          severity: 'warning',
          title:    `${withoutNominee} account${withoutNominee>1?'s have':' has'} no nominee`,
          body:     `${withoutNominee} of your linked accounts have no nominee. ` +
                    `RBI mandates nominee registration by Dec 2025. ` +
                    `Update now to protect your family.`,
          metadata: { withoutNominee, withNominee }
        })
      }
    }

    return { withNominee, withoutNominee }
  },

  async getNomineeStatus(
    pool: Pool,
    userId: string
  ): Promise<{
    accounts: any[]
    summary: { total: number; withNominee: number; withoutNominee: number; unverified: number; completionPct: number }
  }> {
    const result = await pool.query(`
      SELECT
        ns.id, ns.account_ref, ns.institution_name,
        ns.fi_type, ns.has_nominee,
        ns.nominee_name_enc, ns.last_checked_at
      FROM nominee_status ns
      WHERE ns.user_id = $1
      ORDER BY ns.has_nominee ASC, ns.institution_name ASC
    `, [userId])

    // Open update tasks belong to legacy. They only decorate each row: when legacy is unreachable
    // the list still renders, without task_status (a warning is logged).
    const taskStatus = new Map<string, string>()
    try {
      for (const t of await getOpenNomineeTasks(userId, { as: 'accounts' })) taskStatus.set(t.canonicalAssetId, t.status)
    } catch (err) {
      logger.warn('[NomineeChecker] Open nominee update tasks unavailable; listing without them', { error: (err as Error).message })
    }

    const accounts = result.rows.map(r => ({
      ...r,
      nomineeName: r.nominee_name_enc ? decrypt(r.nominee_name_enc) : null,
      nominee_name_enc: undefined,
      task_status: taskStatus.get(r.id) ?? null
    }))

    // has_nominee is tri-state: true, false (the source said none), or NULL (the source did
    // not say). "Missing" means confirmed false; unknowns are reported separately, never as
    // missing, so the headline can't accuse an account the bank simply didn't describe.
    const withNominee    = accounts.filter(a => a.has_nominee === true).length
    const withoutNominee = accounts.filter(a => a.has_nominee === false).length
    const unverified     = accounts.filter(a => a.has_nominee === null || a.has_nominee === undefined).length
    const total          = accounts.length
    const assessed       = withNominee + withoutNominee

    return {
      accounts,
      summary: {
        total,
        withNominee,
        withoutNominee,
        unverified,
        completionPct: assessed > 0 ? Math.round((withNominee / assessed) * 100) : 0
      }
    }
  }
}
