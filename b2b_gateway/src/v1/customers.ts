import type { FastifyInstance, FastifyRequest } from 'fastify'
import { withTenant, tenantRows } from '../tenancy/context.js'
import { createCustomer, getCustomer, type ApiActor } from '../customers/customers.js'
import { getConsent, listConsents, recordConsent, revokeConsent, type Consent, type ConsentInput } from '../consent/consents.js'
import { auditDataAccess, requireConsent } from '../consent/enforcement.js'
import { dispatchDeletion } from '../consent/deletion.js'
import { buildReceipt, receiptPdf } from '../consent/receipt.js'
import { ingestBodySchema, ingestCustomerData, type IngestPayload } from '../ingest/ingest.js'
import { ASSET_TYPES, COLLECTED_BY, DATA_SCOPES, PURPOSES, REVOCATION_REASONS, type HoldingScope } from '../consent/vocabulary.js'

// Phase 3 routes: pseudonymous customers, consent records, data push, and the first
// consent-gated read (holdings). Phase 5 adds the remaining reads, pagination and OpenAPI.
//
// API key scopes: consent:write manages customers and consents (and reads them back),
// data:write pushes data, assets:read reads holdings.

const actorOf = (req: FastifyRequest): ApiActor => ({ apiKeyId: req.principal!.keyId, requestId: req.id, sourceIp: req.ip ?? null })

const withLinks = (c: Consent) => ({
  ...c,
  links: { receiptPdf: `/v1/consents/${c.id}/receipt`, receiptJson: `/v1/consents/${c.id}/receipt?format=json` },
})

const customerParams = { type: 'object', required: ['customerId'], properties: { customerId: { type: 'string', maxLength: 64 } } } as const
const consentParams = { type: 'object', required: ['consentId'], properties: { consentId: { type: 'string', maxLength: 64 } } } as const
const HOLDING_SCOPES = Object.keys(ASSET_TYPES) as HoldingScope[]

