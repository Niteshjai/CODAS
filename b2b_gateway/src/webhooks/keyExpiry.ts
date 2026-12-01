import type pg from 'pg'
import { platformPool } from '../db/tenantPool.js'
import { ENVIRONMENTS, tenantContext, tenantRows, withTenant, type TenantContext } from '../tenancy/context.js'
import { envPrefix } from '../auth/apiKeyFormat.js'
import { emitEvent } from './events.js'

// key.expiring: each active key is announced when it comes within 14, 7 and 1 days of expiry,
// once per threshold (b2b.key_expiry_notices). Rotated keys whose overlap is ending are included:
// that is exactly when an integration still using the old key needs a nudge.

export const THRESHOLDS = [14, 7, 1] as const

export async function notifyExpiringKeys(client: pg.PoolClient, ctx: TenantContext, now = new Date()): Promise<number> {
  const keys = await tenantRows(client, ctx, `
    SELECT k.id, k.public_id, k.expires_at, k.org_id, k.environment
      FROM b2b.api_keys k
     WHERE k.org_id = $1 AND k.environment = $2 AND k.revoked_at IS NULL
       AND k.expires_at > $3 AND k.expires_at <= $3::timestamptz + interval '14 days'`, [ctx.orgId, ctx.environment, now])
  let sent = 0
  for (const k of keys) {
    const daysLeft = Math.ceil((new Date(k.expires_at as string).getTime() - now.getTime()) / 86_400_000)
    const applicable = THRESHOLDS.filter(t => daysLeft <= t)
    const smallest = applicable[applicable.length - 1]
    const already = await client.query(`SELECT 1 FROM b2b.key_expiry_notices WHERE api_key_id = $1 AND threshold_days = $2`, [k.id, smallest])
    if (already.rowCount) continue
    for (const t of applicable) {
      await client.query(`
        INSERT INTO b2b.key_expiry_notices (org_id, environment, api_key_id, threshold_days) VALUES ($1, $2, $3, $4)
        ON CONFLICT DO NOTHING`, [ctx.orgId, ctx.environment, k.id, t])
    }
    await emitEvent(client, ctx, 'key.expiring', {
      keyId: k.id, keyPrefix: `${envPrefix(ctx.environment)}_${k.public_id}`, expiresAt: new Date(k.expires_at as string).toISOString(), daysLeft,
    })
    sent++
  }
  return sent
}

/** Every org and environment (run by the periodic sweep). */
export async function sweepKeyExpiry(): Promise<number> {
  const orgs = (await platformPool().query(`SELECT id FROM b2b.organizations WHERE status <> 'suspended' ORDER BY id`)).rows.map(r => r.id as string)
  let sent = 0
  for (const orgId of orgs) {
    for (const env of ENVIRONMENTS) {
      const ctx = tenantContext(orgId, env)
      sent += await withTenant(ctx, c => notifyExpiringKeys(c, ctx))
    }
  }
  return sent
}
