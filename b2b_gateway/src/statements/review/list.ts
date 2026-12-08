import { decodeCursor, encodeCursor } from '../../http/pagination.js'
import { auditDataAccess, requireConsent } from '../../consent/enforcement.js'
import type { ApiActor } from '../../customers/customers.js'
import { ApiError } from '../../http/errors.js'
import { tenantRows, withTenant, type TenantContext } from '../../tenancy/context.js'
import { STATEMENT_PURPOSE, STATEMENT_SCOPES } from '../service.js'

// The console's statement list: this environment's statements, newest first, optionally one customer's or one
// status. A statement is listed only while its customer has a consent that covers the statements scope (the
// consent is checked per customer; each is audited as data.accessed).

const STATUSES = ['received', 'processing', 'parsed', 'analysing', 'analysed', 'needs_manual_review', 'failed']

export interface ConsoleStatementListItem {
  statementId: string; customerId: string; status: string; sourceFormat: string; inputKind: string; bankDetected: string | null; accountMasked: string | null
  period: { start: string | null; end: string | null }; pageCount: number | null; parseConfidence: number | null; receivedAt: string
  integrityLevel: string | null; signalCount: number | null; unreviewedSignals: number; revision: number | null
}

export async function listConsoleStatements(ctx: TenantContext, actor: ApiActor, opts: { customerId?: string; status?: string; cursor?: string; limit: number }) {
  if (opts.status && !STATUSES.includes(opts.status)) throw new ApiError(400, 'VALIDATION_ERROR', 'status is not a statement status', { fields: [{ field: 'status', rule: 'enum' }] })
  const after = decodeCursor('console_statements', opts.cursor, 2)
  return withTenant(ctx, async c => {
    const rows = await tenantRows(c, ctx, `
      SELECT s.org_id, s.environment, s.id, s.customer_id, s.status, s.source_format, s.input_kind, s.bank_detected, s.account_masked, s.period_start::text AS ps, s.period_end::text AS pe,
             s.page_count, s.parse_confidence, s.created_at, s.created_at::text AS ck,
             i.overall_level, i.signal_counts, a.revision,
             (SELECT count(*)::int FROM b2b.statement_signals g
               WHERE g.org_id = s.org_id AND g.environment = s.environment AND g.statement_id = s.id AND g.active
                 AND NOT EXISTS (SELECT 1 FROM b2b.statement_signal_reviews r WHERE r.org_id = g.org_id AND r.environment = g.environment AND r.statement_id = g.statement_id AND r.signal_key = g.signal_key)) AS unreviewed
        FROM b2b.statements s
        LEFT JOIN b2b.statement_integrity i ON i.org_id = s.org_id AND i.environment = s.environment AND i.statement_id = s.id
        LEFT JOIN b2b.statement_analyses a ON a.org_id = s.org_id AND a.environment = s.environment AND a.statement_id = s.id
       WHERE s.org_id = $1 AND s.environment = $2 AND ($3::uuid IS NULL OR s.customer_id = $3) AND ($4::text IS NULL OR s.status = $4)
         AND ($5::timestamptz IS NULL OR (s.created_at, s.id) < ($5::timestamptz, $6::uuid))
       ORDER BY s.created_at DESC, s.id DESC LIMIT $7`,
    [ctx.orgId, ctx.environment, opts.customerId ?? null, opts.status ?? null, after?.[0] ?? null, after?.[1] ?? null, opts.limit + 1])
    const hasMore = rows.length > opts.limit
    const page = hasMore ? rows.slice(0, opts.limit) : rows
    // Consent per customer (customers without a covering consent are not listed); one data.accessed event per customer shown
    const allowed = new Map<string, Awaited<ReturnType<typeof requireConsent>> | null>()
    for (const cid of new Set(page.map(r => r.customer_id as string))) {
      try { allowed.set(cid, await requireConsent(c, ctx, cid, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES })) } catch (err) {
        if (err instanceof ApiError && ['CONSENT_REQUIRED', 'CONSENT_EXPIRED', 'CUSTOMER_NOT_FOUND'].includes(err.code)) allowed.set(cid, null); else throw err
      }
    }
    for (const [, grant] of allowed) if (grant) await auditDataAccess(c, ctx, grant, actor, { endpoint: 'console.listStatements' })
    const iso = (v: unknown) => new Date(v as string).toISOString()
    const items: ConsoleStatementListItem[] = page.filter(r => allowed.get(r.customer_id as string)).map(r => {
      const counts = r.signal_counts as { low: number; medium: number; high: number } | null
      return {
        statementId: r.id as string, customerId: r.customer_id as string, status: r.status as string, sourceFormat: r.source_format as string, inputKind: r.input_kind as string,
        bankDetected: (r.bank_detected as string | null) ?? null, accountMasked: (r.account_masked as string | null) ?? null, period: { start: (r.ps as string | null) ?? null, end: (r.pe as string | null) ?? null },
        pageCount: (r.page_count as number | null) ?? null, parseConfidence: r.parse_confidence === null ? null : Number(r.parse_confidence), receivedAt: iso(r.created_at),
        integrityLevel: (r.overall_level as string | null) ?? null, signalCount: counts ? counts.low + counts.medium + counts.high : null, unreviewedSignals: r.unreviewed as number, revision: r.revision === null ? null : Number(r.revision),
      }
    })
    const last = page[page.length - 1]
    return { items, nextCursor: hasMore && last ? encodeCursor('console_statements', [last.ck as string, last.id as string]) : null }
  })
}
