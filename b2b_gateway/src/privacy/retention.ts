import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { platformPool } from '../db/tenantPool.js'
import { deleteStatements } from '../statements/store.js'
import { recordRetentionSweep } from '../statements/retentionStatus.js'
import { ENVIRONMENTS, tenantContext, withPlatformTenant, withTenant, type Environment, type TenantContext } from '../tenancy/context.js'

// Retention policy per org and environment (migration 052). The institution, as data fiduciary,
// decides it; AssetMap sets it on its instruction (operator CLI now, admin console in Phase 10).
//
//   postConsentGraceDays     how long data stays after its consent ends before it is deleted or
//                            anonymised (access stops at once either way). Default 0.
//   onConsentEnd             'delete' (default) or 'anonymise' (holdings and their transactions are
//                            detached from the customer, stripped of references, and kept in a
//                            per-org anonymised pool).
//   resultRetentionDays      assessments and estate reports are withdrawn after this. Default 365.
//   webhookLogRetentionDays  webhook events, deliveries and attempts are deleted after this. Default 90.
// Uploaded bank statements follow their own setting, statement_settings.retention_days (default 30; ADR 0014),
// applied by the same sweep.
// The audit log is not subject to these: it is append-only (see docs/compliance).

export interface RetentionPolicy {
  postConsentGraceDays: number
  onConsentEnd: 'delete' | 'anonymise'
  resultRetentionDays: number
  webhookLogRetentionDays: number
  isDefault: boolean
  updatedAt: string | null
}
export const DEFAULT_RETENTION = { postConsentGraceDays: 0, onConsentEnd: 'delete' as const, resultRetentionDays: 365, webhookLogRetentionDays: 90 }

export async function getRetentionPolicy(client: pg.PoolClient, ctx: TenantContext): Promise<RetentionPolicy> {
  const r = (await client.query(`SELECT * FROM b2b.retention_policies WHERE org_id = $1 AND environment = $2`, [ctx.orgId, ctx.environment])).rows[0]
  if (!r) return { ...DEFAULT_RETENTION, isDefault: true, updatedAt: null }
  return {
    postConsentGraceDays: r.post_consent_grace_days, onConsentEnd: r.on_consent_end, resultRetentionDays: r.result_retention_days,
    webhookLogRetentionDays: r.webhook_log_retention_days, isDefault: false, updatedAt: new Date(r.updated_at).toISOString(),
  }
}

