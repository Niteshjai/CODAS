// Commerce's part of account deletion (platform/erasure.ts): subscriptions, payments, loan
// assessments and scorecards, support tickets, feature usage. Order follows the NO ACTION FKs
// inside commerce (children first).
import type { PoolClient } from 'pg'
import { del, eraserSubscription, runSteps, type ErasureStep } from '../platform/erasure'

export const ERASE_STEPS: readonly ErasureStep[] = [
  { table: 'lender_score_requests', sql: 'DELETE FROM lender_score_requests WHERE scorecard_id IN (SELECT id FROM loan_scorecards WHERE user_id = $1)' },
  del('loan_score_history'),
  del('loan_scorecards'),
  del('loan_assessments'),
  del('subscription_payments'), // references user_subscriptions
  del('user_subscriptions'),
  { table: 'support_messages', sql: 'DELETE FROM support_messages WHERE ticket_id IN (SELECT id FROM support_tickets WHERE user_id = $1)' },
  del('support_tickets'),
  del('feature_usage'),
]

export async function eraseUserData(client: PoolClient, userId: string): Promise<void> {
  await runSteps(client, ERASE_STEPS, userId)
}

export const erasureSubscription = () => eraserSubscription({ service: 'commerce', erase: eraseUserData })
