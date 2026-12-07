// Typed client for the commerce service's internal API (src/commerce/internalRoutes.ts).
// Kit-level: imports only the service client.
import { serviceClient } from './serviceClient'

export interface FeatureCheck { allowed: boolean; requiredPlan?: string }
export interface UserPlan {
  planId: string
  features: Record<string, FeatureCheck>
}

export async function getUserPlan(
  userId: string, opts: { as: string; features?: string[]; timeoutMs?: number },
): Promise<UserPlan> {
  return serviceClient.call<UserPlan>('commerce', 'GET', `/internal/commerce/users/${encodeURIComponent(userId)}/plan`, {
    as: opts.as, timeoutMs: opts.timeoutMs,
    query: opts.features?.length ? { features: opts.features.join(',') } : undefined,
  })
}

/**
 * Plan lookup for places where commerce being down must not break the caller: falls back to the
 * free plan (no feature allowed) and logs a warning instead of throwing.
 */
export async function getUserPlanOrFree(userId: string, opts: { as: string; features?: string[] }): Promise<UserPlan> {
  try {
    return await getUserPlan(userId, { ...opts, timeoutMs: 2000 })
  } catch (err) {
    const { logger } = await import('../utils/logger')
    logger.warn('Commerce plan lookup failed; falling back to the free plan', { error: (err as Error).message })
    return {
      planId: 'free',
      features: Object.fromEntries((opts.features ?? []).map(f => [f, { allowed: false, requiredPlan: 'plus' }])),
    }
  }
}

/** Development only: gives a seeded user a plan (dev-login). Commerce refuses it outside development. */
export async function grantDevPlan(userId: string, planId: string, opts: { as: string }): Promise<void> {
  await serviceClient.call('commerce', 'PUT', `/internal/commerce/users/${encodeURIComponent(userId)}/dev-plan`, {
    as: opts.as, body: { planId },
  })
}
