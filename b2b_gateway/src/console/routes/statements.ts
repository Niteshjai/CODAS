import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ApiError } from '../../http/errors.js'
import { pageLimit } from '../../http/pagination.js'
import type { ApiActor } from '../../customers/customers.js'
import { receiveStatement } from '../../statements/service.js'
import type { UploadParts } from '../../statements/multipart.js'
import { listConsoleStatements } from '../../statements/review/list.js'
import { applyStatementOverride, detectorReviewStats, listConsoleRows, readConsoleDetail, readPageImage, recordSignalReview } from '../../statements/review/service.js'
import { CATEGORY_TAXONOMY } from '../../statements/review/taxonomy.js'
import { hasPermission, session } from '../http.js'

// Bank statements in the institution console (ADR 0014 section 15). Same domain functions as /v1 (the upload
// service, the consent-checked reads) with a member actor, so every call enforces the tenant, the customer's
// consent (purpose bank_statement_analysis, scope statements) and the data-access audit. Not in OpenAPI.
// DECISION SUPPORT: the review actions are "Reviewed: benign", "Reviewed: concern" and "Escalated", and overrides
// of a row's classification; nothing here decides anything about a customer.

const uuid = { type: 'string', format: 'uuid' }
const idParam = { type: 'object', required: ['id'], properties: { id: uuid } }
const view = { console: { permission: ['statements:view' as const], env: true } }
const review = { console: { permission: ['statements:review' as const], env: true } }

const actorOf = (req: FastifyRequest): ApiActor => ({ apiKeyId: null, memberId: session(req).memberId, requestId: req.id, sourceIp: req.ip ?? null })

export function registerStatementRoutes(app: FastifyInstance): void {
  app.get('/statements', {
    config: view,
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { cursor: { type: 'string', maxLength: 512 }, limit: { type: 'integer', minimum: 1, maximum: 200 }, customerId: uuid, status: { type: 'string', maxLength: 30 } } } },
  }, async (req) => {
    const q = req.query as { cursor?: string; limit?: number; customerId?: string; status?: string }
    const limit = pageLimit(q.limit)
    const r = await listConsoleStatements(req.tenant!, actorOf(req), { customerId: q.customerId, status: q.status, cursor: q.cursor, limit })
    return { success: true, data: r.items, pagination: { nextCursor: r.nextCursor, limit } }
  })

  // Upload: multipart (file, optional password and application_date), reusing the /v1 upload service. The password
  // is only an argument to the sandboxed unlock during this request: never stored, logged or echoed.
  app.post('/customers/:customerId/statements', {
    config: { console: { permission: ['statements:upload'], env: true, multipart: true } },
    schema: { params: { type: 'object', required: ['customerId'], properties: { customerId: uuid } } },
  }, async (req, reply) => {
    const parts = req.body as UploadParts | undefined
    if (!parts || !Buffer.isBuffer(parts.file)) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the statement as multipart/form-data with a "file" field')
    const { customerId } = req.params as { customerId: string }
    const result = await receiveStatement(req.tenant!, customerId, parts, actorOf(req))
    return reply.status(202).send({ success: true, data: result })
  })

  app.get('/statements/categories', { config: view }, async () => ({ success: true, data: CATEGORY_TAXONOMY }))

  app.get('/statements/review-stats', {
    config: view,
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' } } } },
  }, async (req) => {
    const q = req.query as { from?: string; to?: string }
    return { success: true, data: await detectorReviewStats(req.tenant!, actorOf(req), q) }
  })

  app.get('/statements/:id', { config: view, schema: { params: idParam } }, async (req) => {
    const { id } = req.params as { id: string }
    const { result } = await readConsoleDetail(req.tenant!, id, actorOf(req), { includeNotes: hasPermission(session(req), ['statements:review']) })
    return { success: true, data: result }
  })

  app.get('/statements/:id/rows', {
    config: view,
    schema: { params: idParam, querystring: { type: 'object', additionalProperties: false, properties: { pageNo: { type: 'integer', minimum: 1, maximum: 1000 } } } },
  }, async (req) => {
    const { id } = req.params as { id: string }
    const { pageNo } = req.query as { pageNo?: number }
    const { result } = await listConsoleRows(req.tenant!, id, actorOf(req), { pageNo })
    return { success: true, data: result }
  })

  // The source page. Only members who may review see it; each view is audited as data.accessed with the page number.
  app.get('/statements/:id/pages/:pageNo/image', {
    config: review,
    schema: { params: { type: 'object', required: ['id', 'pageNo'], properties: { id: uuid, pageNo: { type: 'integer', minimum: 1, maximum: 1000 } } } },
  }, async (req, reply) => {
    const { id, pageNo } = req.params as { id: string; pageNo: number }
    const png = await readPageImage(req.tenant!, id, pageNo, actorOf(req))
    return reply.header('Content-Type', 'image/png').header('X-Content-Type-Options', 'nosniff').send(png)
  })

  app.post('/statements/:id/signals/:signalKey/reviews', {
    config: review,
    schema: {
      params: { type: 'object', required: ['id', 'signalKey'], properties: { id: uuid, signalKey: { type: 'string', pattern: '^[0-9a-f]{16,64}$' } } },
      body: { type: 'object', additionalProperties: false, required: ['outcome'], properties: { outcome: { enum: ['reviewed_benign', 'reviewed_concern', 'escalated'] }, note: { type: 'string', maxLength: 2000 } } },
    },
  }, async (req) => {
    const { id, signalKey } = req.params as { id: string; signalKey: string }
    const b = req.body as { outcome: string; note?: string }
    return { success: true, data: await recordSignalReview(req.tenant!, id, actorOf(req), { signalKey, outcome: b.outcome, note: b.note }) }
  })

  // Overrides recompute the analysis, so they change what institutions read: step-up in production, like other sensitive changes.
  app.post('/statements/:id/overrides', {
    config: { console: { permission: ['statements:review'], env: true, stepUp: 'production' } },
    schema: {
      params: idParam,
      body: {
        type: 'object', additionalProperties: false, required: ['transactionId', 'kind'],
        properties: { transactionId: uuid, kind: { enum: ['reclassify', 'non_income', 'confirm_income', 'own_transfer', 'revert'] }, category: { type: 'string', pattern: '^[A-Z][A-Z_]{1,39}$' }, subcategory: { type: 'string', maxLength: 60 }, note: { type: 'string', maxLength: 2000 } },
      },
    },
  }, async (req) => {
    const { id } = req.params as { id: string }
    return { success: true, data: await applyStatementOverride(req.tenant!, id, actorOf(req), req.body as Parameters<typeof applyStatementOverride>[3], req.log) }
  })

}
