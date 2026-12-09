import type pg from 'pg'
import { tenantRows, type TenantContext } from '../../tenancy/context.js'
import { loadOverrideHistory } from './effective.js'
import { activeOverrides } from './overrides.js'

// Reads shared by the /v1 views and the review console (no import of the views: avoids a cycle).

export const REVIEW_OUTCOMES = ['reviewed_benign', 'reviewed_concern', 'escalated'] as const
export type ReviewOutcome = typeof REVIEW_OUTCOMES[number]
export const OUTCOME_LABELS: Record<ReviewOutcome, string> = { reviewed_benign: 'Reviewed: benign', reviewed_concern: 'Reviewed: concern', escalated: 'Escalated' }

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

// ---- latest review per signal ------------------------------------------------------------------------

export interface SignalReviewLatest { outcome: ReviewOutcome; label: string; reviewedAt: string }

/** The latest outcome per signal key of a statement (no note, no member): what /v1 shows. */
export async function latestReviews(c: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<Map<string, SignalReviewLatest>> {
  const rows = await tenantRows(c, ctx, `
    SELECT DISTINCT ON (signal_key) org_id, environment, signal_key, outcome, created_at
      FROM b2b.statement_signal_reviews WHERE statement_id = $1 AND org_id = $2 AND environment = $3
     ORDER BY signal_key, created_at DESC, id DESC`, [statementId, ctx.orgId, ctx.environment])
  return new Map(rows.map(r => [r.signal_key as string, { outcome: r.outcome as ReviewOutcome, label: OUTCOME_LABELS[r.outcome as ReviewOutcome], reviewedAt: iso(r.created_at)! }]))
}

/** Active override per row, for the transactions view: kind and new category only (never the note). */
export async function activeOverrideInfo(c: pg.PoolClient, ctx: TenantContext, statementId: string) {
  return activeOverrides(await loadOverrideHistory(c, ctx, statementId))
}

