// Accounts' part of account deletion (platform/erasure.ts): consents, AA snapshots, land records,
// canonical assets and everything else the user's financial picture is built from, plus the
// cached land data in Redis. Runs in stage 2, after family and spend, whose tables reference
// canonical_assets.
import type { PoolClient } from 'pg'
import { kvStore } from '../db/connection'
import { logger } from '../utils/logger'
import { del, eraserSubscription, runSteps, type ErasureStep } from '../platform/erasure'

// Children first where an FK is NO ACTION: asset_snapshots_aa -> consents, land_sync_log ->
// land_records, canonical_assets -> canonical_assets (one statement), anomalies/dedup -> canonical_assets.
export const ERASE_STEPS: readonly ErasureStep[] = [
  del('asset_snapshots_aa'),
  del('land_mutations'),
  del('land_encumbrances'),
  del('land_sync_log'),
  del('manual_asset_value_history'),
  del('manual_assets'),
  del('asset_snapshots'),
  del('land_records'),
  del('financial_accounts'),
  del('investment_holdings'),
  del('transactions'),
  del('consents'),
  del('reports'),
  del('net_worth_history'),
  del('networth_monthly'),
  del('insurance_gap_analysis'),
  del('insurance_policies'),
  del('dormant_accounts'),
  del('nominee_status'),
  del('user_alerts'),
  del('alert_preferences'),
  del('notification_state'),
  del('benefit_dismissals'),
  del('benefit_events'),
  del('asset_anomalies'),
  del('asset_dedup_log'),
  del('agent_run_steps'),
  del('canonical_assets'),
  del('agent_runs'),
]

export async function eraseUserData(client: PoolClient, userId: string): Promise<void> {
  // Land record ids are needed to purge per-record cache entries
  const landRecordIds = (await client.query('SELECT id FROM land_records WHERE user_id = $1', [userId]))
    .rows.map((r: { id: string }) => r.id)
  await runSteps(client, ERASE_STEPS, userId)
  // Cache keys are purged inside the handler, before commit: idempotent, and a retry re-reads the ids
  try {
    const { landCache } = await import('../services/landCache')
    await landCache.invalidateUserRecords(userId)
    await kvStore.del(`land:stale:${userId}`)
    for (const id of landRecordIds) await kvStore.del(`land:record:${id}`)
  } catch (err) {
    logger.error('Erasure cache purge failed', { userId, error: (err as Error).message })
  }
}

export const erasureSubscription = () => eraserSubscription({ service: 'accounts', erase: eraseUserData })
