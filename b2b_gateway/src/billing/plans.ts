import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { tenantContext, withPlatformTenant, type Environment, type TenantContext } from '../tenancy/context.js'

// Plans (migration 053). An org's effective plan for an environment is its assigned plan with any
// per-org overrides (enterprise contracts); unassigned orgs get 'sandbox' in sandbox and 'pilot' in
// production. The plan supplies the rate limits (unless b2b.rate_limit_policies overrides them),
// monthly inclusions, and the overage rule:
//   hard_cap  usage stops at the inclusion: 402 PLAN_LIMIT_REACHED (API calls, assessments, estate
//             reports); LLM narratives fall back to templates
//   bill      usage continues and the excess is billed at the plan's overage prices

export interface EffectivePlan {
  code: string
  name: string
  monthlyFeePaise: number
  perKeyPerMinute: number
  perOrgPerMinute: number
  dailyQuota: number
  monthlyApiCalls: number | null
  monthlyAssessments: number | null
  monthlyEstateReports: number | null
  monthlyLlmTokens: number | null
  monthlyStatements: number | null
  monthlyStatementPages: number | null
  monthlyStatementOcrPages: number | null
  overageRule: 'hard_cap' | 'bill'
  overage: { per1000CallsPaise: number; perAssessmentPaise: number; perEstateReportPaise: number; per1000TokensPaise: number; perStatementPaise: number; per100StatementPagesPaise: number; perStatementOcrPagePaise: number }
  hasOverrides: boolean
}

const OVERRIDABLE = ['monthlyFeePaise', 'perKeyPerMinute', 'perOrgPerMinute', 'dailyQuota', 'monthlyApiCalls', 'monthlyAssessments', 'monthlyEstateReports', 'monthlyLlmTokens', 'monthlyStatements', 'monthlyStatementPages', 'monthlyStatementOcrPages', 'overageRule'] as const
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))

function toPlan(r: Record<string, any>, overrides: Record<string, unknown>): EffectivePlan {
  const base: EffectivePlan = {
    code: r.code, name: r.name, monthlyFeePaise: Number(r.monthly_fee_paise),
    perKeyPerMinute: r.per_key_per_minute, perOrgPerMinute: r.per_org_per_minute, dailyQuota: r.daily_quota,
    monthlyApiCalls: num(r.monthly_api_calls), monthlyAssessments: num(r.monthly_assessments), monthlyEstateReports: num(r.monthly_estate_reports),
    monthlyLlmTokens: num(r.monthly_llm_tokens), monthlyStatements: num(r.monthly_statements), monthlyStatementPages: num(r.monthly_statement_pages),
    monthlyStatementOcrPages: num(r.monthly_statement_ocr_pages), overageRule: r.overage_rule,
    overage: {
      per1000CallsPaise: Number(r.overage_per_1000_calls_paise), perAssessmentPaise: Number(r.overage_per_assessment_paise),
      perEstateReportPaise: Number(r.overage_per_estate_report_paise), per1000TokensPaise: Number(r.overage_per_1000_tokens_paise),
      perStatementPaise: Number(r.overage_per_statement_paise), per100StatementPagesPaise: Number(r.overage_per_100_pages_paise), perStatementOcrPagePaise: Number(r.overage_per_ocr_page_paise),
    },
    hasOverrides: Object.keys(overrides).length > 0,
  }
  for (const k of OVERRIDABLE) if (k in overrides) (base as unknown as Record<string, unknown>)[k] = overrides[k]
  return base
}

export async function getEffectivePlan(client: pg.PoolClient, ctx: TenantContext): Promise<EffectivePlan> {
  const assigned = (await client.query(`SELECT plan_code, overrides FROM b2b.org_plans WHERE org_id = $1 AND environment = $2`, [ctx.orgId, ctx.environment])).rows[0]
  const code = assigned?.plan_code ?? (ctx.environment === 'sandbox' ? 'sandbox' : 'pilot')
  const plan = (await client.query(`SELECT * FROM b2b.plans WHERE code = $1`, [code])).rows[0]
  if (!plan) throw new Error(`Plan ${code} is missing from b2b.plans`)
  return toPlan(plan, assigned?.overrides ?? {})
}

export async function listPlans(client: pg.PoolClient): Promise<EffectivePlan[]> {
  return (await client.query(`SELECT * FROM b2b.plans ORDER BY monthly_fee_paise, code`)).rows.map(r => toPlan(r, {}))
}

/** AssetMap assigns a plan (operator CLI; console later). Takes effect on the next request. */
export async function setOrgPlan(orgId: string, environment: Environment, planCode: string, overrides: Record<string, unknown>, opts: { operator: string }): Promise<EffectivePlan> {
  if (!opts.operator?.trim()) throw new ApiError(400, 'VALIDATION_ERROR', 'Operator is required')
  const bad = Object.keys(overrides).filter(k => !(OVERRIDABLE as readonly string[]).includes(k))
  if (bad.length) throw new ApiError(400, 'VALIDATION_ERROR', `Unknown override(s): ${bad.join(', ')}`)
  if (environment === 'sandbox' && planCode !== 'sandbox') throw new ApiError(400, 'VALIDATION_ERROR', 'Sandbox is always on the sandbox plan')
  const ctx = tenantContext(orgId, environment)
  const plan = await withPlatformTenant(ctx, async client => {
    if (!(await client.query(`SELECT 1 FROM b2b.plans WHERE code = $1`, [planCode])).rowCount) throw new ApiError(400, 'VALIDATION_ERROR', `Unknown plan ${planCode}`)
    await client.query(`
      INSERT INTO b2b.org_plans (org_id, environment, plan_code, overrides, updated_by) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (org_id, environment) DO UPDATE SET plan_code = EXCLUDED.plan_code, overrides = EXCLUDED.overrides,
        updated_by = EXCLUDED.updated_by, updated_at = NOW(), started_at = CASE WHEN b2b.org_plans.plan_code <> EXCLUDED.plan_code THEN NOW() ELSE b2b.org_plans.started_at END`,
      [orgId, environment, planCode, JSON.stringify(overrides), opts.operator])
    await appendAuditEvent(client, orgId, {
      action: 'plan.changed', actorType: 'platform_operator', actorId: opts.operator, environment, resourceType: 'org_plan', resourceId: orgId,
      metadata: { plan: planCode, overrides: Object.keys(overrides) },
    })
    return getEffectivePlan(client, ctx)
  })
  // Imported here: the cache opens a Redis connection, which pure users of this module (and unit tests) must not trigger
  const { tenantCache } = await import('../tenancy/tenantCache.js')
  await tenantCache.del(ctx, 'rate_limit_policy')
  return plan
}

