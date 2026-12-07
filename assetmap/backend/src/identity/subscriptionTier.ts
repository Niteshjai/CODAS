// Identity's consumer of commerce.subscription_changed: keeps users.subscription_tier (the
// 'free' | 'premium' badge returned with the session) in step with what commerce sold, so commerce
// never writes the users table. The payload carries ids and a plain tier only.
import type { SubscriptionSpec } from '../platform/subscriptions'

const TIERS = new Set(['free', 'premium'])

export const subscriptionTierSubscription: SubscriptionSpec = {
  service: 'identity',
  consumer: 'subscription-tier',
  types: ['commerce.subscription_changed'],
  handler: async (event, client) => {
    const userId = event.payload.userId
    const tier = event.payload.tier
    if (typeof userId !== 'string' || typeof tier !== 'string' || !TIERS.has(tier)) return // malformed: nothing to apply
    await client.query('UPDATE users SET subscription_tier = $2 WHERE id = $1', [userId, tier])
  },
}
