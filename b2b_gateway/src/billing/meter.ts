import type pg from 'pg'
import { withTenant, type TenantContext } from '../tenancy/context.js'
import { flushBeforeClose, trackBackground } from '../db/tenantPool.js'

// The usage meter (b2b.usage_daily, migration 053): one counter per org, environment, IST day,
// meter and dimension. Metering happens where the usage happens, in the same transaction when there
// is one (an assessment is metered exactly when it completes).
//
//   api_calls / api_errors   dimension: operationId          (HTTP status < 400 / >= 400)
//   assessments              dimension: model id@version
//   estate_reports           dimension: methodology
//   llm_tokens               dimension: model                 (input + output tokens)
//   vendor_calls             dimension: vendor                (amount_paise: the vendor's cost)
//   statements               dimension: input kind            (an accepted statement upload, ADR 0014)
//   statement_pages          dimension: input kind            (pages of a PDF statement that were parsed)
//   statement_ocr_pages      dimension: input kind            (pages of a scanned PDF read with OCR)

export type Meter = 'api_calls' | 'api_errors' | 'assessments' | 'estate_reports' | 'llm_tokens' | 'vendor_calls' | 'statements' | 'statement_pages' | 'statement_ocr_pages'

export async function meter(client: pg.PoolClient, ctx: TenantContext, m: Meter, dimension: string, quantity = 1, amountPaise = 0): Promise<void> {
  await client.query(`
    INSERT INTO b2b.usage_daily (org_id, environment, day, meter, dimension, quantity, amount_paise)
    VALUES ($1, $2, (NOW() AT TIME ZONE 'Asia/Kolkata')::date, $3, $4, $5, $6)
    ON CONFLICT (org_id, environment, day, meter, dimension)
    DO UPDATE SET quantity = b2b.usage_daily.quantity + EXCLUDED.quantity, amount_paise = b2b.usage_daily.amount_paise + EXCLUDED.amount_paise`,
    [ctx.orgId, ctx.environment, m, dimension.slice(0, 120), quantity, amountPaise])
}

// ── API calls: counted in memory, written once a second ─────────────────────────────────────────
// Metering every call in its own transaction made all calls of one operation queue on the same
// usage_daily row lock and, under a burst, starve requests of pool connections (found by the load
// test, docs/load-test-results.md). Calls are now summed per org, environment, IST day, meter and
// operation and flushed as one upsert per org and environment every second, and on shutdown. A
// crash (not a graceful stop) can lose at most the last second of API-call counts, which only ever
// under-counts. Billable work (assessments, estate reports, tokens, vendor calls) is still metered
// in its own transaction. Monthly API-call caps are enforced by the rate limiter, not from here.

const FLUSH_MS = 1000
// Key separator: never occurs in ids, environments, dates, meter names or operation ids
const SEP = '|'
const pending = new Map<string, number>()
let timer: NodeJS.Timeout | null = null
let flushing: Promise<void> | null = null

const istDay = (now = Date.now()) => new Date(now + 330 * 60_000).toISOString().slice(0, 10)

/** Count an API call (after the response; never delays or fails the request). */
export function meterApiCall(ctx: TenantContext, operation: string, statusCode: number): void {
  const key = [ctx.orgId, ctx.environment, istDay(), statusCode < 400 ? 'api_calls' : 'api_errors', operation.slice(0, 120)].join(SEP)
  pending.set(key, (pending.get(key) ?? 0) + 1)
  if (!timer) {
    timer = setInterval(() => { void flushApiCallMeter().catch(() => {}) }, FLUSH_MS)
    timer.unref()
    flushBeforeClose(flushApiCallMeter)
  }
}

/** Write the counted API calls now (also used by tests and on shutdown). */
export async function flushApiCallMeter(): Promise<void> {
  if (flushing) await flushing
  if (!pending.size) return
  const batch = new Map(pending)
  pending.clear()
  // Group per org and environment: each group is written under that tenant's RLS context
  const groups = new Map<string, { ctx: TenantContext; rows: [string, string, string, number][] }>()
  for (const [key, quantity] of [...batch].sort(([a], [b]) => a.localeCompare(b))) {
    const [orgId, environment, day, m, dimension] = key.split(SEP)
    const g = groups.get(`${orgId}:${environment}`) ?? { ctx: { orgId, environment } as TenantContext, rows: [] }
    g.rows.push([day, m, dimension, quantity])
    groups.set(`${orgId}:${environment}`, g)
  }
  flushing = (async () => {
    for (const { ctx, rows } of groups.values()) {
      try {
        await trackBackground(withTenant(ctx, c => c.query(`
          INSERT INTO b2b.usage_daily (org_id, environment, day, meter, dimension, quantity)
          SELECT $1, $2::b2b.environment, u.day::date, u.meter, u.dimension, u.quantity
            FROM unnest($3::text[], $4::text[], $5::text[], $6::bigint[]) AS u(day, meter, dimension, quantity)
          ON CONFLICT (org_id, environment, day, meter, dimension)
          DO UPDATE SET quantity = b2b.usage_daily.quantity + EXCLUDED.quantity`,
          [ctx.orgId, ctx.environment, rows.map(r => r[0]), rows.map(r => r[1]), rows.map(r => r[2]), rows.map(r => r[3])])))
      } catch {
        // Keep the counts for the next flush (an org deleted meanwhile just fails again harmlessly)
        for (const [day, m, dimension, quantity] of rows) {
          const key = [ctx.orgId, ctx.environment, day, m, dimension].join(SEP)
          pending.set(key, (pending.get(key) ?? 0) + quantity)
        }
      }
    }
  })()
  try { await flushing } finally { flushing = null }
}

/** IST calendar month "YYYY-MM" for a date (default now). */
export function istMonth(d = new Date()): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 7)
}
