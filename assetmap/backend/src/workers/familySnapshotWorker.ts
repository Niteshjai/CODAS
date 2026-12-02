import cron    from 'node-cron'
import { Pool } from 'pg'
import { familyAggregator, currentSnapshotMonth } from '../family/familyAggregator'
import { logger } from '../utils/logger'
import { cronExclusive } from '../runtime/jobLock'

export function startFamilySnapshotWorker(pool: Pool): void {
  // Runs at 11:30PM IST on the last day of each month (fires 28th-31st, skips non-last days)
  cron.schedule('30 23 28-31 * *', cronExclusive('family-snapshot', async () => {
    // Only run on the actual last day of the month (in IST, whatever the server timezone)
    const tomorrowIST = new Date(Date.now() + 5.5 * 60 * 60 * 1000 + 24 * 60 * 60 * 1000)
    if (tomorrowIST.getUTCDate() !== 1) return

    logger.info('[FamilySnapshot] Starting monthly vault snapshot')

    let vaults
    try {
      vaults = await pool.query(`
        SELECT id, primary_user_id FROM family_vaults
        WHERE is_active = true
      `)
    } catch (err) {
      logger.error('[FamilySnapshot] Job failed', { error: (err as Error).message })
      return
    }

    for (const vault of vaults.rows) {
      try {
        const data = await familyAggregator.getCombinedNetWorth(
          pool, vault.id, vault.primary_user_id
        )

        await familyAggregator.recordSnapshot(pool, vault.id, data, currentSnapshotMonth())

        // Check for net worth milestone
        await checkMilestones(pool, vault.id, data.totalPaise)

        await new Promise(r => setTimeout(r, 500))
      } catch (err) {
        logger.error(`[FamilySnapshot] Failed for vault ${vault.id}`, { error: (err as Error).message })
      }
    }

    logger.info(`[FamilySnapshot] Done — ${vaults.rows.length} vaults`)
  }), { timezone: 'Asia/Kolkata' })

  logger.info('[FamilySnapshot] Worker registered — runs monthly')
}

async function checkMilestones(
  pool:        Pool,
  vaultId:     string,
  totalPaise:  number
): Promise<void> {
  const milestones = [
    { paise: 10000000_00, label: '₹1 Crore family net worth' },
    { paise: 50000000_00, label: '₹5 Crore family net worth' },
    { paise: 100000000_00,label: '₹10 Crore family net worth' },
  ]

  // Get previous month total
  const prev = await pool.query(`
    SELECT total_paise FROM family_networth_snapshots
    WHERE vault_id = $1
    ORDER BY snapshot_month DESC
    LIMIT 2
  `, [vaultId])

  if (prev.rows.length < 2) return
  const prevTotal = parseInt(prev.rows[1].total_paise)

  for (const milestone of milestones) {
    if (prevTotal < milestone.paise && totalPaise >= milestone.paise) {
      const vault = await pool.query(
        'SELECT primary_user_id FROM family_vaults WHERE id = $1', [vaultId]
      )

      await pool.query(`
        INSERT INTO family_activity_feed (
          vault_id, user_id, activity_type, title, body
        ) VALUES ($1,$2,'networth_milestone',$3,$4)
      `, [
        vaultId,
        vault.rows[0].primary_user_id,
        `🎉 Family milestone: ${milestone.label}!`,
        `Your family\'s combined net worth has crossed ${milestone.label}. Congratulations!`
      ])
    }
  }
}
