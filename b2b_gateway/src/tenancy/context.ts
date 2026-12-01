import type pg from 'pg'
import { tenantPool, platformPool } from '../db/tenantPool.js'

// Every read or write of institution data runs inside withTenant(): one transaction on the
// b2b_app pool with app.org_id / app.environment set LOCAL to that transaction, so row-level
// security confines it to one tenant. The setting cannot leak to the next user of the pooled
// connection, because SET LOCAL ends with the transaction.
//
// Layer 2 (application guard): tenantRows() re-checks every returned row's org_id/environment
// and throws if anything from another tenant slipped through, e.g. a policy dropped by mistake
// or a query that ran on the wrong pool.

export type Environment = 'sandbox' | 'production'
export const ENVIRONMENTS: readonly Environment[] = ['sandbox', 'production']

export interface TenantContext {
  readonly orgId: string
  readonly environment: Environment
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class TenantIsolationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TenantIsolationError'
  }
}

export function tenantContext(orgId: string, environment: Environment): TenantContext {
  if (!UUID.test(orgId)) throw new TenantIsolationError('Invalid organisation id in tenant context')
  if (!ENVIRONMENTS.includes(environment)) throw new TenantIsolationError('Invalid environment in tenant context')
  return Object.freeze({ orgId: orgId.toLowerCase(), environment })
}

async function inTenantTransaction<T>(pool: pg.Pool, ctx: TenantContext, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const checked = tenantContext(ctx.orgId, ctx.environment)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `SELECT set_config('app.org_id', $1, true), set_config('app.environment', $2, true)`,
      [checked.orgId, checked.environment]
    )
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** Run `fn` as one tenant, under row-level security (b2b_app role). */
export function withTenant<T>(ctx: TenantContext, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return inTenantTransaction(tenantPool(), ctx, fn)
}

/**
 * Platform operations (AssetMap staff, CLIs): same tenant-scoped transaction, but on the admin
 * pool so columns b2b_app may not change (org status, production enablement) can be updated.
 * Still scoped to one org: tables use FORCE ROW LEVEL SECURITY, so even the owner role only sees
 * the org whose id is set (a true superuser bypasses RLS, which is why the gateway never uses it).
 */
export function withPlatformTenant<T>(ctx: TenantContext, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return inTenantTransaction(platformPool(), ctx, fn)
}

/** Application-level guard: every row must belong to the tenant. Throws otherwise. */
export function assertTenantRows<R extends { org_id?: unknown; environment?: unknown }>(ctx: TenantContext, rows: R[]): R[] {
  for (const row of rows) {
    if (row.org_id !== undefined && String(row.org_id).toLowerCase() !== ctx.orgId) {
      throw new TenantIsolationError('A row from another organisation was returned')
    }
    if (row.environment !== undefined && row.environment !== null && row.environment !== ctx.environment) {
      throw new TenantIsolationError('A row from another environment was returned')
    }
  }
  return rows
}

/** Query inside a tenant transaction and apply the application guard to the result rows. */
export async function tenantRows<R extends Record<string, unknown>>(
  client: pg.PoolClient, ctx: TenantContext, sql: string, params: unknown[] = []
): Promise<R[]> {
  const r = await client.query(sql, params)
  return assertTenantRows(ctx, r.rows as R[])
}
