// Family's part of account deletion (platform/erasure.ts). Runs before accounts
// (ancestral_search_results.canonical_asset_id references canonical_assets).
// Vault memberships carry plaintext invited_mobile / invited_name, so they are erased, not kept.
import type { PoolClient } from 'pg'
import { del, eraserSubscription, runSteps, type ErasureStep } from '../platform/erasure'

export const ERASE_STEPS: readonly ErasureStep[] = [
  del('ancestral_offline_guides'),
  del('ancestral_search_results'),
  del('ancestral_searches'),
  del('family_goal_contributions'),
  del('family_activity_feed'),
  { table: 'family_vault_members', sql: 'DELETE FROM family_vault_members WHERE user_id = $1 OR primary_user_id = $1' },
  del('family_vaults', 'primary_user_id'), // cascades goals, snapshots and the rest of the vault
]

export async function eraseUserData(client: PoolClient, userId: string): Promise<void> {
  // Take this user's contributions out of the goal totals before deleting them, so goals in other
  // people's vaults don't keep showing money nobody can account for
  await client.query(
    `UPDATE family_goals g
        SET current_amount_paise = GREATEST(0, g.current_amount_paise - c.total),
            status = CASE WHEN g.status = 'completed' AND g.current_amount_paise - c.total < g.target_amount_paise
                          THEN 'active' ELSE g.status END,
            updated_at = NOW()
       FROM (SELECT goal_id, SUM(amount_paise) AS total
               FROM family_goal_contributions WHERE user_id = $1 GROUP BY goal_id) c
      WHERE g.id = c.goal_id`,
    [userId],
  )
  // Goals this user created in someone else's vault belong to that vault: hand them to its owner
  await client.query(
    `UPDATE family_goals g SET created_by_user_id = v.primary_user_id
       FROM family_vaults v
      WHERE g.vault_id = v.id AND g.created_by_user_id = $1 AND v.primary_user_id <> $1`,
    [userId],
  )
  await runSteps(client, ERASE_STEPS, userId)
}

export const erasureSubscription = () => eraserSubscription({ service: 'family', erase: eraseUserData })
