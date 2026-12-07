import type { FastifyInstance, FastifyRequest } from 'fastify'
import { withTenant } from '../../tenancy/context.js'
import { createApiKey, listApiKeys, revokeApiKey, rotateApiKey, MAX_EXPIRY_DAYS, MAX_OVERLAP_HOURS } from '../../auth/apiKeys.js'
import { SCOPES } from '../../auth/apiKeyFormat.js'
import { EVENT_DESCRIPTIONS, EVENT_TYPES } from '../../webhooks/events.js'
import {
  createEndpoint, deleteEndpoint, getDelivery, listDeliveries, listEndpoints, replayDelivery, rotateSecret, sendTestEvent, updateEndpoint,
} from '../../webhooks/webhooks.js'
import { pageLimit } from '../../http/pagination.js'
import type { ApiActor } from '../../customers/customers.js'
import { session } from '../http.js'

// API keys and webhooks, for the environment chosen in the console. Same functions (and audit
// events) as /v1, with the member as the actor.

const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } }
const keys = { permission: ['keys:manage' as const], env: true }
const hooks = { permission: ['webhooks:manage' as const], env: true }
const memberActor = (req: FastifyRequest) => ({ type: 'member' as const, id: session(req).memberId, requestId: req.id, sourceIp: req.ip ?? null })
const apiActor = (req: FastifyRequest): ApiActor => ({ apiKeyId: null, memberId: session(req).memberId, requestId: req.id, sourceIp: req.ip ?? null })
const id = (req: FastifyRequest) => (req.params as { id: string }).id

export function registerIntegrationRoutes(app: FastifyInstance): void {
  // ── API keys
  app.get('/keys', { config: { console: keys } }, async (req) => ({
    success: true, data: { keys: await listApiKeys(req.tenant!), availableScopes: SCOPES },
  }))

  app.post('/keys', {
    config: { console: { ...keys, stepUp: 'production' } },
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['name', 'scopes'],
        properties: {
          name: { type: 'string', maxLength: 100 }, scopes: { type: 'array', maxItems: SCOPES.length, items: { enum: [...SCOPES] } },
          ipAllowlist: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 64 } }, signingRequired: { type: 'boolean' },
          expiresInDays: { type: 'integer', minimum: 1, maximum: MAX_EXPIRY_DAYS },
        },
      },
    },
  }, async (req, reply) => reply.status(201).send({ success: true, data: await createApiKey(req.tenant!, req.body as never, memberActor(req)) }))

  app.post('/keys/:id/rotate', {
    config: { console: { ...keys, stepUp: 'production' } },
    schema: { params: idParam, body: { type: ['object', 'null'], additionalProperties: false, properties: { overlapHours: { type: 'integer', minimum: 0, maximum: MAX_OVERLAP_HOURS } } } },
  }, async (req) => ({
    success: true, data: await rotateApiKey(req.tenant!, id(req), { overlapHours: (req.body as { overlapHours?: number } | null)?.overlapHours }, memberActor(req)),
  }))

  app.post('/keys/:id/revoke', {
    config: { console: keys },
    schema: { params: idParam, body: { type: ['object', 'null'], additionalProperties: false, properties: { reason: { type: 'string', maxLength: 200 } } } },
  }, async (req) => {
    await revokeApiKey(req.tenant!, id(req), (req.body as { reason?: string } | null)?.reason, memberActor(req))
    return { success: true, data: { id: id(req), revoked: true } }
  })

  // ── Webhooks
  app.get('/webhooks', { config: { console: hooks } }, async (req) => ({
    success: true,
    data: {
      endpoints: await withTenant(req.tenant!, c => listEndpoints(c, req.tenant!)),
      eventTypes: EVENT_TYPES.map(t => ({ type: t, description: EVENT_DESCRIPTIONS[t] })),
    },
  }))

  const eventTypes = { type: 'array', minItems: 1, maxItems: EVENT_TYPES.length, items: { enum: [...EVENT_TYPES] } }
  app.post('/webhooks', {
    config: { console: { ...hooks, stepUp: 'production' } },
    schema: { body: { type: 'object', additionalProperties: false, required: ['url', 'eventTypes'], properties: { url: { type: 'string', maxLength: 2048 }, eventTypes, description: { type: 'string', maxLength: 200 } } } },
  }, async (req, reply) => reply.status(201).send({
    success: true, data: await withTenant(req.tenant!, c => createEndpoint(c, req.tenant!, req.body as never, apiActor(req))),
  }))

  app.patch('/webhooks/:id', {
    config: { console: { ...hooks, stepUp: 'production' } },
    schema: {
      params: idParam,
      body: { type: 'object', additionalProperties: false, minProperties: 1, properties: { url: { type: 'string', maxLength: 2048 }, eventTypes, description: { type: ['string', 'null'], maxLength: 200 }, status: { enum: ['active', 'disabled'] } } },
    },
  }, async (req) => ({ success: true, data: await withTenant(req.tenant!, c => updateEndpoint(c, req.tenant!, id(req), req.body as never, apiActor(req))) }))

  app.delete('/webhooks/:id', { config: { console: hooks }, schema: { params: idParam } }, async (req) => {
    await withTenant(req.tenant!, c => deleteEndpoint(c, req.tenant!, id(req), apiActor(req)))
    return { success: true, data: { id: id(req), deleted: true } }
  })

  app.post('/webhooks/:id/rotate-secret', {
    config: { console: { ...hooks, stepUp: 'always' } },
    schema: { params: idParam, body: { type: ['object', 'null'], additionalProperties: false, properties: { overlapHours: { type: 'integer', minimum: 0, maximum: 72 } } } },
  }, async (req) => ({
    success: true, data: await withTenant(req.tenant!, c => rotateSecret(c, req.tenant!, id(req), (req.body as { overlapHours?: number } | null)?.overlapHours, apiActor(req))),
  }))

  app.post('/webhooks/:id/test', { config: { console: hooks }, schema: { params: idParam } }, async (req, reply) => reply.status(202).send({
    success: true, data: await withTenant(req.tenant!, c => sendTestEvent(c, req.tenant!, id(req), apiActor(req))),
  }))

  app.get('/webhook-deliveries', {
    config: { console: hooks },
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: { cursor: { type: 'string', maxLength: 512 }, limit: { type: 'integer', minimum: 1, maximum: 200 }, endpointId: { type: 'string', format: 'uuid' }, status: { enum: ['pending', 'retrying', 'delivered', 'dead', 'cancelled'] } },
      },
    },
  }, async (req) => {
    const q = req.query as { cursor?: string; limit?: number; endpointId?: string; status?: string }
    const limit = pageLimit(q.limit)
    const page = await withTenant(req.tenant!, c => listDeliveries(c, req.tenant!, { endpointId: q.endpointId, status: q.status, limit, cursor: q.cursor }))
    return { success: true, data: page.items, pagination: { nextCursor: page.nextCursor, limit } }
  })

  app.get('/webhook-deliveries/:id', { config: { console: hooks }, schema: { params: idParam } }, async (req) => ({
    success: true, data: await withTenant(req.tenant!, c => getDelivery(c, req.tenant!, id(req))),
  }))

  app.post('/webhook-deliveries/:id/replay', { config: { console: hooks }, schema: { params: idParam } }, async (req, reply) => reply.status(202).send({
    success: true, data: await withTenant(req.tenant!, c => replayDelivery(c, req.tenant!, id(req), apiActor(req))),
  }))
}