export async function setRetentionPolicy(orgId: string, environment: Environment, input: Partial<Omit<RetentionPolicy, 'isDefault' | 'updatedAt'>>, opts: { operator: string }): Promise<RetentionPolicy> {
  if (!opts.operator?.trim()) throw new ApiError(400, 'VALIDATION_ERROR', 'Operator is required')
  const ctx = tenantContext(orgId, environment)
  return withPlatformTenant(ctx, async client => {
    const current = await getRetentionPolicy(client, ctx)
    const next = { ...current, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) }
    try {
      await client.query(`
        INSERT INTO b2b.retention_policies (org_id, environment, post_consent_grace_days, on_consent_end, result_retention_days, webhook_log_retention_days, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
        ON CONFLICT (org_id, environment) DO UPDATE SET post_consent_grace_days = EXCLUDED.post_consent_grace_days, on_consent_end = EXCLUDED.on_consent_end,
          result_retention_days = EXCLUDED.result_retention_days, webhook_log_retention_days = EXCLUDED.webhook_log_retention_days,
          updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [orgId, environment, next.postConsentGraceDays, next.onConsentEnd, next.resultRetentionDays, next.webhookLogRetentionDays, opts.operator])
    } catch (err) {
      if ((err as { code?: string }).code === '23514') throw new ApiError(400, 'VALIDATION_ERROR', 'Retention values are out of range (grace 0-90 days, results 30-3650, webhook logs 7-365; onConsentEnd delete|anonymise)')
      throw err
    }
    await appendAuditEvent(client, orgId, {
      action: 'retention.updated', actorType: 'platform_operator', actorId: opts.operator, environment, resourceType: 'retention_policy', resourceId: orgId,
      metadata: { postConsentGraceDays: next.postConsentGraceDays, onConsentEnd: next.onConsentEnd, resultRetentionDays: next.resultRetentionDays, webhookLogRetentionDays: next.webhookLogRetentionDays },
    })
    return getRetentionPolicy(client, ctx)
  })
}

/** Apply the time-based parts of the policy in one tenant. */
export async function applyRetention(client: pg.PoolClient, ctx: TenantContext): Promise<{ resultsWithdrawn: number; webhookEventsDeleted: number; idempotencyKeysDeleted: number; statementsDeleted: number }> {
  const p = await getRetentionPolicy(client, ctx)
  const withdraw = (table: string) => client.query(`
    UPDATE ${table} SET status = 'withdrawn', result_enc = NULL
     WHERE org_id = $1 AND environment = $2 AND status = 'completed' AND completed_at < NOW() - make_interval(days => $3)`,
    [ctx.orgId, ctx.environment, p.resultRetentionDays])
  const resultsWithdrawn = ((await withdraw('b2b.assessments')).rowCount ?? 0) + ((await withdraw('b2b.estate_reports')).rowCount ?? 0)
  // Deliveries and attempts go with their event (ON DELETE CASCADE); keep events still being delivered
  const webhookEventsDeleted = (await client.query(`
    DELETE FROM b2b.webhook_events e WHERE e.org_id = $1 AND e.environment = $2 AND e.created_at < NOW() - make_interval(days => $3)
       AND NOT EXISTS (SELECT 1 FROM b2b.webhook_deliveries d WHERE d.event_id = e.id AND d.status IN ('pending', 'retrying'))`,
    [ctx.orgId, ctx.environment, p.webhookLogRetentionDays])).rowCount ?? 0
  const idempotencyKeysDeleted = (await client.query(`DELETE FROM b2b.idempotency_keys WHERE org_id = $1 AND environment = $2 AND expires_at < NOW()`, [ctx.orgId, ctx.environment])).rowCount ?? 0
  // Bank statements: files, extracts and rows past the org's statement retention (statement_settings,
  // default 30 days). A deletion record per statement survives (statement_deletions) and the audit log notes the count.
  const statementsDeleted = (await deleteStatements(client, ctx, { expired: true }, 'retention')).statements
  if (resultsWithdrawn || webhookEventsDeleted) {
    await appendAuditEvent(client, ctx.orgId, {
      action: 'retention.applied', actorType: 'system', actorId: 'retention-sweep', environment: ctx.environment,
      resourceType: 'retention_policy', resourceId: ctx.orgId, metadata: { resultsWithdrawn, webhookEventsDeleted },
    })
  }
  return { resultsWithdrawn, webhookEventsDeleted, idempotencyKeysDeleted, statementsDeleted }
}

export async function sweepRetention(): Promise<{ resultsWithdrawn: number; webhookEventsDeleted: number; idempotencyKeysDeleted: number; statementsDeleted: number }> {
  const totals = { resultsWithdrawn: 0, webhookEventsDeleted: 0, idempotencyKeysDeleted: 0, statementsDeleted: 0 }
  const orgs = (await platformPool().query(`SELECT id FROM b2b.organizations ORDER BY id`)).rows.map(r => r.id as string)
  for (const orgId of orgs) for (const env of ENVIRONMENTS) {
    const ctx = tenantContext(orgId, env)
    const r = await withTenant(ctx, c => applyRetention(c, ctx))
    for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += r[k]
  }
  // Only a sweep that reached the end counts: the statement_retention health check reads this marker
  await recordRetentionSweep()
  return totals
}

/** SQL for a deletion request that follows the org's grace period and consent-end action. */
export const DELETION_REQUEST_SQL = (trigger: 'consent_revoked' | 'consent_expired') => `
  INSERT INTO b2b.data_deletion_requests (org_id, environment, customer_id, trigger, consent_id, not_before, action)
  SELECT $1, $2, $3, '${trigger}', $4, NOW() + make_interval(days => COALESCE(p.post_consent_grace_days, 0)), COALESCE(p.on_consent_end, 'delete')
    FROM (SELECT 1) AS one LEFT JOIN b2b.retention_policies p ON p.org_id = $1 AND p.environment = $2
  RETURNING id, org_id, environment, not_before`
