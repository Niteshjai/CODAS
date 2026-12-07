import type { FastifyInstance, FastifyRequest } from 'fastify'
import { withTenant, tenantRows } from '../../tenancy/context.js'
import { decodeCursor, pageLimit, toPage } from '../../http/pagination.js'
import { CONSENT_COLUMNS, revokeConsent, toConsent } from '../../consent/consents.js'
import { REVOCATION_REASONS } from '../../consent/vocabulary.js'
import { appendAuditEvent } from '../../audit/auditLog.js'
import { dispatchDeletion } from '../../consent/deletion.js'
import { getCustomer, listCustomers } from '../../customers/customers.js'
import { getPackResult, type ResourceType } from '../../packs/results.js'
import { hasPermission, session } from '../http.js'

// Consents, customers (pseudonymous) and assessments for the console's environment. Customers are
// shown only by their AssetMap ids: no personal identifier is stored, so none can be shown. Holdings
// appear as counts per data scope, never values or account details.

const page = { cursor: { type: 'string', maxLength: 512 }, limit: { type: 'integer', minimum: 1, maximum: 200 } }
const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } }
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)
const STATUS_SQL = `CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at <= NOW() THEN 'expired' ELSE 'active' END`
const TABLE: Record<ResourceType, string> = { assessment: 'b2b.assessments', estate_report: 'b2b.estate_reports' }

