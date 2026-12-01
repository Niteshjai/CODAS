import type { FastifyInstance, FastifyRequest } from 'fastify'
import { withTenant } from '../tenancy/context.js'
import { createCustomer, getCustomer, listCustomers, type ApiActor } from '../customers/customers.js'
import { getConsent, listConsents, recordConsent, revokeConsent, type Consent, type ConsentInput } from '../consent/consents.js'
import { dispatchDeletion } from '../consent/deletion.js'
import { buildReceipt, receiptPdf } from '../consent/receipt.js'
import { ingestBodySchema, ingestCustomerData, type IngestPayload } from '../ingest/ingest.js'
import { COLLECTED_BY, DATA_SCOPES, PURPOSES, REVOCATION_REASONS } from '../consent/vocabulary.js'
import { pageLimit, paginationQuery } from '../http/pagination.js'
import { Consent as ConsentSchema, Customer, component, consentParams, customerParams, listOf, successOf } from './schemas.js'

// Customers, consents and data push. API key scopes: consent:write manages customers and
// consents (and reads them back), data:write pushes data. Consent-gated reads are in data.ts.

export const actorOf = (req: FastifyRequest): ApiActor => ({ apiKeyId: req.principal!.keyId, requestId: req.id, sourceIp: req.ip ?? null })

const withLinks = (c: Consent) => ({
  ...c,
  links: { receiptPdf: `/v1/consents/${c.id}/receipt`, receiptJson: `/v1/consents/${c.id}/receipt?format=json` },
})

const CustomerCreated = { ...Customer, required: [...Customer.required, 'created'], properties: { ...Customer.properties, created: { type: 'boolean', description: 'false when externalRef matched an existing customer' } } }

const RevokedConsent = {
  ...ConsentSchema,
  required: [...ConsentSchema.required, 'alreadyRevoked', 'deletion'],
  properties: {
    ...ConsentSchema.properties,
    alreadyRevoked: { type: 'boolean' },
    deletion: {
      type: ['object', 'null'], required: ['requestId', 'status'],
      description: 'Deletion of data no other consent covers, queued by this revocation',
      properties: { requestId: { type: 'string', format: 'uuid' }, status: { const: 'queued' } },
    },
  },
}

