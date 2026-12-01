import type pg from 'pg'
import { withTenant, type TenantContext } from '../tenancy/context.js'
import { trackBackground } from '../db/tenantPool.js'

// The usage meter (b2b.usage_daily, migration 053): one counter per org, environment, IST day,
// meter and dimension. Metering happens where the usage happens, in the same transaction when there
// is one (an assessment is metered exactly when it completes).
//
//   api_calls / api_errors   dimension: operationId          (HTTP status < 400 / >= 400)
//   assessments              dimension: model id@version
//   estate_reports           dimension: methodology
//   llm_tokens               dimension: model                 (input + output tokens)
//   vendor_calls             dimension: vendor                (amount_paise: the vendor's cost)

export type Meter = 'api_calls' | 'api_errors' | 'assessments' | 'estate_reports' | 'llm_tokens' | 'vendor_calls'

export async function meter(client: pg.PoolClient, ctx: TenantContext, m: Meter, dimension: string, quantity = 1, amountPaise = 0): Promise<void> {
  await client.query(`
    INSERT INTO b2b.usage_daily (org_id, environment, day, meter, dimension, quantity, amount_paise)
    VALUES ($1, $2, (NOW() AT TIME ZONE 'Asia/Kolkata')::date, $3, $4, $5, $6)
    ON CONFLICT (org_id, environment, day, meter, dimension)
    DO UPDATE SET quantity = b2b.usage_daily.quantity + EXCLUDED.quantity, amount_paise = b2b.usage_daily.amount_paise + EXCLUDED.amount_paise`,
    [ctx.orgId, ctx.environment, m, dimension.slice(0, 120), quantity, amountPaise])
}

/** An API call, in its own small transaction after the response (never delays or fails the request). */
export async function meterApiCall(ctx: TenantContext, operation: string, statusCode: number): Promise<void> {
  await trackBackground(withTenant(ctx, c => meter(c, ctx, statusCode < 400 ? 'api_calls' : 'api_errors', operation)))
}

/** IST calendar month "YYYY-MM" for a date (default now). */
export function istMonth(d = new Date()): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 7)
}
