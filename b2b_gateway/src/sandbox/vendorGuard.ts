import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import type { TenantContext } from '../tenancy/context.js'
import { meter } from '../billing/meter.js'

// Every outbound vendor call (Account Aggregator, KYC, land records, LLM, ...) goes through
// beginVendorCall() first, in the tenant's transaction. It writes the call to b2b.vendor_calls,
// whose trigger (migration 048) refuses:
//   * a real vendor from sandbox        -> 403 SANDBOX_VENDOR_BLOCKED
//   * a mock vendor from production     -> 409 MOCK_VENDOR_IN_PRODUCTION
//   * a vendor not in the registry      -> 500 (a vendor is registered by migration, after review)
// Only after the row is written may the call be made. The registry, not application code, says
// which vendors are mocks.

const CODES: Record<string, [number, string, string]> = {
  SANDBOX_VENDOR_BLOCKED: [403, 'SANDBOX_VENDOR_BLOCKED', 'Sandbox requests never reach real data providers. Use the sandbox personas or a production key.'],
  MOCK_VENDOR_IN_PRODUCTION: [409, 'MOCK_VENDOR_IN_PRODUCTION', 'This data source is a sandbox mock and is not available in production.'],
}

export async function beginVendorCall(
  client: pg.PoolClient, ctx: TenantContext, vendor: string, operation: string,
  opts: { costPaise?: number; requestId?: string | null } = {}
): Promise<string> {
  // A savepoint keeps the caller's transaction usable after a refusal
  await client.query('SAVEPOINT vendor_call')
  try {
    const r = await client.query(`
      INSERT INTO b2b.vendor_calls (org_id, environment, vendor, operation, cost_paise, request_id)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [ctx.orgId, ctx.environment, vendor, operation, opts.costPaise ?? 0, opts.requestId ?? null])
    await meter(client, ctx, 'vendor_calls', vendor, 1, opts.costPaise ?? 0)
    await client.query('RELEASE SAVEPOINT vendor_call')
    return r.rows[0].id as string
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT vendor_call')
    const code = /^([A-Z_]+):/.exec((err as Error).message ?? '')?.[1]
    if (code && CODES[code]) {
      const [status, apiCode, message] = CODES[code]
      throw new ApiError(status, apiCode, message, { vendor })
    }
    throw err
  }
}
