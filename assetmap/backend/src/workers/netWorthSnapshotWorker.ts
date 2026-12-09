import cron from 'node-cron'
import { Pool } from 'pg'
import { netWorthTracker } from '../services/netWorthTracker'
import { AssetSnapshotModel } from '../models/assetSnapshot'
import { logger } from '../utils/logger'
import { cronExclusive } from '../runtime/jobLock'

/** Today's net worth snapshot for one user, from the same accounts the dashboard shows. */
export async function snapshotUserNetWorth(pool: Pool, userId: string): Promise<void> {
  // Same accounts as the dashboard (AssetSnapshotModel.findByUserId): every ACTIVE consent,
  // each account once, so a renewal's old consent or an account linked twice is not counted twice.
  const assets = await AssetSnapshotModel.findByUserId(userId)

  let bankBalancePaise = 0;
  let mfValuePaise = 0;
  let equityValuePaise = 0;
  let npsValuePaise = 0;
  let insuranceValuePaise = 0;
  let bankAccounts = 0;
  let investmentAccounts = 0;

  for (const asset of assets) {
    // balance holds rupees (e.g. 450000.50); snapshots are stored in paise
    const balance = Math.round((asset.balance || 0) * 100) || 0;

    if (asset.fiType === 'DEPOSIT') {
      bankBalancePaise += balance;
      bankAccounts += 1;
    } else {
      investmentAccounts += 1;
      if (asset.fiType === 'MUTUAL_FUND') mfValuePaise += balance;
      else if (asset.fiType === 'EQUITY') equityValuePaise += balance;
      else if (asset.fiType === 'NPS') npsValuePaise += balance;
      else if (asset.fiType === 'INSURANCE_POLICIES') insuranceValuePaise += balance;
    }
  }

  const landTotal = await pool.query(`
    SELECT COALESCE(SUM(estimated_value_paise), 0) AS land_value_paise
    FROM land_records
    WHERE user_id = $1 AND is_active = true
  `, [userId])

  await netWorthTracker.saveSnapshot(pool, userId, {
    bankBalancePaise,
    mfValuePaise,
    equityValuePaise,
    npsValuePaise,
    insuranceValuePaise,
    landValuePaise:      parseInt(landTotal.rows[0].land_value_paise) || 0,
    bankAccounts,
    investmentAccounts,
  })
}

export function startNetWorthSnapshotWorker(pool: Pool) {
  const runJob = async () => {
    logger.info('[NetWorthSnapshot] Starting daily snapshot job')

    const users = await pool.query(`
      SELECT DISTINCT user_id
      FROM consents
      WHERE status = 'ACTIVE'
    `)

    for (const user of users.rows) {
      try {
        await snapshotUserNetWorth(pool, user.user_id)
        await new Promise(r => setTimeout(r, 100))
      } catch (err) {
        logger.error('[NetWorthSnapshot] Snapshot failed', { userId: user.user_id, error: (err as Error).message })
      }
    }

    logger.info('[NetWorthSnapshot] Done', { users: users.rows.length })
  };

  // A DB blip must not become an unhandled rejection that kills the API process
  // and runs once per tick across replicas of the job group (the run-on-start catch-up too)
  const safeRun = cronExclusive('net-worth-snapshot', () => runJob().catch((err) => {
    logger.error('[NetWorthSnapshot] Job failed', { error: (err as Error).message })
  }))

  // Startup run catches up after downtime; snapshots upsert per (user, date) so reruns are safe
  safeRun();
  cron.schedule('0 6 * * *', safeRun, { timezone: 'Asia/Kolkata' });

  logger.info('[NetWorthSnapshot] Worker registered — runs daily at 6AM IST and on startup')
}
