import { ApiError } from '../http/errors.js'
import { redis, withRedisDeadline } from '../db/redisSafe.js'
import { withTenant, tenantContext, type TenantContext } from './context.js'

// Whether an organisation may use the API right now, and in which environment.
//
//   suspended       -> nothing (API keys, queued jobs, webhooks all stop)
//   pending_review  -> sandbox only
//   active          -> sandbox, and production once AssetMap has enabled it
//
// Cached in Redis (60 s) because every request checks it. A status change overwrites the cache
// entry immediately (publishOrgAccess), so a suspension takes effect on the next request. Readers
// only fill an EMPTY slot (SET NX), so a reader that loaded the old status from Postgres just
// before the change cannot write it back over the new one.

export type OrgStatus = 'pending_review' | 'active' | 'suspended'
export interface OrgAccessState { status: OrgStatus; productionEnabled: boolean }

const TTL_SECONDS = 60
const cacheKey = (orgId: string) => `b2b:org:${orgId}:access`

export async function loadOrgAccess(orgId: string): Promise<OrgAccessState | null> {
  // Org-level rows ignore the environment; any valid value works for the context
  return withTenant(tenantContext(orgId, 'sandbox'), async client => {
    const r = await client.query(`
      SELECT o.status,
             COALESCE((SELECT is_enabled FROM b2b.org_environments
                        WHERE org_id = o.id AND environment = 'production'), false) AS production_enabled
        FROM b2b.organizations o WHERE o.id = $1
    `, [orgId])
    const row = r.rows[0]
    return row ? { status: row.status, productionEnabled: row.production_enabled } : null
  })
}

export async function getOrgAccess(orgId: string): Promise<OrgAccessState | null> {
  const cached = await withRedisDeadline(() => redis.get(cacheKey(orgId)))
  if (cached) {
    try { return JSON.parse(cached) as OrgAccessState } catch { /* fall through to the database */ }
  }
  const state = await loadOrgAccess(orgId)
  if (state) {
    await withRedisDeadline(() => redis.set(cacheKey(orgId), JSON.stringify(state), 'EX', TTL_SECONDS, 'NX'))
  }
  return state
}

/** Called after a committed status / environment change: overwrite, don't just delete. */
export async function publishOrgAccess(orgId: string, state: OrgAccessState): Promise<void> {
  const ok = await withRedisDeadline(() => redis.set(cacheKey(orgId), JSON.stringify(state), 'EX', TTL_SECONDS), 2000)
  if (ok !== 'OK') {
    // Could not reach Redis: make sure no stale entry survives the TTL either
    await withRedisDeadline(() => redis.del(cacheKey(orgId)), 2000)
  }
}

/** Throws a 403 ApiError unless the org may act in ctx.environment right now. */
export async function assertOrgCanAccess(ctx: TenantContext): Promise<OrgAccessState> {
  const state = await getOrgAccess(ctx.orgId)
  if (!state) throw new ApiError(403, 'ORG_NOT_FOUND', 'This organisation does not exist or has been closed')
  if (state.status === 'suspended') {
    throw new ApiError(403, 'ORG_SUSPENDED', 'This organisation is suspended. Contact AssetMap support.')
  }
  if (ctx.environment === 'production') {
    if (state.status !== 'active') {
      throw new ApiError(403, 'ORG_PENDING_REVIEW', 'Production access is available once AssetMap has approved your organisation. The sandbox is available now.')
    }
    if (!state.productionEnabled) {
      throw new ApiError(403, 'ENVIRONMENT_DISABLED', 'Production is not enabled for this organisation yet')
    }
  }
  return state
}
