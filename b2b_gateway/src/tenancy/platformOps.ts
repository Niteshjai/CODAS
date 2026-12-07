import { appendAuditEvent } from '../audit/auditLog.js'
import { ApiError } from '../http/errors.js'
import { platformPool } from '../db/tenantPool.js'
import { withPlatformTenant, tenantContext } from './context.js'
import { publishOrgAccess, type OrgStatus } from './orgAccess.js'
import { clearOrgCache } from './tenantCache.js'

// AssetMap platform operations: approving, suspending and reinstating organisations, and
// enabling production. They change columns b2b_app is not allowed to touch, so they run on the
// platform (admin) pool, but still inside one org's tenant context and with an audit event.
// Callers: the ops CLI (src/cli/org.ts) and, later, an internal staff console. Never an
// institution's own API key.

const TRANSITIONS: Record<OrgStatus, OrgStatus[]> = {
  pending_review: ['active', 'suspended'],
  active: ['suspended'],
  suspended: ['active'],
}

export async function setOrgStatus(orgId: string, to: OrgStatus, opts: { operator: string; reason?: string }): Promise<void> {
  if (!opts.operator?.trim()) throw new ApiError(400, 'VALIDATION_ERROR', 'Operator is required')
  const reason = opts.reason?.trim().slice(0, 500) || null
  const ctx = tenantContext(orgId, 'sandbox')

  const productionEnabled = await withPlatformTenant(ctx, async client => {
    const org = (await client.query(
      `SELECT o.status, COALESCE(e.is_enabled, false) AS production_enabled
         FROM b2b.organizations o
         LEFT JOIN b2b.org_environments e ON e.org_id = o.id AND e.environment = 'production'
        WHERE o.id = $1 FOR UPDATE OF o`, [orgId]
    )).rows[0]
    if (!org) throw new ApiError(404, 'NOT_FOUND', 'Organisation not found')
    if (org.status === to) return org.production_enabled as boolean
    if (!TRANSITIONS[org.status as OrgStatus].includes(to)) {
      throw new ApiError(409, 'INVALID_TRANSITION', `Cannot change status from ${org.status} to ${to}`)
    }
    await client.query(
      `UPDATE b2b.organizations SET status = $2, status_reason = $3, status_changed_at = NOW(), status_changed_by = $4 WHERE id = $1`,
      [orgId, to, reason, opts.operator]
    )
    // The free-text reason stays in the organisations row; the audit log only records that one was given
    await appendAuditEvent(client, orgId, {
      action: 'org.status_changed', actorType: 'platform_operator', actorId: opts.operator,
      resourceType: 'organization', resourceId: orgId,
      metadata: { from: org.status, to, reasonGiven: reason !== null },
    })
    return org.production_enabled as boolean
  })

  // After the commit: the next request sees the new status, without waiting for the cache TTL
  await publishOrgAccess(orgId, { status: to, productionEnabled })
  if (to === 'suspended') await clearOrgCache(orgId)
}

export async function enableProduction(orgId: string, opts: { operator: string }): Promise<void> {
  if (!opts.operator?.trim()) throw new ApiError(400, 'VALIDATION_ERROR', 'Operator is required')
  const ctx = tenantContext(orgId, 'production')
  const status = await withPlatformTenant(ctx, async client => {
    const org = (await client.query(`SELECT status FROM b2b.organizations WHERE id = $1 FOR UPDATE`, [orgId])).rows[0]
    if (!org) throw new ApiError(404, 'NOT_FOUND', 'Organisation not found')
    if (org.status !== 'active') throw new ApiError(409, 'ORG_NOT_ACTIVE', 'Approve the organisation before enabling production')
    const r = await client.query(
      `UPDATE b2b.org_environments SET is_enabled = true, enabled_at = NOW()
        WHERE org_id = $1 AND environment = 'production' AND NOT is_enabled`, [orgId]
    )
    if (r.rowCount) {
      await appendAuditEvent(client, orgId, {
        action: 'environment.enabled', actorType: 'platform_operator', actorId: opts.operator,
        environment: 'production', resourceType: 'org_environment', resourceId: orgId,
      })
    }
    return org.status as OrgStatus
  })
  await publishOrgAccess(orgId, { status, productionEnabled: true })
}

/** Org IDs that have an audit chain (registry table, readable by the platform role). */
export async function listAuditedOrgIds(): Promise<string[]> {
  const r = await platformPool().query(`SELECT org_id FROM b2b.audit_chain_heads ORDER BY org_id`)
  return r.rows.map(x => x.org_id as string)
}

/** AssetMap sets per-org rate limits / quota (null = gateway default). Takes effect within the request after the cache entry is dropped. */
export async function setRateLimitPolicy(
  orgId: string, environment: 'sandbox' | 'production',
  policy: { perKeyPerMinute?: number | null; perOrgPerMinute?: number | null; dailyQuota?: number | null },
  opts: { operator: string }
): Promise<void> {
  if (!opts.operator?.trim()) throw new ApiError(400, 'VALIDATION_ERROR', 'Operator is required')
  const ctx = tenantContext(orgId, environment)
  await withPlatformTenant(ctx, async client => {
    await client.query(`
      INSERT INTO b2b.rate_limit_policies (org_id, environment, per_key_per_minute, per_org_per_minute, daily_quota, updated_by, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
      ON CONFLICT (org_id, environment) DO UPDATE SET
        per_key_per_minute = EXCLUDED.per_key_per_minute, per_org_per_minute = EXCLUDED.per_org_per_minute,
        daily_quota = EXCLUDED.daily_quota, updated_by = EXCLUDED.updated_by, updated_at = NOW()
    `, [orgId, environment, policy.perKeyPerMinute ?? null, policy.perOrgPerMinute ?? null, policy.dailyQuota ?? null, opts.operator])
    await appendAuditEvent(client, orgId, {
      action: 'limits.updated', actorType: 'platform_operator', actorId: opts.operator, environment,
      resourceType: 'rate_limit_policy', resourceId: orgId,
      metadata: { perKeyPerMinute: policy.perKeyPerMinute ?? null, perOrgPerMinute: policy.perOrgPerMinute ?? null, dailyQuota: policy.dailyQuota ?? null },
    })
  })
  const { tenantCache } = await import('./tenantCache.js')
  await tenantCache.del(ctx, 'rate_limit_policy')
}