export function registerCustomerRoutes(app: FastifyInstance): void {
  // ---- customers ---------------------------------------------------------------------------
  app.post('/customers', {
    config: { scopes: ['consent:write'] },
    schema: { body: { type: 'object', additionalProperties: false, properties: { externalRef: { type: 'string', maxLength: 200 } } } },
  }, async (req, reply) => {
    const body = (req.body ?? {}) as { externalRef?: string }
    const { customer, created } = await withTenant(req.tenant!, c => createCustomer(c, req.tenant!, body, actorOf(req)))
    return reply.status(created ? 201 : 200).send({ success: true, data: { ...customer, created } })
  })

  app.get('/customers/:customerId', { config: { scopes: ['consent:write'] }, schema: { params: customerParams } }, async (req) => {
    const { customerId } = req.params as { customerId: string }
    return { success: true, data: await withTenant(req.tenant!, c => getCustomer(c, req.tenant!, customerId)) }
  })

  // ---- consents ----------------------------------------------------------------------------
  app.post('/customers/:customerId/consents', {
    config: { scopes: ['consent:write'] },
    schema: {
      params: customerParams,
      body: {
        type: 'object', additionalProperties: false,
        required: ['purpose', 'dataScopes', 'grantedAt', 'expiresAt', 'collectedBy'],
        properties: {
          purpose: { type: 'string', enum: [...PURPOSES] },
          dataScopes: { type: 'array', minItems: 1, maxItems: DATA_SCOPES.length, items: { type: 'string', enum: [...DATA_SCOPES] } },
          grantedAt: { type: 'string', maxLength: 40 },
          expiresAt: { type: 'string', maxLength: 40 },
          collectedBy: { type: 'string', enum: [...COLLECTED_BY] },
          evidenceRef: { type: 'string', maxLength: 200 },
          artifactId: { type: 'string', maxLength: 200 },
        },
      },
    },
  }, async (req, reply) => {
    const { customerId } = req.params as { customerId: string }
    const consent = await withTenant(req.tenant!, c => recordConsent(c, req.tenant!, customerId, req.body as ConsentInput, actorOf(req)))
    return reply.status(201).send({ success: true, data: withLinks(consent) })
  })

  app.get('/customers/:customerId/consents', { config: { scopes: ['consent:write'] }, schema: { params: customerParams } }, async (req) => {
    const { customerId } = req.params as { customerId: string }
    const consents = await withTenant(req.tenant!, c => listConsents(c, req.tenant!, customerId))
    return { success: true, data: consents.map(withLinks) }
  })

  app.get('/consents/:consentId', { config: { scopes: ['consent:write'] }, schema: { params: consentParams } }, async (req) => {
    const { consentId } = req.params as { consentId: string }
    return { success: true, data: withLinks(await withTenant(req.tenant!, c => getConsent(c, req.tenant!, consentId))) }
  })

  app.post('/consents/:consentId/revoke', {
    config: { scopes: ['consent:write'] },
    schema: {
      params: consentParams,
      body: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string', enum: [...REVOCATION_REASONS] } } },
    },
  }, async (req) => {
    const { consentId } = req.params as { consentId: string }
    const ctx = req.tenant!
    const r = await withTenant(ctx, c => revokeConsent(c, ctx, consentId, (req.body as { reason?: string } | undefined)?.reason, actorOf(req)))
    // After the commit: access already stopped; the deletion follows asynchronously
    if (r.deletionRequestId) await dispatchDeletion(ctx, r.deletionRequestId, req.log)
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
    config: { scopes: ['consent:write'] },
    schema: {
      params: consentParams,
      querystring: { type: 'object', properties: { format: { type: 'string', enum: ['pdf', 'json'] } } },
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
    schema: { params: customerParams, body: ingestBodySchema },
  }, async (req, reply) => {
    const { customerId } = req.params as { customerId: string }
    const summary = await withTenant(req.tenant!, c =>
      ingestCustomerData(c, req.tenant!, customerId, req.body as IngestPayload, actorOf(req), req.rawBody))
    return reply.status(201).send({ success: true, data: summary })
  })

  // ---- first consent-gated read --------------------------------------------------------------
  app.get('/customers/:customerId/assets', {
    config: { scopes: ['assets:read'] },
    schema: {
      params: customerParams,
      querystring: {
        type: 'object', required: ['purpose'],
        properties: { purpose: { type: 'string', enum: [...PURPOSES] }, consentId: { type: 'string', maxLength: 64 } },
      },
    },
  }, async (req) => {
    const { customerId } = req.params as { customerId: string }
    const { purpose, consentId } = req.query as { purpose: string; consentId?: string }
    const ctx = req.tenant!
    return withTenant(ctx, async c => {
      const grant = await requireConsent(c, ctx, customerId, { purpose, scopes: HOLDING_SCOPES, consentId })
      const rows = await tenantRows(c, ctx, `
        SELECT id, org_id, environment, data_scope, asset_type, institution_name, masked_ref, holding, nominee_status,
               current_value, value_source, valued_at::text AS valued_at, attributes, source, updated_at
          FROM b2b.customer_accounts
         WHERE customer_id = $1 AND org_id = $2 AND environment = $3 AND data_scope = ANY($4::text[])
         ORDER BY data_scope, asset_type, id
         LIMIT 1000`, [customerId, ctx.orgId, ctx.environment, grant.allowedScopes])
      await auditDataAccess(c, ctx, grant, actorOf(req), { endpoint: 'GET /v1/customers/{id}/assets' })
      const lastUpdated = rows.reduce<string | null>((m, r) => {
        const t = new Date(r.updated_at as string).toISOString()
        return !m || t > m ? t : m
      }, null)
      return {
        success: true,
        data: {
          customerId,
          consent: { id: grant.consent.id, purpose: grant.consent.purpose, expiresAt: grant.consent.expiresAt },
          scopes: { included: grant.allowedScopes, omitted: grant.omittedScopes },
          holdings: rows.map(r => ({
            id: r.id,
            category: r.data_scope,
            type: r.asset_type,
            institution: r.institution_name,
            maskedRef: r.masked_ref,
            holding: r.holding,
            nominee: r.nominee_status,
            value: r.current_value === null ? null : {
              amount: Number(r.current_value), currency: 'INR', source: r.value_source,
              asOf: (r.valued_at as string | null) ?? null,
            },
            details: r.attributes,
            dataSource: r.source,
          })),
          dataFreshness: { lastUpdatedAt: lastUpdated },
        },
      }
    })
  })
}
