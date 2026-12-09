// Legacy's part of account deletion (platform/erasure.ts): nominees, wills, estate cases,
// recovery cases, unclaimed-asset searches and the document vault, including the encrypted files
// in the document store (which the old single-transaction delete left behind as orphans).
import type { PoolClient } from 'pg'
import { del, eraserSubscription, runSteps, type ErasureStep } from '../platform/erasure'

// Children first where an FK is NO ACTION (recovery_* -> recovery_cases, will_* -> wills).
export const ERASE_STEPS: readonly ErasureStep[] = [
  del('nominee_task_timeline'),
  del('nominee_update_tasks'),
  del('nominee_update_batches'),
  del('nominee_profiles'),
  del('nomination_requests'),
  del('unclaimed_assets_found'),
  del('unclaimed_search_requests'),
  del('estate_cases', 'filed_by_user_id'),
  del('will_allocations'),
  del('will_beneficiaries'),
  del('wills'),
  del('recovery_documents'),
  del('recovery_timeline'),
  del('recovery_fee_agreements'),
  del('recovery_notifications'),
  del('recovery_revenue'),
  del('recovery_cases'),
  del('user_documents'),
  del('digilocker_connections'),
]

export async function eraseUserData(client: PoolClient, userId: string): Promise<void> {
  // Files first: deleting a missing file is a no-op, so a retry after a later failure is safe.
  const docs = await client.query('SELECT storage_key FROM user_documents WHERE user_id = $1', [userId])
  if (docs.rows.length > 0) {
    const { documentStore } = await import('../services/documentStore')
    for (const row of docs.rows) await documentStore.delete(row.storage_key)
  }
  await runSteps(client, ERASE_STEPS, userId)
}

export const erasureSubscription = () => eraserSubscription({ service: 'legacy', erase: eraseUserData })