const MONTH_START = `date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'`

/** Refuse new work past a hard-capped monthly inclusion. */
export async function assertWithinPlan(client: pg.PoolClient, ctx: TenantContext, kind: 'assessments' | 'estate_reports' | 'statements'): Promise<void> {
  const plan = await getEffectivePlan(client, ctx)
  const limit = kind === 'assessments' ? plan.monthlyAssessments : kind === 'estate_reports' ? plan.monthlyEstateReports : plan.monthlyStatements
  if (plan.overageRule !== 'hard_cap' || limit === null) return
  // Statements are counted from the meter (an accepted upload), not from the table: a deleted statement was still used
  const used = kind === 'statements'
    ? Number((await client.query(
      `SELECT COALESCE(sum(quantity), 0) AS n FROM b2b.usage_daily WHERE org_id = $1 AND environment = $2 AND meter = 'statements' AND day >= (${MONTH_START})::date`, [ctx.orgId, ctx.environment])).rows[0].n)
    : Number((await client.query(
      `SELECT count(*) AS n FROM b2b.${kind} WHERE org_id = $1 AND environment = $2 AND created_at >= ${MONTH_START}`, [ctx.orgId, ctx.environment])).rows[0].n)
  if (used >= limit) {
    throw new ApiError(402, 'PLAN_LIMIT_REACHED', `The ${plan.name} plan includes ${limit} ${kind.replace('_', ' ')} a month, and they are used up. Ask AssetMap to change the plan.`,
      { plan: plan.code, meter: kind, limit, used })
  }
}

/** Whether LLM narratives may still be generated this month under a hard cap. */
export async function llmTokensAvailable(client: pg.PoolClient, ctx: TenantContext): Promise<boolean> {
  const plan = await getEffectivePlan(client, ctx)
  if (plan.overageRule !== 'hard_cap' || plan.monthlyLlmTokens === null) return true
  const used = Number((await client.query(
    `SELECT COALESCE(sum(input_tokens + output_tokens), 0) AS n FROM b2b.llm_usage WHERE org_id = $1 AND environment = $2 AND created_at >= ${MONTH_START}`,
    [ctx.orgId, ctx.environment])).rows[0].n)
  return used < plan.monthlyLlmTokens
}

/** The plan with month-to-date usage (IST calendar month) and what remains of each allowance. */
export async function planSummary(client: pg.PoolClient, ctx: TenantContext) {
  const { istMonth } = await import('./meter.js')
  const month = istMonth()
  const plan = await getEffectivePlan(client, ctx)
  const u = Object.fromEntries((await client.query(`
    SELECT meter, sum(quantity)::bigint AS q, sum(amount_paise)::bigint AS a FROM b2b.usage_daily
     WHERE org_id = $1 AND environment = $2 AND day >= $3::date GROUP BY meter`, [ctx.orgId, ctx.environment, `${month}-01`])).rows
    .map(r => [r.meter as string, { q: Number(r.q), a: Number(r.a) }]))
  // Allowances count requests (queued work included), so use the resource tables for packs
  const created = async (table: string) => Number((await client.query(`SELECT count(*) AS n FROM ${table} WHERE org_id = $1 AND environment = $2 AND created_at >= ($3::date AT TIME ZONE 'Asia/Kolkata')`, [ctx.orgId, ctx.environment, `${month}-01`])).rows[0].n)
  const assessments = await created('b2b.assessments')
  const estateReports = await created('b2b.estate_reports')
  const left = (limit: number | null, used: number) => (limit === null ? null : Math.max(0, limit - used))
  const monthToDate = {
    apiCalls: u.api_calls?.q ?? 0, apiErrors: u.api_errors?.q ?? 0, assessments, estateReports,
    llmTokens: u.llm_tokens?.q ?? 0, vendorCalls: u.vendor_calls?.q ?? 0, vendorCostPaise: u.vendor_calls?.a ?? 0,
    statements: u.statements?.q ?? 0, statementPages: u.statement_pages?.q ?? 0, statementOcrPages: u.statement_ocr_pages?.q ?? 0,
  }
  return {
    plan, month, monthToDate,
    remaining: { apiCalls: left(plan.monthlyApiCalls, monthToDate.apiCalls), assessments: left(plan.monthlyAssessments, assessments), estateReports: left(plan.monthlyEstateReports, estateReports), llmTokens: left(plan.monthlyLlmTokens, monthToDate.llmTokens),
      statements: left(plan.monthlyStatements, monthToDate.statements), statementPages: left(plan.monthlyStatementPages, monthToDate.statementPages), statementOcrPages: left(plan.monthlyStatementOcrPages, monthToDate.statementOcrPages) },
  }
}
