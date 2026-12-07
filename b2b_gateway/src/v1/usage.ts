import type { FastifyInstance } from 'fastify'
import { withTenant } from '../tenancy/context.js'
import { peekUsage, rateLimitPolicy } from '../auth/rateLimit.js'
import { component, successOf } from './schemas.js'

// GET /v1/usage: where this key and organisation stand against their limits, and how much they
// have stored. Persistent metering per endpoint and monthly statements come with billing (Phase 9).

const counter = {
  type: 'object', required: ['limit', 'used', 'remaining', 'resetsInSeconds'],
  properties: { limit: { type: 'integer' }, used: { type: 'integer' }, remaining: { type: 'integer' }, resetsInSeconds: { type: 'integer' } },
}
const Usage = component('Usage', {
  type: 'object', required: ['organizationId', 'environment', 'limitsAvailable', 'key', 'organization', 'resources'],
  properties: {
    organizationId: { type: 'string', format: 'uuid' },
    environment: { enum: ['sandbox', 'production'] },
    limitsAvailable: { type: 'boolean', description: 'False if live counters could not be read; limits are then shown without usage' },
    key: { type: 'object', required: ['id', 'perMinute'], properties: { id: { type: 'string', format: 'uuid' }, perMinute: counter } },
    organization: {
      type: 'object', required: ['perMinute', 'daily'],
      properties: { perMinute: counter, daily: { ...counter, properties: { ...counter.properties, day: { type: 'string', format: 'date', description: 'IST calendar day' } } } },
    },
    resources: {
      type: 'object', required: ['customers', 'activeConsents', 'dataPushesThisMonth', 'vendorCallsThisMonth'],
      properties: { customers: { type: 'integer' }, activeConsents: { type: 'integer' }, dataPushesThisMonth: { type: 'integer' }, vendorCallsThisMonth: { type: 'integer' } },
    },
  },
})

export function registerUsageRoutes(app: FastifyInstance): void {
  app.get('/usage', {
    schema: {
      operationId: 'getUsage', summary: 'Usage and quota', tags: ['Account'],
      description: 'Rate-limit and daily-quota counters for this key and organisation (this call included), and stored resource counts. Any scope.',
      response: { 200: successOf(Usage) },
    },
  }, async (req) => {
    const ctx = req.tenant!
    const keyId = req.principal!.keyId
    const live = await peekUsage(ctx, keyId)
    const resources = await withTenant(ctx, async c => (await c.query(`
      SELECT (SELECT count(*) FROM b2b.end_customers WHERE status = 'active')::int AS customers,
             (SELECT count(*) FROM b2b.consent_records WHERE revoked_at IS NULL AND expires_at > NOW())::int AS active_consents,
             (SELECT count(*) FROM b2b.ingest_batches WHERE received_at >= date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')::int AS pushes,
             (SELECT count(*) FROM b2b.vendor_calls WHERE created_at >= date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')::int AS vendor_calls`)).rows[0])
    const policy = live?.policy ?? await rateLimitPolicy(ctx)
    const c = (limit: number, used: number, reset: number) => ({ limit, used, remaining: Math.max(0, limit - used), resetsInSeconds: reset })
    return {
      success: true,
      data: {
        organizationId: ctx.orgId, environment: ctx.environment, limitsAvailable: live !== null,
        key: { id: keyId, perMinute: c(policy.perKeyPerMinute, live?.keyThisMinute ?? 0, live?.minuteResetSeconds ?? 60) },
        organization: {
          perMinute: c(policy.perOrgPerMinute, live?.orgThisMinute ?? 0, live?.minuteResetSeconds ?? 60),
          daily: { ...c(policy.dailyQuota, live?.orgToday ?? 0, live?.dayResetSeconds ?? 86_400), day: live?.day ?? new Date(Date.now() + 19_800_000).toISOString().slice(0, 10) },
        },
        resources: { customers: resources.customers, activeConsents: resources.active_consents, dataPushesThisMonth: resources.pushes, vendorCallsThisMonth: resources.vendor_calls },
      },
    }
  })
}
