import { redis, withRedisDeadline } from '../db/redisSafe.js'
import { withTenant, type TenantContext } from '../tenancy/context.js'
import { tenantCache } from '../tenancy/tenantCache.js'
import { getEffectivePlan } from '../billing/plans.js'

// Rate limits and quotas, per environment:
//   per key  : requests per minute
//   per org  : requests per minute (all keys of the org in that environment together)
//   per org  : daily quota, reset at midnight IST
// One atomic Lua call increments all three counters. Fixed one-minute windows: simple and
// cheap; a client can burst up to 2x at a window boundary, which the per-org cap bounds.
//
// The limits come from the org's plan (src/billing/plans.ts, migration 053); AssetMap can override
// them per org and environment in b2b.rate_limit_policies. Hard-capped plans also have a monthly
// API-call allowance, counted here (fourth counter, IST month): beyond it, 402 PLAN_LIMIT_REACHED.
//
// If Redis is unavailable the request is allowed (fail open) and logged: an outage of the
// limiter must not take every institution's integration down. Request signing, by contrast,
// fails closed (see requestSigning.ts).

export interface RateLimitPolicy {
  perKeyPerMinute: number; perOrgPerMinute: number; dailyQuota: number
  /** Monthly API calls when the plan hard-caps them; null = no monthly cap */
  monthlyCap?: number | null
}


const SCRIPT = `
local a = redis.call('INCR', KEYS[1]) if a == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
local b = redis.call('INCR', KEYS[2]) if b == 1 then redis.call('EXPIRE', KEYS[2], ARGV[1]) end
local c = redis.call('INCR', KEYS[3]) if c == 1 then redis.call('EXPIRE', KEYS[3], ARGV[2]) end
local d = redis.call('INCR', KEYS[4]) if d == 1 then redis.call('EXPIRE', KEYS[4], ARGV[3]) end
return {a, b, c, d}`

const IST_OFFSET_MS = 5.5 * 3600 * 1000

export interface RateLimitDecision {
  allowed: boolean
  degraded: boolean
  limit: number
  remaining: number
  resetSeconds: number
  quotaLimit: number
  quotaRemaining: number
  quotaResetSeconds: number
  retryAfterSeconds?: number
  exceeded?: 'key' | 'org' | 'quota' | 'month'
  monthlyCap?: number | null
}

export async function rateLimitPolicy(ctx: TenantContext): Promise<RateLimitPolicy> {
  const cached = await tenantCache.get<RateLimitPolicy>(ctx, 'rate_limit_policy')
  if (cached) return cached
  const { row, plan } = await withTenant(ctx, async c => ({
    row: (await c.query(`SELECT per_key_per_minute, per_org_per_minute, daily_quota FROM b2b.rate_limit_policies`)).rows[0],
    plan: await getEffectivePlan(c, ctx),
  }))
  const policy: RateLimitPolicy = {
    perKeyPerMinute: row?.per_key_per_minute ?? plan.perKeyPerMinute,
    perOrgPerMinute: row?.per_org_per_minute ?? plan.perOrgPerMinute,
    dailyQuota: row?.daily_quota ?? plan.dailyQuota,
    monthlyCap: plan.overageRule === 'hard_cap' ? plan.monthlyApiCalls : null,
  }
  await tenantCache.set(ctx, 'rate_limit_policy', policy, 60)
  return policy
}

export async function checkRateLimit(ctx: TenantContext, keyId: string, now = Date.now()): Promise<RateLimitDecision> {
  const policy = await rateLimitPolicy(ctx)
  const minute = Math.floor(now / 60_000)
  const resetSeconds = 60 - Math.floor((now % 60_000) / 1000)
  const istNow = now + IST_OFFSET_MS
  const istDay = new Date(istNow).toISOString().slice(0, 10)
  const quotaResetSeconds = Math.ceil((86_400_000 - (istNow % 86_400_000)) / 1000)

  const counts = await withRedisDeadline(() => redis.eval(SCRIPT, 4,
    `b2b:rl:k:${keyId}:${minute}`,
    `b2b:rl:o:${ctx.orgId}:${ctx.environment}:${minute}`,
    `b2b:q:o:${ctx.orgId}:${ctx.environment}:${istDay}`,
    `b2b:q:m:${ctx.orgId}:${ctx.environment}:${istDay.slice(0, 7)}`,
    90, 90_000, 35 * 86_400) as Promise<number[]>)

  const base = { limit: policy.perKeyPerMinute, resetSeconds, quotaLimit: policy.dailyQuota, quotaResetSeconds }
  if (!counts) return { ...base, allowed: true, degraded: true, remaining: policy.perKeyPerMinute, quotaRemaining: policy.dailyQuota }

  const [keyCount, orgCount, dayCount, monthCount] = counts.map(Number)
  const keyRemaining = Math.max(0, policy.perKeyPerMinute - keyCount)
  const orgRemaining = Math.max(0, policy.perOrgPerMinute - orgCount)
  // Report whichever per-minute limit is closer to running out
  const orgBinds = orgRemaining < keyRemaining
  const decision: RateLimitDecision = {
    ...base,
    allowed: true, degraded: false,
    limit: orgBinds ? policy.perOrgPerMinute : policy.perKeyPerMinute,
    remaining: Math.min(keyRemaining, orgRemaining),
    quotaRemaining: Math.max(0, policy.dailyQuota - dayCount),
  }
  if (policy.monthlyCap && monthCount > policy.monthlyCap) return { ...decision, allowed: false, exceeded: 'month', monthlyCap: policy.monthlyCap }
  if (dayCount > policy.dailyQuota) return { ...decision, allowed: false, exceeded: 'quota', retryAfterSeconds: quotaResetSeconds }
  if (keyCount > policy.perKeyPerMinute) return { ...decision, allowed: false, exceeded: 'key', retryAfterSeconds: resetSeconds }
  if (orgCount > policy.perOrgPerMinute) return { ...decision, allowed: false, exceeded: 'org', retryAfterSeconds: resetSeconds }
  return decision
}

/** Current counters without counting a request (for GET /v1/usage). Null if Redis is unavailable. */
export async function peekUsage(ctx: TenantContext, keyId: string, now = Date.now()): Promise<{
  policy: RateLimitPolicy; keyThisMinute: number; orgThisMinute: number; orgToday: number; minuteResetSeconds: number; dayResetSeconds: number; day: string
} | null> {
  const policy = await rateLimitPolicy(ctx)
  const minute = Math.floor(now / 60_000)
  const istNow = now + IST_OFFSET_MS
  const day = new Date(istNow).toISOString().slice(0, 10)
  const counts = await withRedisDeadline(() => redis.mget(
    `b2b:rl:k:${keyId}:${minute}`, `b2b:rl:o:${ctx.orgId}:${ctx.environment}:${minute}`, `b2b:q:o:${ctx.orgId}:${ctx.environment}:${day}`))
  if (!counts) return null
  const [k, o, d] = counts.map(c => Number(c ?? 0))
  return {
    policy, keyThisMinute: k, orgThisMinute: o, orgToday: d, day,
    minuteResetSeconds: 60 - Math.floor((now % 60_000) / 1000),
    dayResetSeconds: Math.ceil((86_400_000 - (istNow % 86_400_000)) / 1000),
  }
}
