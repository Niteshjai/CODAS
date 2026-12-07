import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ApiError } from '../http/errors.js'
import { redis, withRedisDeadline } from '../db/redisSafe.js'
import { listSandboxCustomers, seedSandbox } from '../sandbox/seed.js'
import { PURPOSES } from '../consent/vocabulary.js'
import { successOf } from './schemas.js'

// Sandbox helpers for integrators. Both exist only for sandbox keys.
//   GET  /v1/sandbox/personas  the synthetic personas and demo customers, with their customer and consent ids
//   POST /v1/sandbox/reset     restore every persona to a freshly generated state (consent:write)

function sandboxOnly(req: FastifyRequest): void {
  if (req.tenant!.environment !== 'sandbox') {
    throw new ApiError(403, 'SANDBOX_ONLY', 'This endpoint exists only in the sandbox. Use an am_test_ key.')
  }
}

const RESET_INTERVAL_S = 60

const consentRef = { type: 'object', required: ['purpose', 'consentId'], properties: { purpose: { enum: [...PURPOSES] }, consentId: { type: 'string', format: 'uuid' }, status: { enum: ['active', 'expired', 'revoked'] } } }
const SandboxCustomer = {
  type: 'object', required: ['id', 'label', 'description', 'traits', 'customerId', 'consents'],
  properties: {
    id: { type: 'string' }, label: { type: 'string' }, description: { type: 'string' }, traits: { type: 'array', items: { type: 'string' } },
    customerId: { type: ['string', 'null'], format: 'uuid' }, consents: { type: 'array', items: consentRef },
  },
}
const ResetResult = {
  type: 'object', required: ['asOf', 'seedVersion', 'customers'],
  properties: {
    asOf: { type: 'string', format: 'date' }, seedVersion: { type: 'string' },
    customers: {
      type: 'array',
      items: {
        type: 'object', required: ['personaId', 'customerId', 'consents', 'ingested'],
        properties: {
          personaId: { type: 'string' }, customerId: { type: 'string', format: 'uuid' }, consents: { type: 'array', items: consentRef },
          ingested: { type: ['object', 'null'], properties: { accounts: { type: 'integer' }, transactions: { type: 'integer' }, rejected: { type: 'integer' } } },
        },
      },
    },
  },
}

export function registerSandboxRoutes(app: FastifyInstance): void {
  app.get('/sandbox/personas', {
    schema: {
      operationId: 'listSandboxPersonas', summary: 'Sandbox personas and their ids', tags: ['Sandbox'],
      description: 'Sandbox keys only (403 SANDBOX_ONLY otherwise). The synthetic personas and demo customers, with customer and consent ids to call the data endpoints with.',
      response: { 200: successOf({ type: 'array', items: SandboxCustomer }) },
    },
  }, async (req) => {
    sandboxOnly(req)
    return { success: true, data: await listSandboxCustomers(req.tenant!) }
  })

  app.post('/sandbox/reset', {
    config: { scopes: ['consent:write'] },
    schema: {
      operationId: 'resetSandbox', summary: 'Regenerate the sandbox personas', tags: ['Sandbox'],
      description: 'Sandbox keys only. Regenerates every persona as of today; customer and consent ids stay the same. Once a minute per organisation (429 SANDBOX_RESET_THROTTLED).',
      response: { 200: successOf(ResetResult) },
    },
  }, async (req) => {
    sandboxOnly(req)
    // Seeding regenerates every persona: at most once a minute per org (skipped if Redis is down)
    const first = await withRedisDeadline(() => redis.set(`b2b:sandbox-reset:${req.tenant!.orgId}`, '1', 'EX', RESET_INTERVAL_S, 'NX'))
    if (first === null) {
      throw new ApiError(429, 'SANDBOX_RESET_THROTTLED', `The sandbox can be reset once every ${RESET_INTERVAL_S} seconds`)
    }
    const r = await seedSandbox(req.tenant!.orgId)
    return {
      success: true,
      data: { asOf: r.asOf, seedVersion: r.seedVersion, customers: r.customers.map(c => ({ personaId: c.personaId, customerId: c.customerId, consents: c.consents, ingested: c.ingested ?? null })) },
    }
  })
}