export function registerDataRoutes(app: FastifyInstance): void {
  // ── Consents (all customers)
  app.get('/consents', {
    config: { console: { permission: ['consents:read'], env: true } },
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { ...page, status: { enum: ['active', 'expired', 'revoked'] }, customerId: { type: 'string', format: 'uuid' } } } },
  }, async (req) => {
    const ctx = req.tenant!
    const q = req.query as { cursor?: string; limit?: number; status?: string; customerId?: string }
    const limit = pageLimit(q.limit)
    const after = decodeCursor('console_consents', q.cursor, 2)
    const p = await withTenant(ctx, async c => toPage('console_consents', await tenantRows(c, ctx, `
      SELECT ${CONSENT_COLUMNS}, recorded_at::text AS rk FROM b2b.consent_records
       WHERE org_id = $1 AND environment = $2 AND ($3::uuid IS NULL OR customer_id = $3) AND ($4::text IS NULL OR ${STATUS_SQL} = $4)
         AND ($5::timestamptz IS NULL OR (recorded_at, id) < ($5::timestamptz, $6::uuid))
       ORDER BY recorded_at DESC, id DESC LIMIT $7`,
    [ctx.orgId, ctx.environment, q.customerId ?? null, q.status ?? null, after?.[0] ?? null, after?.[1] ?? null, limit + 1]),
    limit, r => [r.rk as string, r.id as string], toConsent))
    return { success: true, data: p.items, pagination: { nextCursor: p.nextCursor, limit } }
  })

  app.post('/consents/:id/revoke', {
    config: { console: { permission: ['consents:manage'], env: true } },
    schema: { params: idParam, body: { type: 'object', additionalProperties: false, required: ['reason'], properties: { reason: { enum: [...REVOCATION_REASONS] } } } },
  }, async (req) => {
    const ctx = req.tenant!
    const { id } = req.params as { id: string }
    const r = await withTenant(ctx, c => revokeConsent(c, ctx, id, (req.body as { reason: string }).reason, {
      apiKeyId: null, memberId: session(req).memberId, requestId: req.id, sourceIp: req.ip ?? null,
    }))
    if (r.deletionRequestId && r.deletionDue) await dispatchDeletion(ctx, r.deletionRequestId, req.log)
    return { success: true, data: { ...r.consent, alreadyRevoked: r.alreadyRevoked, deletionQueued: !!r.deletionRequestId } }
  })

  // ── Customers
  app.get('/customers', {
    config: { console: { permission: ['customers:read'], env: true } },
    schema: { querystring: { type: 'object', additionalProperties: false, properties: page } },
  }, async (req) => {
    const ctx = req.tenant!
    const q = req.query as { cursor?: string; limit?: number }
    const limit = pageLimit(q.limit)
    const { p, stats } = await withTenant(ctx, async c => {
      const p = await listCustomers(c, ctx, { limit, cursor: q.cursor })
      const stats = new Map((await c.query(`
        SELECT e.id,
               (SELECT count(*) FROM b2b.consent_records r WHERE r.org_id = e.org_id AND r.environment = e.environment AND r.customer_id = e.id AND r.revoked_at IS NULL AND r.expires_at > NOW())::int AS active_consents,
               (SELECT count(*) FROM b2b.customer_accounts a WHERE a.org_id = e.org_id AND a.environment = e.environment AND a.customer_id = e.id)::int AS holdings,
               (SELECT max(received_at) FROM b2b.ingest_batches b WHERE b.org_id = e.org_id AND b.environment = e.environment AND b.customer_id = e.id) AS last_data_at
          FROM b2b.end_customers e WHERE e.org_id = $1 AND e.environment = $2 AND e.id = ANY($3::uuid[])`,
      [ctx.orgId, ctx.environment, p.items.map(i => i.id)])).rows.map(r => [r.id as string, r]))
      return { p, stats }
    })
    return {
      success: true,
      data: p.items.map(cu => {
        const st = stats.get(cu.id)
        return { ...cu, activeConsents: st?.active_consents ?? 0, holdings: st?.holdings ?? 0, lastDataAt: iso(st?.last_data_at) }
      }),
      pagination: { nextCursor: p.nextCursor, limit },
    }
  })

  app.get('/customers/:id', {
    config: { console: { permission: ['customers:read'], env: true } }, schema: { params: idParam },
  }, async (req) => {
    const ctx = req.tenant!
    const s = session(req)
    const { id } = req.params as { id: string }
    const data = await withTenant(ctx, async c => {
      const customer = await getCustomer(c, ctx, id)
      const holdings = (await tenantRows(c, ctx, `
        SELECT org_id, environment, data_scope, count(*)::int AS n FROM b2b.customer_accounts
         WHERE org_id = $1 AND environment = $2 AND customer_id = $3 GROUP BY org_id, environment, data_scope ORDER BY data_scope`, [ctx.orgId, ctx.environment, id]))
        .map(r => ({ dataScope: r.data_scope as string, count: r.n as number }))
      const lastData = (await c.query(`SELECT max(received_at) AS at, count(*)::int AS n FROM b2b.ingest_batches WHERE org_id = $1 AND environment = $2 AND customer_id = $3`, [ctx.orgId, ctx.environment, id])).rows[0]
      const consents = hasPermission(s, ['consents:read'])
        ? (await tenantRows(c, ctx, `SELECT ${CONSENT_COLUMNS} FROM b2b.consent_records WHERE org_id = $1 AND environment = $2 AND customer_id = $3 ORDER BY recorded_at DESC LIMIT 100`, [ctx.orgId, ctx.environment, id])).map(toConsent)
        : null
      const results = hasPermission(s, ['assessments:read'])
        ? (await tenantRows(c, ctx, `
            SELECT org_id, environment, id, 'assessment' AS kind, status, created_at, completed_at FROM b2b.assessments WHERE org_id = $1 AND environment = $2 AND customer_id = $3
            UNION ALL
            SELECT org_id, environment, id, 'estate_report', status, created_at, completed_at FROM b2b.estate_reports WHERE org_id = $1 AND environment = $2 AND customer_id = $3
            ORDER BY created_at DESC LIMIT 100`, [ctx.orgId, ctx.environment, id]))
          .map(r => ({ id: r.id, kind: r.kind, status: r.status, createdAt: iso(r.created_at), completedAt: iso(r.completed_at) }))
        : null
      return { customer, holdings, dataBatches: lastData.n as number, lastDataAt: iso(lastData.at), consents, results }
    })
    return { success: true, data }
  })

  // ── Assessments and estate reports
  app.get('/assessments', {
    config: { console: { permission: ['assessments:read'], env: true } },
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: { ...page, kind: { enum: ['assessment', 'estate_report'], default: 'assessment' }, status: { enum: ['queued', 'running', 'completed', 'failed', 'cancelled', 'withdrawn'] }, customerId: { type: 'string', format: 'uuid' }, needsReview: { type: 'boolean' } },
      },
    },
  }, async (req) => {
    const ctx = req.tenant!
    const q = req.query as { cursor?: string; limit?: number; kind: ResourceType; status?: string; customerId?: string; needsReview?: boolean }
    const limit = pageLimit(q.limit)
    const list = `console_${q.kind}`
    const after = decodeCursor(list, q.cursor, 2)
    const model = q.kind === 'assessment' ? `model_id || '@' || model_version` : `'estate@' || methodology_version`
    const p = await withTenant(ctx, async c => toPage(list, await tenantRows(c, ctx, `
      SELECT org_id, environment, id, customer_id, status, ${q.kind === 'assessment' ? 'score_band' : 'NULL::text AS score_band'},
             ${model} AS model, human_review_required, disputed, failure_code, created_at, completed_at, created_at::text AS ck
        FROM ${TABLE[q.kind]}
       WHERE org_id = $1 AND environment = $2 AND ($3::text IS NULL OR status = $3) AND ($4::uuid IS NULL OR customer_id = $4)
         AND ($5::boolean IS NULL OR (human_review_required OR disputed) = $5)
         AND ($6::timestamptz IS NULL OR (created_at, id) < ($6::timestamptz, $7::uuid))
       ORDER BY created_at DESC, id DESC LIMIT $8`,
    [ctx.orgId, ctx.environment, q.status ?? null, q.customerId ?? null, q.needsReview ?? null, after?.[0] ?? null, after?.[1] ?? null, limit + 1]),
    limit, r => [r.ck as string, r.id as string], r => ({
      id: r.id, kind: q.kind, customerId: r.customer_id, status: r.status, scoreBand: r.score_band ?? null, model: r.model ?? null,
      humanReviewRequired: Boolean(r.human_review_required || r.disputed), disputed: r.disputed, failureCode: r.failure_code ?? null,
      createdAt: iso(r.created_at), completedAt: iso(r.completed_at),
    })))
    return { success: true, data: p.items, pagination: { nextCursor: p.nextCursor, limit } }
  })

  app.get('/assessments/:id', {
    config: { console: { permission: ['assessments:read'], env: true } },
    schema: { params: idParam, querystring: { type: 'object', additionalProperties: false, properties: { kind: { enum: ['assessment', 'estate_report'], default: 'assessment' } } } },
  }, async (req: FastifyRequest) => {
    const ctx = req.tenant!
    const { id } = req.params as { id: string }
    const { kind } = req.query as { kind: ResourceType }
    const r = await withTenant(ctx, async c => {
      const result = await getPackResult(c, ctx, kind, id)
      // Viewing a result is data access, recorded like an API read (who, which customer and consent)
      if (result.result) {
        await appendAuditEvent(c, ctx.orgId, {
          action: 'data.accessed', actorType: 'member', actorId: session(req).memberId, environment: ctx.environment,
          resourceType: 'end_customer', resourceId: result.customerId, consentId: result.consentId, requestId: req.id, sourceIp: req.ip ?? null,
          metadata: { endpoint: 'console.getResult', kind, resultId: id },
        })
      }
      return result
    })
    return { success: true, data: { ...r, kind } }
  })
}
