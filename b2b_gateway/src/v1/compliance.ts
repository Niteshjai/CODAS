import type { FastifyInstance } from 'fastify'
import { withTenant, tenantRows } from '../tenancy/context.js'
import { pageLimit, paginationQuery } from '../http/pagination.js'
import { ERASURE_REASONS, eraseCustomer, erasureCertificatePdf, getErasureCertificate } from '../privacy/erasure.js'
import { getRetentionPolicy } from '../privacy/retention.js'
import { exportAuditEvents, listAuditEvents } from '../audit/export.js'
import { actorOf } from './customers.js'
import { component, customerParams, listOf, successOf } from './schemas.js'

// Erasure with certificates, auditor access to the audit log, and the retention policy.

const uuid = { type: 'string', format: 'uuid' }
const counts = { type: 'object', additionalProperties: { type: 'integer' } }
const Certificate = component('ErasureCertificate', {
  type: 'object',
  required: ['certificateVersion', 'certificateId', 'organisationId', 'environment', 'customerId', 'reason', 'processor', 'requestedAt', 'completedAt', 'actions', 'verification', 'retained', 'sha256', 'auditEvent'],
  properties: {
    certificateVersion: { const: 1 }, certificateId: uuid, organisationId: uuid, environment: { enum: ['sandbox', 'production'] }, customerId: uuid,
    reason: { enum: [...ERASURE_REASONS] }, processor: { type: 'string' },
    requestedAt: { type: 'string', format: 'date-time' }, completedAt: { type: 'string', format: 'date-time' },
    actions: { ...counts, description: 'What was deleted, revoked or withdrawn, with counts' },
    verification: {
      type: 'object', required: ['passed', 'checks'],
      properties: { passed: { type: 'boolean' }, checks: { type: 'array', items: { type: 'object', required: ['check', 'remaining'], properties: { check: { type: 'string' }, remaining: { type: 'integer' } } } } },
    },
    retained: { type: 'array', items: { type: 'object', required: ['record', 'reason'], properties: { record: { type: 'string' }, reason: { type: 'string' } } } },
    sha256: { type: 'string', description: 'SHA-256 of the canonical JSON of the certificate without sha256 and auditEvent' },
    auditEvent: { type: 'object', required: ['seq', 'hash'], description: 'Where the certificate hash is recorded in the hash-chained audit log', properties: { seq: { type: 'integer' }, hash: { type: 'string' } } },
  },
})
const AuditEvent = component('AuditEvent', {
  type: 'object',
  required: ['seq', 'occurredAt', 'environment', 'actorType', 'actorId', 'action', 'resourceType', 'resourceId', 'consentId', 'apiKeyId', 'requestId', 'sourceIp', 'metadata', 'prevHash', 'hash'],
  properties: {
    seq: { type: 'integer' }, occurredAt: { type: 'string', format: 'date-time' }, environment: { enum: ['sandbox', 'production', null] },
    actorType: { type: 'string' }, actorId: { type: ['string', 'null'] }, action: { type: 'string' }, resourceType: { type: ['string', 'null'] },
    resourceId: { type: ['string', 'null'] }, consentId: { type: ['string', 'null'] }, apiKeyId: { type: ['string', 'null'] },
    requestId: { type: ['string', 'null'] }, sourceIp: { type: ['string', 'null'] }, metadata: { type: 'object', additionalProperties: true },
    prevHash: { type: 'string' }, hash: { type: 'string' },
  },
})
const RetentionPolicy = component('RetentionPolicy', {
  type: 'object', required: ['postConsentGraceDays', 'onConsentEnd', 'resultRetentionDays', 'webhookLogRetentionDays', 'isDefault', 'updatedAt'],
  properties: {
    postConsentGraceDays: { type: 'integer' }, onConsentEnd: { enum: ['delete', 'anonymise'] }, resultRetentionDays: { type: 'integer' },
    webhookLogRetentionDays: { type: 'integer' }, isDefault: { type: 'boolean' }, updatedAt: { type: ['string', 'null'], format: 'date-time' },
  },
})
const range = {
  from: { type: 'string', maxLength: 40, description: 'ISO 8601; events at or after' },
  to: { type: 'string', maxLength: 40, description: 'ISO 8601; events before' },
}

