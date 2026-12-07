import { Pool }           from 'pg'
import { FeatureKey }     from './planConfig'
import { FastifyRequest,
         FastifyReply }   from 'fastify'

// Whitelist of allowed SQL column names for limit checks (prevents SQL injection)
const ALLOWED_LIMIT_COLUMNS = new Set([
  'limit_land_parcels',
  'limit_networth_months',
  'limit_pdf_reports_pm',
  'limit_unclaimed_searches_py',
  'limit_family_members',
  'limit_will_allocations',
  'limit_property_valuations_pm',
  'limit_ai_messages_pm',
  'limit_api_calls_pm',
])

export interface PlanCheck {
  allowed:       boolean
  plan:          string
  requiredPlan?: string
  limitReached?: boolean
  currentUsage?: number
  limit?:        number
  upgradeUrl?:   string
}

// Consumer tiers in ascending order. Users may only move up; b2b is sales-led and not ranked.
export const PLAN_RANK: Record<string, number> = { free: 0, plus: 1, pro: 2 }

// Quotas that are not a column of `plans`: feature -> period and the limit per plan id (a plan not
// listed is unlimited). Ancestral search: free gets 1 per year, paid plans are unlimited.
const FEATURE_QUOTAS: Record<string, { period: 'month' | 'year'; perPlan: Record<string, number> }> = {
  ancestral_search: { period: 'year', perPlan: { free: 1 } },
}

const periodOf = (feature: string): 'month' | 'year' =>
  feature.includes('year') || feature.includes('py') ? 'year' : 'month'

/**
 * The user's current plan row. commerce.user_current_plan holds only users with an active or
 * trialing subscription; everyone else (no subscription row) is on the free plan, built here from
 * the plans table exactly as the old users-joined view did.
 */
async function getPlanRow(pool: Pool, userId: string): Promise<any | undefined> {
  const sub = await pool.query('SELECT * FROM user_current_plan WHERE user_id = $1', [userId])
  if (sub.rows[0]) return sub.rows[0]
  const free = await pool.query(`
    SELECT $1::uuid AS user_id, p.id AS plan_id, 'active' AS subscription_status,
           'monthly' AS billing_cycle, NULL::timestamptz AS current_period_end,
           NULL::boolean AS cancel_at_period_end, p.name AS plan_name, p.price_monthly_paise,
           p.limit_land_parcels, p.limit_networth_months, p.limit_pdf_reports_pm,
           p.limit_unclaimed_searches_py, p.limit_family_members, p.limit_will_allocations,
           p.limit_property_valuations_pm, p.limit_ai_messages_pm, p.limit_api_calls_pm
    FROM plans p WHERE p.id = 'free'
  `, [userId])
  return free.rows[0]
}

