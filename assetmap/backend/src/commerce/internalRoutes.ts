// Commerce's internal API, /internal/commerce/*: plan and entitlement lookups for other services
// (identity's settings page and login, accounts' notification preferences). Guarded by the
// service-token hook in platform/internalRoutes.ts.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { planEnforcer } from '../plans/planEnforcer'
import { FEATURE_LABELS, type FeatureKey } from '../plans/planConfig'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'

const IdParam = z.object({ id: z.string().uuid() })
const PlanQuery = z.object({ features: z.string().max(500).optional() })
const DevPlanBody = z.object({ planId: z.enum(['pro']) })

export async function registerCommerceInternalRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'commerce', (scope) => {

    // The user's current plan id ('free' when none) and, for `?features=a,b`, whether each feature
    // is allowed on it (same answer as planEnforcer.canAccess).
    scope.get('/users/:id/plan', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = PlanQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const wanted = (q.data.features ?? '').split(',').map(s => s.trim()).filter(Boolean)
      const known = new Set<string>(Object.keys(FEATURE_LABELS))
      if (wanted.length > 20 || wanted.some(f => !known.has(f))) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Unknown feature'))
      }
      const planId = await planEnforcer.getCurrentPlanId(pool, p.data.id)
      const features: Record<string, { allowed: boolean; requiredPlan?: string }> = {}
      for (const f of wanted) {
        const c = await planEnforcer.canAccess(pool, p.data.id, f as FeatureKey)
        features[f] = { allowed: c.allowed, ...(c.requiredPlan ? { requiredPlan: c.requiredPlan } : {}) }
      }
      return successResponse({ planId, features })
    })

    // Development login only: gives the seeded user an active Pro subscription so plan gates can
    // be exercised locally. Refused anywhere else.
    scope.put('/users/:id/dev-plan', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = DevPlanBody.safeParse(request.body)
      if (!p.success || !b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      if (process.env.NODE_ENV !== 'development' || process.env.ENABLE_DEV_LOGIN !== 'true') {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'Dev plans are disabled'))
      }
      await pool.query('DELETE FROM user_subscriptions WHERE user_id = $1', [p.data.id])
      await pool.query(`
        INSERT INTO user_subscriptions (user_id, plan_id, status, billing_cycle, current_period_end, price_paise)
        VALUES ($1, $2, 'active', 'monthly', NOW() + INTERVAL '1 year', 29900)
      `, [p.data.id, b.data.planId])
      return successResponse({ planId: b.data.planId })
    })
  })
}
