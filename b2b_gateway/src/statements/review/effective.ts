import type pg from 'pg'
import { tenantRows, type TenantContext } from '../../tenancy/context.js'
import { loadClassified, type ClassifiedTransaction } from '../store.js'
import { activeOverrides, applyOverrides, type OverrideRecord } from './overrides.js'

/** The statement's override history, oldest first (no notes: those are read only by the review console). */
export async function loadOverrideHistory(c: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<OverrideRecord[]> {
  const rows = await tenantRows(c, ctx, `
    SELECT id, org_id, environment, transaction_id, kind, category, subcategory, category_group, created_at
      FROM b2b.statement_overrides WHERE statement_id = $1 AND org_id = $2 AND environment = $3 ORDER BY created_at, id`, [statementId, ctx.orgId, ctx.environment])
  return rows.map(r => ({
    id: r.id as string, transactionId: r.transaction_id as string, kind: r.kind as OverrideRecord['kind'], category: (r.category as string | null) ?? null,
    subcategory: (r.subcategory as string | null) ?? null, categoryGroup: (r.category_group as OverrideRecord['categoryGroup']) ?? null, createdAt: new Date(r.created_at as string).toISOString(),
  }))
}

/** The classified rows with the statement's active overrides applied (the stored classification is untouched). Sets and recalculation both read this. */
export async function loadEffectiveClassified(c: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<{ rows: ClassifiedTransaction[]; overrideIds: string[] }> {
  const [rows, history] = await Promise.all([loadClassified(c, ctx, statementId), loadOverrideHistory(c, ctx, statementId)])
  const active = activeOverrides(history)
  return { rows: applyOverrides(rows, active), overrideIds: [...active.values()].map(o => o.id) }
}
