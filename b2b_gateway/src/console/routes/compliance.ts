import type { FastifyInstance } from 'fastify'
import { withTenant, tenantRows } from '../../tenancy/context.js'
import { pageLimit } from '../../http/pagination.js'
import { planSummary } from '../../billing/plans.js'
import { istMonth } from '../../billing/meter.js'
import { buildStatement, statementCsv, statementPdf } from '../../billing/statement.js'
import { exportAuditEvents, listAuditEvents } from '../../audit/export.js'
import { verifyAuditChain } from '../../audit/auditLog.js'
import { orgLevel } from '../sessions.js'
import { session } from '../http.js'

// Usage and billing (per environment) and the audit log (one chain per organisation).

const range = { from: { type: 'string', maxLength: 40 }, to: { type: 'string', maxLength: 40 } }

export function registerComplianceRoutes(app: FastifyInstance): void {
  app.get('/billing/plan', { config: { console: { permission: ['billing:read'], env: true } } }, async (req) => ({
    success: true, data: await withTenant(req.tenant!, c => planSummary(c, req.tenant!)),
  }))

  app.get('/billing/statement', {
    config: { console: { permission: ['billing:read'], env: true } },
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { month: { type: 'string', maxLength: 7 }, format: { enum: ['json', 'csv', 'pdf'], default: 'json' } } } },
  }, async (req, reply) => {
    const ctx = req.tenant!
    const q = req.query as { month?: string; format: string }
    const { statement, org } = await withTenant(ctx, async c => ({
      statement: await buildStatement(c, ctx, q.month ?? istMonth()),
      org: (await tenantRows(c, ctx, `SELECT id AS org_id, legal_name FROM b2b.organizations WHERE id = $1`, [ctx.orgId]))[0],
    }))
    const name = `statement-${statement.month}-${ctx.environment}`
    if (q.format === 'csv') return reply.type('text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}.csv"`).send(statementCsv(statement))
    if (q.format === 'pdf') return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="${name}.pdf"`).send(statementPdf(statement, String(org?.legal_name ?? '')))
    return { success: true, data: statement }
  })

  app.get('/audit-events', {
    config: { console: { permission: ['audit:read'] } },
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          cursor: { type: 'string', maxLength: 512 }, limit: { type: 'integer', minimum: 1, maximum: 200 }, ...range,
          action: { type: 'string', maxLength: 64 }, actorType: { enum: ['member', 'api_key', 'system', 'platform_operator'] },
        },
      },
    },
  }, async (req) => {
    const s = session(req)
    const q = req.query as { cursor?: string; limit?: number; from?: string; to?: string; action?: string; actorType?: string }
    const limit = pageLimit(q.limit)
    const page = await withTenant(orgLevel(s.orgId), c => listAuditEvents(c, s.orgId, { ...q, limit, order: 'desc' }))
    return { success: true, data: page.items, pagination: { nextCursor: page.nextCursor, limit } }
  })

  /** Recompute the whole hash chain (or the newest N events) and report whether it is intact. */
  app.get('/audit-events/verify', {
    config: { console: { permission: ['audit:read'] } },
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { lastN: { type: 'integer', minimum: 1, maximum: 1_000_000 } } } },
  }, async (req) => {
    const s = session(req)
    const { lastN } = req.query as { lastN?: number }
    return { success: true, data: await withTenant(orgLevel(s.orgId), c => verifyAuditChain(c, s.orgId, { lastN })) }
  })

  app.get('/audit-events/export', {
    config: { console: { permission: ['audit:read'] } },
    schema: { querystring: { type: 'object', additionalProperties: false, properties: range } },
  }, async (req, reply) => {
    const s = session(req)
    const ndjson = await withTenant(orgLevel(s.orgId), c => exportAuditEvents(c, s.orgId, req.query as { from?: string; to?: string }))
    return reply.type('application/x-ndjson').header('Content-Disposition', 'attachment; filename="audit-export.ndjson"').send(ndjson)
  })
}
