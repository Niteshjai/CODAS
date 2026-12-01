import pg from 'pg'
import { b2bConfig } from '../config/b2bConfig.js'

// Two connection pools, deliberately separate:
//
// tenantPool()   connects as b2b_app. Row-level security applies, so a query can only ever see
//                the tenant set for its transaction (see tenancy/context.ts). All request
//                handling and queue jobs use this pool.
// platformPool() connects with DATABASE_URL (the admin / migration role). Only for AssetMap
//                platform operations that are cross-tenant by nature (approving or suspending
//                an org, verifying every audit chain) and for the legacy 009 routes until they
//                are retired. Never used to serve an institution's request.

let tenant: pg.Pool | null = null
let platform: pg.Pool | null = null

export function tenantPool(): pg.Pool {
  if (!tenant) {
    tenant = new pg.Pool({ connectionString: b2bConfig().tenantDatabaseUrl, max: Number(process.env.B2B_PG_POOL_MAX ?? 10) })
    tenant.on('error', () => { /* idle-client errors are reported by the next query */ })
  }
  return tenant
}

export function platformPool(): pg.Pool {
  if (!platform) {
    platform = new pg.Pool({ connectionString: b2bConfig().databaseUrl, max: 3 })
    platform.on('error', () => {})
  }
  return platform
}

export async function closeB2BPools(): Promise<void> {
  const pools = [tenant, platform].filter(Boolean) as pg.Pool[]
  tenant = null
  platform = null
  await Promise.all(pools.map(p => p.end().catch(() => {})))
}
