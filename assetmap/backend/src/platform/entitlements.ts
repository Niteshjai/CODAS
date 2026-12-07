// Plan entitlements and usage quotas, as seen by every service except commerce. A typed client
// for commerce's /internal/commerce/users/:id/{entitlements,usage} routes plus Fastify preHandlers
// with the call surface planEnforcer used to have. Kit-level: imports only the service client.
//
// Failure policy: a feature gate or quota that cannot be answered because commerce is unreachable
// FAILS CLOSED with 503 SERVICE_UNAVAILABLE (never 402: a paying user must not be told to
// upgrade because commerce is down). Callers that only decorate a response may use
// `canAccessOrDegrade`. Nothing is cached across requests, so an upgrade takes effect at once.
import type { FastifyReply, FastifyRequest } from 'fastify'
import { serviceClient, ServiceCallError, type ServiceClient } from './serviceClient'
import { ERROR_CODES, errorResponse } from '../utils/constants'

export interface PlanCheck {
  allowed: boolean
  plan: string
  requiredPlan?: string
  limitReached?: boolean
  currentUsage?: number
  limit?: number
  upgradeUrl?: string
}
export interface ConsumeResult extends PlanCheck { consumed: boolean; period: 'month' | 'year' }
export interface Entitlements {
  planId: string
  rank: number
  features: Record<string, { allowed: boolean; requiredPlan?: string; upgradeUrl?: string }>
  limits: Record<string, number | null>
  usage: Record<string, number>
}
export type UsagePeriod = 'month' | 'year'
export interface CallOpts { as: string }

// Tests swap the client to simulate an unreachable commerce.
let client: Pick<ServiceClient, 'call'> = serviceClient
export function setEntitlementsClientForTests(c: Pick<ServiceClient, 'call'> | null): void {
  client = c ?? serviceClient
}

const base = (userId: string) => `/internal/commerce/users/${encodeURIComponent(userId)}`

export async function getEntitlements(userId: string, features: string[], opts: CallOpts): Promise<Entitlements> {
  return client.call<Entitlements>('commerce', 'GET', `${base(userId)}/entitlements`, {
    as: opts.as, query: features.length ? { features: features.join(',') } : undefined,
  })
}

export async function getCurrentPlanId(userId: string, opts: CallOpts): Promise<string> {
  return (await getEntitlements(userId, [], opts)).planId
}

/** Same answer as the old planEnforcer.canAccess. */
export async function canAccess(userId: string, feature: string, opts: CallOpts): Promise<PlanCheck> {
  const e = await getEntitlements(userId, [feature], opts)
  const f = e.features[feature]
  return {
    allowed: f.allowed, plan: e.planId,
    ...(f.requiredPlan ? { requiredPlan: f.requiredPlan } : {}),
    ...(f.upgradeUrl ? { upgradeUrl: f.upgradeUrl } : {}),
  }
}

/** Same answer as the old planEnforcer.checkLimit (limitField: a `limit_*` column of plans). */
export async function checkLimit(userId: string, feature: string, limitField: string, opts: CallOpts): Promise<PlanCheck> {
  return client.call<PlanCheck>('commerce', 'GET', `${base(userId)}/usage/${encodeURIComponent(feature)}`, {
    as: opts.as, query: { limitField },
  })
}

/** Count one unit without checking a limit (the old planEnforcer.incrementUsage). */
export async function recordUsage(userId: string, feature: string, opts: CallOpts & { period?: UsagePeriod }): Promise<void> {
  await client.call('commerce', 'POST', `${base(userId)}/usage`, {
    as: opts.as, body: { feature, action: 'record', period: opts.period ?? 'month' },
  })
}

/** Atomically check the quota and count one unit; `allowed: false` means nothing was counted. */
export async function consumeQuota(
  userId: string, feature: string, opts: CallOpts & { limitField?: string; period?: UsagePeriod },
): Promise<ConsumeResult> {
  return client.call<ConsumeResult>('commerce', 'POST', `${base(userId)}/usage`, {
    as: opts.as, body: { feature, action: 'consume', limitField: opts.limitField, period: opts.period },
  })
}

/** Give back a consumed unit because the work it paid for failed. */
export async function releaseQuota(userId: string, feature: string, opts: CallOpts & { period?: UsagePeriod }): Promise<void> {
  await client.call('commerce', 'POST', `${base(userId)}/usage`, {
    as: opts.as, body: { feature, action: 'release', period: opts.period },
  })
}

/** True when the error means commerce could not be reached or answered (not a business answer). */
export const isEntitlementsUnavailable = (err: unknown): boolean =>
  err instanceof ServiceCallError && err.target === 'commerce'

/** The 503 reply for a failed entitlement lookup. */
export function sendEntitlementsUnavailable(reply: FastifyReply) {
  return reply.status(503).send(errorResponse(ERROR_CODES.SERVICE_UNAVAILABLE, 'Plan service temporarily unavailable. Please try again shortly.'))
}

/**
 * For code that only decorates a response (notification cards, background alert fan-out): when
 * commerce is unreachable, answer `fallback` instead of throwing.
 */
export async function canAccessOrDegrade(userId: string, feature: string, opts: CallOpts, fallback = false): Promise<boolean> {
  try {
    return (await canAccess(userId, feature, opts)).allowed
  } catch (err) {
    if (!isEntitlementsUnavailable(err)) throw err
    const { logger } = await import('../utils/logger')
    logger.warn('Commerce entitlement lookup failed; degrading', { feature, error: (err as Error).message })
    return fallback
  }
}

/** Fastify preHandler: gate a route by feature. Same 401/402 bodies as the old planEnforcer.requireFeature. */
export function requireFeature(feature: string, opts: CallOpts) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({
      success: false,
      error: { code: 'UNAUTHENTICATED' }
    })

    let check: PlanCheck
    try {
      check = await canAccess(userId, feature, opts)
    } catch (err) {
      if (!isEntitlementsUnavailable(err)) throw err
      return sendEntitlementsUnavailable(reply)
    }

    if (!check.allowed) {
      return reply.status(402).send({
        success: false,
        error: {
          code:         'FEATURE_NOT_IN_PLAN',
          message:      `This feature requires the ${check.requiredPlan} plan or higher`,
          currentPlan:  check.plan,
          requiredPlan: check.requiredPlan,
          upgradeUrl:   check.upgradeUrl,
          feature
        }
      })
    }
  }
}