export const planEnforcer = {

  async getCurrentPlanId(pool: Pool, userId: string): Promise<string> {
    return (await getPlanRow(pool, userId))?.plan_id ?? 'free'
  },


  // Check if user can access a feature
  async canAccess(
    pool:       Pool,
    userId:     string,
    feature:    FeatureKey
  ): Promise<PlanCheck> {
    const row = await getPlanRow(pool, userId)
    if (!row) {
      return { allowed: false, plan: 'free', requiredPlan: 'plus' }
    }
    const plan_id = row.plan_id as string
    const is_enabled = (await pool.query(
      'SELECT is_enabled FROM plan_features WHERE plan_id = $1 AND feature_key = $2',
      [plan_id, feature]
    )).rows[0]?.is_enabled

    if (!is_enabled) {
      // Find minimum plan that has this feature
      const minPlan = await pool.query(`
        SELECT pf.plan_id
        FROM plan_features pf
        JOIN plans p ON p.id = pf.plan_id
        WHERE pf.feature_key = $1
        AND pf.is_enabled = true
        AND p.price_monthly_paise > 0
        ORDER BY p.price_monthly_paise ASC
        LIMIT 1
      `, [feature])

      return {
        allowed:      false,
        plan:         plan_id,
        requiredPlan: minPlan.rows[0]?.plan_id ?? 'plus',
        upgradeUrl:   '/pricing'
      }
    }

    return { allowed: true, plan: plan_id }
  },

  // Check a usage limit (e.g. PDF reports per month)
  async checkLimit(
    pool:       Pool,
    userId:     string,
    feature:    FeatureKey,
    limitField: string
  ): Promise<PlanCheck> {
    // Validate column name against whitelist to prevent SQL injection
    if (!ALLOWED_LIMIT_COLUMNS.has(limitField)) {
      throw new Error(`Invalid limit field: ${limitField}`)
    }

    // Get plan and limit
    const row = await getPlanRow(pool, userId)
    if (!row) {
      return { allowed: false, plan: 'free' }
    }
    const plan_id = row.plan_id as string
    const limit_value = row[limitField]
    const is_enabled = (await pool.query(
      'SELECT is_enabled FROM plan_features WHERE plan_id = $1 AND feature_key = $2',
      [plan_id, feature]
    )).rows[0]?.is_enabled

    if (!is_enabled) {
      return { allowed: false, plan: plan_id, requiredPlan: 'plus' }
    }

    // Null limit = unlimited
    if (limit_value === null) {
      return { allowed: true, plan: plan_id }
    }

    // Check current usage this period
    const period = periodOf(feature)

    const usageResult = await pool.query(`
      SELECT COALESCE(usage_count, 0) AS usage
      FROM feature_usage
      WHERE user_id    = $1
      AND feature_key  = $2
      AND period       = DATE_TRUNC($3, CURRENT_DATE)::DATE
    `, [userId, feature, period])

    const currentUsage = parseInt(usageResult.rows[0]?.usage ?? '0')

    if (currentUsage >= limit_value) {
      return {
        allowed:      false,
        plan:         plan_id,
        limitReached: true,
        currentUsage,
        limit:        limit_value,
        upgradeUrl:   '/pricing'
      }
    }

    return {
      allowed:      true,
      plan:         plan_id,
      currentUsage,
      limit:        limit_value
    }
  },

  // Increment usage counter
  async incrementUsage(
    pool:    Pool,
    userId:  string,
    feature: FeatureKey,
    period:  'month' | 'year' = 'month'
  ): Promise<void> {
    await pool.query(`
      INSERT INTO feature_usage (
        user_id, feature_key, period, usage_count, last_used_at
      ) VALUES (
        $1, $2,
        DATE_TRUNC($3, CURRENT_DATE)::DATE,
        1, NOW()
      )
      ON CONFLICT (user_id, feature_key, period)
      DO UPDATE SET
        usage_count  = feature_usage.usage_count + 1,
        last_used_at = NOW()
    `, [userId, feature, period])
  },

  // Atomic check-and-consume of one unit of a quota. The limit is a column of `plans`
  // (limitField), a per-plan quota from FEATURE_QUOTAS, or none (unlimited, just counted). The
  // conditional upsert takes the usage row's lock, so concurrent callers cannot exceed the limit.
  async consumeUsage(
    pool:    Pool,
    userId:  string,
    feature: FeatureKey,
    opts:    { limitField?: string; period?: 'month' | 'year' } = {}
  ): Promise<PlanCheck & { consumed: boolean; period: 'month' | 'year' }> {
    if (opts.limitField && !ALLOWED_LIMIT_COLUMNS.has(opts.limitField)) {
      throw new Error(`Invalid limit field: ${opts.limitField}`)
    }
    const quota  = FEATURE_QUOTAS[feature]
    const period = opts.period ?? quota?.period ?? periodOf(feature)
    const row = await getPlanRow(pool, userId)
    if (!row) return { allowed: false, plan: 'free', consumed: false, period }
    const plan_id = row.plan_id as string
    const enabled = (await pool.query(
      'SELECT is_enabled FROM plan_features WHERE plan_id = $1 AND feature_key = $2',
      [plan_id, feature]
    )).rows[0]?.is_enabled
    if (!enabled) return { allowed: false, plan: plan_id, requiredPlan: 'plus', consumed: false, period }

    let limit: number | null = null
    if (opts.limitField) limit = row[opts.limitField] ?? null
    else if (quota) limit = quota.perPlan[plan_id] ?? null

    if (limit === null) {
      await planEnforcer.incrementUsage(pool, userId, feature, period)
      return { allowed: true, plan: plan_id, consumed: true, period }
    }

    const res = await pool.query(`
      INSERT INTO feature_usage (user_id, feature_key, period, usage_count, last_used_at)
      SELECT $1::uuid, $2::text, DATE_TRUNC($3::text, CURRENT_DATE)::DATE, 1, NOW() WHERE $4::int > 0
      ON CONFLICT (user_id, feature_key, period)
      DO UPDATE SET usage_count = feature_usage.usage_count + 1, last_used_at = NOW()
        WHERE feature_usage.usage_count < $4::int
      RETURNING usage_count
    `, [userId, feature, period, limit])
    if (res.rows[0]) {
      return { allowed: true, plan: plan_id, currentUsage: parseInt(res.rows[0].usage_count), limit, consumed: true, period }
    }
    const cur = await pool.query(`
      SELECT usage_count FROM feature_usage
      WHERE user_id = $1 AND feature_key = $2 AND period = DATE_TRUNC($3, CURRENT_DATE)::DATE
    `, [userId, feature, period])
    return {
      allowed: false, plan: plan_id, limitReached: true,
      currentUsage: parseInt(cur.rows[0]?.usage_count ?? '0'), limit, upgradeUrl: '/pricing',
      consumed: false, period,
    }
  },

  // Give back one consumed unit (the work it paid for failed). Never goes below zero.
  async releaseUsage(
    pool:    Pool,
    userId:  string,
    feature: FeatureKey,
    period:  'month' | 'year' = periodOf(feature)
  ): Promise<void> {
    await pool.query(`
      UPDATE feature_usage SET usage_count = GREATEST(usage_count - 1, 0)
      WHERE user_id = $1 AND feature_key = $2 AND period = DATE_TRUNC($3, CURRENT_DATE)::DATE
    `, [userId, feature, period])
  },

  // Plan, rank, the plan's limits, and for each requested feature: access plus current-period usage.
  async getEntitlements(pool: Pool, userId: string, features: FeatureKey[]) {
    const row = await getPlanRow(pool, userId)
    const planId: string = row?.plan_id ?? 'free'
    const checks: Record<string, { allowed: boolean; requiredPlan?: string; upgradeUrl?: string }> = {}
    const usage:  Record<string, number> = {}
    for (const f of features) {
      const c = await planEnforcer.canAccess(pool, userId, f)
      checks[f] = {
        allowed: c.allowed,
        ...(c.requiredPlan ? { requiredPlan: c.requiredPlan } : {}),
        ...(c.upgradeUrl ? { upgradeUrl: c.upgradeUrl } : {}),
      }
      const period = FEATURE_QUOTAS[f]?.period ?? periodOf(f)
      const u = await pool.query(`
        SELECT usage_count FROM feature_usage
        WHERE user_id = $1 AND feature_key = $2 AND period = DATE_TRUNC($3, CURRENT_DATE)::DATE
      `, [userId, f, period])
      usage[f] = parseInt(u.rows[0]?.usage_count ?? '0')
    }
    const limits: Record<string, number | null> = {}
    for (const col of ALLOWED_LIMIT_COLUMNS) limits[col] = row ? (row[col] ?? null) : null
    return { planId, rank: PLAN_RANK[planId] ?? 0, features: checks, limits, usage }
  },

  // Fastify preHandler: gate a route by feature
  requireFeature(feature: FeatureKey, pool: Pool) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = (request as any).user?.id
      if (!userId) return reply.status(401).send({
        success: false,
        error: { code: 'UNAUTHENTICATED' }
      })

      const check = await planEnforcer.canAccess(pool, userId, feature)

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
  },

  // Get user's full plan status for the frontend
  async getUserPlanStatus(
    pool:   Pool,
    userId: string
  ): Promise<{
    planId:          string
    planName:        string
    status:          string
    billingCycle:    string
    currentPeriodEnd:string | null
    cancelAtPeriodEnd:boolean
    features:        Record<string, boolean>
    limits:          Record<string, number | null>
    usage:           Record<string, number>
  }> {
    const planRow = await getPlanRow(pool, userId)
    const [featuresResult, usageResult] = await Promise.all([
      pool.query(
        'SELECT feature_key, is_enabled FROM plan_features WHERE plan_id = $1',
        [planRow?.plan_id ?? null]
      ),
      pool.query(`
        SELECT feature_key, usage_count
        FROM feature_usage
        WHERE user_id = $1
        AND period >= DATE_TRUNC('month', CURRENT_DATE)::DATE
      `, [userId])
    ])

    const plan    = planRow ?? { plan_id: 'free', plan_name: 'Free' }
    const features= Object.fromEntries(
      featuresResult.rows.map(f => [f.feature_key, f.is_enabled])
    )
    const usage   = Object.fromEntries(
      usageResult.rows.map(u => [u.feature_key, parseInt(u.usage_count)])
    )

    return {
      planId:           plan.plan_id,
      planName:         plan.plan_name,
      status:           plan.subscription_status ?? 'active',
      billingCycle:     plan.billing_cycle ?? 'monthly',
      currentPeriodEnd: plan.current_period_end,
      cancelAtPeriodEnd:plan.cancel_at_period_end ?? false,
      features,
      limits: {
        landParcels:               plan.limit_land_parcels,
        networthMonths:            plan.limit_networth_months,
        pdfReportsPerMonth:        plan.limit_pdf_reports_pm,
        unclaimedSearchesPerYear:  plan.limit_unclaimed_searches_py,
        familyMembers:             plan.limit_family_members,
        willAllocations:           plan.limit_will_allocations,
        propertyValuationsPerMonth:plan.limit_property_valuations_pm,
        aiMessagesPerMonth:        plan.limit_ai_messages_pm,
        apiCallsPerMonth:          plan.limit_api_calls_pm,
      },
      usage
    }
  }
}
