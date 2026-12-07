// Commerce's internal API, /internal/commerce/*: plan and entitlement lookups for other services
// (identity's settings page and login, accounts' notification preferences). Guarded by the
// service-token hook in platform/internalRoutes.ts.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { planEnforcer } from '../plans/planEnforcer'
import { FEATURE_LABELS, type FeatureKey } from '../plans/planConfig'
import { PARTNER_DATA_CALLERS } from '../platform/partnerCallers'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'

const IdParam = z.object({ id: z.string().uuid() })
const ScorecardParam = z.object({ id: z.string().uuid(), scorecardId: z.string().uuid() })
const PlanQuery = z.object({ features: z.string().max(500).optional() })
const FeatureParam = z.object({ id: z.string().uuid(), feature: z.string() })
const LimitQuery = z.object({ limitField: z.string().max(60).optional() })
const UsageBody = z.object({
  feature: z.string(),
  action: z.enum(['consume', 'record', 'release']),
  period: z.enum(['month', 'year']).optional(),
  limitField: z.string().max(60).optional(),
})
const KNOWN_FEATURES = new Set<string>(Object.keys(FEATURE_LABELS))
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

    // Entitlements: the user's plan id and rank, the plan's limits, and for `?features=a,b` each
    // feature's access (allowed / requiredPlan / upgradeUrl, the fields of the 402 body) and
    // current-period usage. A user without a subscription is on the free plan.
    scope.get('/users/:id/entitlements', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = PlanQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const wanted = (q.data.features ?? '').split(',').map(s => s.trim()).filter(Boolean)
      if (wanted.length > 20 || wanted.some(f => !KNOWN_FEATURES.has(f))) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Unknown feature'))
      }
      return successResponse(await planEnforcer.getEntitlements(pool, p.data.id, wanted as FeatureKey[]))
    })

    // A quota's state without consuming it: same answer as planEnforcer.checkLimit
    // (`?limitField=limit_pdf_reports_pm`, a column of plans).
    scope.get('/users/:id/usage/:feature', async (request, reply) => {
      const p = FeatureParam.safeParse(request.params)
      const q = LimitQuery.safeParse(request.query)
      if (!p.success || !q.success || !KNOWN_FEATURES.has(p.data.feature) || !q.data.limitField) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      }
      try {
        return successResponse(await planEnforcer.checkLimit(pool, p.data.id, p.data.feature as FeatureKey, q.data.limitField))
      } catch (err) {
        if (!/^Invalid limit field/.test((err as Error).message)) throw err
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid limit field'))
      }
    })

    // Change a usage counter. `consume` checks the quota and counts one unit atomically (allowed
    // false = nothing was counted); `record` counts one unit without checking (the old
    // incrementUsage); `release` gives a consumed unit back when the work failed.
    scope.post('/users/:id/usage', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = UsageBody.safeParse(request.body)
      if (!p.success || !b.success || !KNOWN_FEATURES.has(b.data.feature)) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      }
      const { feature, action, period, limitField } = b.data
      const f = feature as FeatureKey
      try {
        if (action === 'record') {
          await planEnforcer.incrementUsage(pool, p.data.id, f, period ?? 'month')
          return successResponse({ allowed: true, consumed: true })
        }
        if (action === 'release') {
          await planEnforcer.releaseUsage(pool, p.data.id, f, period)
          return successResponse({ released: true })
        }
        return successResponse(await planEnforcer.consumeUsage(pool, p.data.id, f, { limitField, period }))
      } catch (err) {
        if (!/^Invalid limit field/.test((err as Error).message)) throw err
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid limit field'))
      }
    })

    // One loan scorecard of the user, as stored (SELECT *), for the B2B gateway's legacy NBFC
    // transform (caller `gateway` only). row is null when the user has no such scorecard.
    scope.get('/users/:id/loan-scorecards/:scorecardId', async (request, reply) => {
      if (!PARTNER_DATA_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read partner data'))
      }
      const p = ScorecardParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const r = await pool.query('SELECT * FROM loan_scorecards WHERE id = $1 AND user_id = $2', [p.data.scorecardId, p.data.id])
      return successResponse({ row: r.rows[0] ?? null })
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
