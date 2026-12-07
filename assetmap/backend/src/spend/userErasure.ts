// Spend's part of account deletion (platform/erasure.ts): the user's rows in spend's own tables.
// Runs before accounts (classified_transactions.source_account_id references canonical_assets).
import type { PoolClient } from 'pg'
import { del, eraserSubscription, runSteps, type ErasureStep } from '../platform/erasure'

export const ERASE_STEPS: readonly ErasureStep[] = [
  del('classified_transactions'),
  del('category_budgets'),
  del('merchant_category_map'),
  del('merchant_category_votes'),
  del('monthly_spend_summary'),
  del('spend_insights'),
  del('spend_needs_profiles'),
  del('spend_alert_log'),
]

export async function eraseUserData(client: PoolClient, userId: string): Promise<void> {
  await runSteps(client, ERASE_STEPS, userId)
}

export const erasureSubscription = () => eraserSubscription({ service: 'spend', erase: eraseUserData })