const codeAndLabel = { type: 'object', required: ['code', 'description'], properties: { code: { type: 'string' }, description: { type: 'string' } } }
const ConsentReceipt = component('ConsentReceipt', {
  type: 'object',
  required: ['receiptVersion', 'consentId', 'customerId', 'organisation', 'processor', 'purpose', 'dataScopes', 'grantedAt', 'expiresAt', 'status',
    'revokedAt', 'revocationReason', 'collectedBy', 'artifactId', 'evidenceRef', 'recordedAt', 'sha256', 'issuedAt'],
  properties: {
    receiptVersion: { const: 1 }, consentId: { type: 'string', format: 'uuid' }, customerId: { type: 'string', format: 'uuid' },
    organisation: { type: 'object', required: ['id', 'name'], properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' } } },
    processor: { type: 'string' }, purpose: codeAndLabel, dataScopes: { type: 'array', items: codeAndLabel },
    grantedAt: { type: 'string', format: 'date-time' }, expiresAt: { type: 'string', format: 'date-time' },
    status: { enum: ['active', 'expired', 'revoked'] },
    revokedAt: { type: ['string', 'null'], format: 'date-time' }, revocationReason: { type: ['string', 'null'] },
    collectedBy: codeAndLabel, artifactId: { type: ['string', 'null'] }, evidenceRef: { type: ['string', 'null'] },
    recordedAt: { type: 'string', format: 'date-time' },
    sha256: { type: 'string', description: 'SHA-256 over every field except issuedAt' },
    issuedAt: { type: 'string', format: 'date-time' },
  },
})

const IngestSummary = component('IngestSummary', {
  type: 'object',
  required: ['batchId', 'consentId', 'storedScopes', 'accounts', 'transactions', 'rejections', 'rejectionsTruncated'],
  properties: {
    batchId: { type: 'string', format: 'uuid' }, consentId: { type: 'string', format: 'uuid' },
    storedScopes: { type: 'array', items: { enum: [...DATA_SCOPES] } },
    accounts: { type: 'object', required: ['received', 'stored', 'rejected'], properties: { received: { type: 'integer' }, stored: { type: 'integer' }, rejected: { type: 'integer' } } },
    transactions: {
      type: 'object', required: ['received', 'stored', 'duplicates', 'rejected'],
      properties: { received: { type: 'integer' }, stored: { type: 'integer' }, duplicates: { type: 'integer' }, rejected: { type: 'integer' } },
    },
    rejections: {
      type: 'array',
      items: { type: 'object', required: ['path', 'code'], properties: { path: { type: 'string' }, code: { type: 'string' }, field: { type: 'string' } } },
    },
    rejectionsTruncated: { type: 'boolean' },
  },
})

const tags = (t: string) => [t]

export function registerCustomerRoutes(app: FastifyInstance): void {
  // ---- customers ---------------------------------------------------------------------------
  app.post('/customers', {
    config: { scopes: ['consent:write'] },
    schema: {
      operationId: 'createCustomer', summary: 'Create a pseudonymous customer', tags: tags('Customers'),
      description: 'Returns an org-scoped customer id. With externalRef (your own customer reference, never a personal identifier) the call is idempotent: the same reference returns the same customer with 200.',
      body: { type: 'object', additionalProperties: false, properties: { externalRef: { type: 'string', maxLength: 200, description: 'Your internal customer reference. Stored only as a keyed hash.' } } },
      response: { 200: successOf(CustomerCreated), 201: successOf(CustomerCreated) },
    },
  }, async (req, reply) => {
    const body = (req.body ?? {}) as { externalRef?: string }
    const { customer, created } = await withTenant(req.tenant!, c => createCustomer(c, req.tenant!, body, actorOf(req)))
    return reply.status(created ? 201 : 200).send({ success: true, data: { ...customer, created } })
  })

  app.get('/customers', {
    config: { scopes: ['consent:write'] },
    schema: {
      operationId: 'listCustomers', summary: 'List customers', tags: tags('Customers'), description: 'Newest first.',
      querystring: { type: 'object', properties: { ...paginationQuery } },
      response: { 200: listOf(Customer) },
    },
  }, async (req) => {
    const q = req.query as { cursor?: string; limit?: number }
    const limit = pageLimit(q.limit)
    const page = await withTenant(req.tenant!, c => listCustomers(c, req.tenant!, { limit, cursor: q.cursor }))
    return { success: true, data: page.items, pagination: { nextCursor: page.nextCursor, limit } }
  })

  app.get('/customers/:customerId', {
    config: { scopes: ['consent:write'] },
    schema: { operationId: 'getCustomer', summary: 'Get a customer', tags: tags('Customers'), params: customerParams, response: { 200: successOf(Customer) } },
  }, async (req) => {
    const { customerId } = req.params as { customerId: string }
    return { success: true, data: await withTenant(req.tenant!, c => getCustomer(c, req.tenant!, customerId)) }
  })

  // ---- consents ----------------------------------------------------------------------------
  app.post('/customers/:customerId/consents', {
    config: { scopes: ['consent:write'] },
    schema: {
      operationId: 'recordConsent', summary: 'Record a consent', tags: tags('Consents'),
      description: 'Record the consent your customer gave you (you hold the evidence). Data endpoints then serve only the purposes and data scopes it covers, until it expires or is revoked.',
      params: customerParams,
      body: {
        type: 'object', additionalProperties: false,
        required: ['purpose', 'dataScopes', 'grantedAt', 'expiresAt', 'collectedBy'],
        properties: {
          purpose: { type: 'string', enum: [...PURPOSES] },
          dataScopes: { type: 'array', minItems: 1, maxItems: DATA_SCOPES.length, items: { type: 'string', enum: [...DATA_SCOPES] } },
          grantedAt: { type: 'string', maxLength: 40, description: 'RFC 3339 with offset; not in the future' },
          expiresAt: { type: 'string', maxLength: 40, description: 'RFC 3339 with offset; at most 3650 days after grantedAt' },
          collectedBy: { type: 'string', enum: [...COLLECTED_BY] },
          evidenceRef: { type: 'string', maxLength: 200, description: 'Your reference to the consent evidence you hold (no personal data)' },
          artifactId: { type: 'string', maxLength: 200, description: 'Your consent artefact id, e.g. the Account Aggregator consent handle; unique' },
        },
      },
      response: { 201: successOf(ConsentSchema) },
    },
  }, async (req, reply) => {
    const { customerId } = req.params as { customerId: string }
    const consent = await withTenant(req.tenant!, c => recordConsent(c, req.tenant!, customerId, req.body as ConsentInput, actorOf(req)))
    return reply.status(201).send({ success: true, data: withLinks(consent) })
  })

  app.get('/customers/:customerId/consents', {
    config: { scopes: ['consent:write'] },
    schema: {
      operationId: 'listConsents', summary: "List a customer's consents", tags: tags('Consents'), description: 'Newest first, all statuses.',
      params: customerParams, querystring: { type: 'object', properties: { ...paginationQuery } },
      response: { 200: listOf(ConsentSchema) },
    },
  }, async (req) => {
    const { customerId } = req.params as { customerId: string }
    const q = req.query as { cursor?: string; limit?: number }
    const limit = pageLimit(q.limit)
    const page = await withTenant(req.tenant!, c => listConsents(c, req.tenant!, customerId, { limit, cursor: q.cursor }))
    return { success: true, data: page.items.map(withLinks), pagination: { nextCursor: page.nextCursor, limit } }
  })

  app.get('/consents/:consentId', {
    config: { scopes: ['consent:write'] },
    schema: { operationId: 'getConsent', summary: 'Get a consent', tags: tags('Consents'), params: consentParams, response: { 200: successOf(ConsentSchema) } },
  }, async (req) => {
    const { consentId } = req.params as { consentId: string }
    return { success: true, data: withLinks(await withTenant(req.tenant!, c => getConsent(c, req.tenant!, consentId))) }
  })

  app.post('/consents/:consentId/revoke', {
    config: { scopes: ['consent:write'] },
    schema: {
      operationId: 'revokeConsent', summary: 'Revoke a consent', tags: tags('Consents'),
      description: 'Access under the consent stops immediately. Data no other valid consent covers is then deleted asynchronously. Revoking twice is harmless.',
      params: consentParams,
      body: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string', enum: [...REVOCATION_REASONS] } } },
      response: { 200: successOf(RevokedConsent) },
    },
  }, async (req) => {
    const { consentId } = req.params as { consentId: string }
    const ctx = req.tenant!
    const r = await withTenant(ctx, c => revokeConsent(c, ctx, consentId, (req.body as { reason?: string } | undefined)?.reason, actorOf(req)))
    // After the commit: access already stopped; the deletion follows asynchronously
    // With a grace period the deletion is not due yet: the periodic sweep dispatches it when it is
    if (r.deletionRequestId && r.deletionDue) await dispatchDeletion(ctx, r.deletionRequestId, req.log)
    return {
      success: true,
      data: {
        ...withLinks(r.consent),
        alreadyRevoked: r.alreadyRevoked,
        deletion: r.deletionRequestId ? { requestId: r.deletionRequestId, status: 'queued' } : null,
      },
    }
  })

  app.get('/consents/:consentId/receipt', {
    config: {
      scopes: ['consent:write'],
      openapiResponses: {
        200: {
          description: 'The receipt: a PDF by default, JSON with ?format=json',
          content: { 'application/pdf': { schema: { type: 'string', contentMediaType: 'application/pdf' } }, 'application/json': { schema: successOf(ConsentReceipt) } },
        },
      },
    },
    schema: {
      operationId: 'getConsentReceipt', summary: 'Download a consent receipt', tags: tags('Consents'),
      params: consentParams,
      querystring: { type: 'object', properties: { format: { type: 'string', enum: ['pdf', 'json'], default: 'pdf' } } },
    },
  }, async (req, reply) => {
    const { consentId } = req.params as { consentId: string }
    const ctx = req.tenant!
    const receipt = await withTenant(ctx, async c => buildReceipt(c, ctx, await getConsent(c, ctx, consentId)))
    if ((req.query as { format?: string }).format === 'json') return { success: true, data: receipt }
    return reply.type('application/pdf')
      .header('Content-Disposition', `attachment; filename="consent-receipt-${receipt.consentId}.pdf"`)
      .header('Cache-Control', 'no-store')
      .send(receiptPdf(receipt))
  })

  // ---- data in -----------------------------------------------------------------------------
  app.post('/customers/:customerId/data', {
    config: { scopes: ['data:write'] },
    schema: {
      operationId: 'pushCustomerData', summary: "Push a customer's financial data", tags: tags('Data in'),
      description: 'assetmap.ingest.v1 format (see the ingest schema guide). Only data inside the named consent is stored; unreadable or out-of-scope items are rejected individually. Account numbers and narrations are never stored.',
      params: customerParams, body: ingestBodySchema,
      response: { 201: successOf(IngestSummary) },
    },
  }, async (req, reply) => {
    const { customerId } = req.params as { customerId: string }
    const summary = await withTenant(req.tenant!, c =>
      ingestCustomerData(c, req.tenant!, customerId, req.body as IngestPayload, actorOf(req), req.rawBody))
    return reply.status(201).send({ success: true, data: summary })
  })
}