export function registerComplianceRoutes(app: FastifyInstance): void {
  app.post('/customers/:customerId/erasure', {
    config: { scopes: ['consent:write'] },
    schema: {
      operationId: 'eraseCustomer', summary: 'Erase a customer (right to erasure)', tags: ['Privacy'],
      description: 'Synchronous and verified: revokes the customer\'s consents, deletes their data and derived results, then checks nothing remains; if anything does, nothing is changed. Returns the certificate of erasure. A second call returns 409 CUSTOMER_ALREADY_ERASED with the certificate id.',
      params: customerParams,
      body: { type: 'object', additionalProperties: false, required: ['reason'], properties: { reason: { enum: [...ERASURE_REASONS] } } },
      response: { 200: successOf(Certificate) },
    },
  }, async (req) => {
    const { customerId } = req.params as { customerId: string }
    const cert = await withTenant(req.tenant!, c => eraseCustomer(c, req.tenant!, customerId, (req.body as { reason: string }).reason, actorOf(req)))
    return { success: true, data: cert }
  })

  app.get('/erasure-certificates/:certificateId', {
    config: {
      scopes: ['consent:write'],
      openapiResponses: {
        200: {
          description: 'The certificate: JSON by default, PDF with ?format=pdf',
          content: { 'application/json': { schema: successOf(Certificate) }, 'application/pdf': { schema: { type: 'string', contentMediaType: 'application/pdf' } } },
        },
      },
    },
    schema: {
      operationId: 'getErasureCertificate', summary: 'Get a certificate of erasure', tags: ['Privacy'],
      params: { type: 'object', required: ['certificateId'], properties: { certificateId: { type: 'string', maxLength: 64 } } },
      querystring: { type: 'object', properties: { format: { enum: ['json', 'pdf'], default: 'json' } } },
    },
  }, async (req, reply) => {
    const ctx = req.tenant!
    const { cert, org } = await withTenant(ctx, async c => ({
      cert: await getErasureCertificate(c, ctx, (req.params as { certificateId: string }).certificateId),
      org: (await tenantRows(c, ctx, `SELECT id AS org_id, legal_name FROM b2b.organizations WHERE id = $1`, [ctx.orgId]))[0],
    }))
    if ((req.query as { format?: string }).format === 'pdf') {
      return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="erasure-certificate-${cert.certificateId}.pdf"`)
        .header('Cache-Control', 'no-store').send(erasureCertificatePdf(cert, String(org?.legal_name ?? '')))
    }
    return reply.send({ success: true, data: cert })
  })

  app.get('/audit-events', {
    config: { scopes: ['audit:read'] },
    schema: {
      operationId: 'listAuditEvents', summary: 'Audit log', tags: ['Audit'],
      description: 'The organisation\'s hash-chained audit log, oldest first: who did what, when, under which consent and key. One chain covers both environments; each event names its environment.',
      querystring: { type: 'object', properties: { ...paginationQuery, ...range, action: { type: 'string', maxLength: 64 } } },
      response: { 200: listOf(AuditEvent) },
    },
  }, async (req) => {
    const q = req.query as { cursor?: string; limit?: number; from?: string; to?: string; action?: string }
    const limit = pageLimit(q.limit)
    const page = await withTenant(req.tenant!, c => listAuditEvents(c, req.tenant!.orgId, { from: q.from, to: q.to, action: q.action, cursor: q.cursor, limit }))
    return { success: true, data: page.items, pagination: { nextCursor: page.nextCursor, limit } }
  })

  app.get('/audit-events/export', {
    config: {
      scopes: ['audit:read'],
      openapiResponses: {
        200: { description: 'NDJSON: one {"type":"event",...} per line, then a {"type":"summary",...} line with the chain verification of the range', content: { 'application/x-ndjson': { schema: { type: 'string' } } } },
      },
    },
    schema: {
      operationId: 'exportAuditEvents', summary: 'Export the audit log for an auditor', tags: ['Audit'],
      description: 'Up to 50,000 events (413 EXPORT_TOO_LARGE beyond; narrow the range). The summary line reports whether the hash chain verifies over the range, and the current chain head.',
      querystring: { type: 'object', properties: { ...range } },
    },
  }, async (req, reply) => {
    const ndjson = await withTenant(req.tenant!, c => exportAuditEvents(c, req.tenant!.orgId, req.query as { from?: string; to?: string }))
    return reply.type('application/x-ndjson').header('Content-Disposition', 'attachment; filename="audit-export.ndjson"').header('Cache-Control', 'no-store').send(ndjson)
  })

  app.get('/retention-policy', {
    schema: {
      operationId: 'getRetentionPolicy', summary: 'Retention policy for this environment', tags: ['Privacy'],
      description: 'How long data is kept after consent ends and what happens to it, how long results and webhook logs are kept. Set by AssetMap on the organisation\'s instruction. Any scope.',
      response: { 200: successOf(RetentionPolicy) },
    },
  }, async (req) => ({ success: true, data: await withTenant(req.tenant!, c => getRetentionPolicy(c, req.tenant!)) }))
}
