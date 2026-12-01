import type { FastifyInstance } from 'fastify'
import { withTenant } from '../tenancy/context.js'
import { pageLimit, paginationQuery } from '../http/pagination.js'
import { EVENT_TYPES } from '../webhooks/events.js'
import {
  createEndpoint, deleteEndpoint, getDelivery, getEndpoint, listDeliveries, listEndpoints, replayDelivery, rotateSecret, sendTestEvent, updateEndpoint,
} from '../webhooks/webhooks.js'
import { actorOf } from './customers.js'
import { component, listOf, successOf } from './schemas.js'

// Webhook management (key scope webhooks:manage): endpoints, secret rotation, test events, the
// delivery log (with the dead-letter list as status=dead) and replay.

const uuid = { type: 'string', format: 'uuid' }
const eventTypes = { type: 'array', minItems: 1, maxItems: EVENT_TYPES.length, items: { enum: [...EVENT_TYPES] } }
const Endpoint = component('WebhookEndpoint', {
  type: 'object', required: ['id', 'url', 'description', 'eventTypes', 'status', 'disabledReason', 'previousSecretValidUntil', 'createdAt', 'updatedAt'],
  properties: {
    id: uuid, url: { type: 'string' }, description: { type: ['string', 'null'] }, eventTypes: { type: 'array', items: { type: 'string' } },
    status: { enum: ['active', 'disabled'] }, disabledReason: { enum: ['manual', 'repeated_failures', null] },
    previousSecretValidUntil: { type: ['string', 'null'], format: 'date-time', description: 'During a rotation, the old secret also signs until then' },
    createdAt: { type: 'string', format: 'date-time' }, updatedAt: { type: 'string', format: 'date-time' },
  },
})
const EndpointWithSecret = {
  ...Endpoint, required: [...Endpoint.required, 'secret'],
  properties: { ...Endpoint.properties, secret: { type: 'string', description: 'Signing secret (whsec_...). Shown only in this response: store it securely.' } },
}
const Delivery = component('WebhookDelivery', {
  type: 'object', required: ['id', 'eventId', 'eventType', 'endpointId', 'status', 'attempts', 'lastAttemptAt', 'lastStatusCode', 'lastErrorCode', 'deliveredAt', 'replayOf', 'createdAt'],
  properties: {
    id: uuid, eventId: uuid, eventType: { type: 'string' }, endpointId: uuid,
    status: { enum: ['pending', 'retrying', 'delivered', 'dead', 'cancelled'], description: 'dead: out of attempts (the dead-letter list); replay it once the endpoint works' },
    attempts: { type: 'integer' }, lastAttemptAt: { type: ['string', 'null'], format: 'date-time' }, lastStatusCode: { type: ['integer', 'null'] },
    lastErrorCode: { type: ['string', 'null'], description: 'HTTP_<status>, TIMEOUT, CONNECTION_ERROR, DNS_ERROR, TLS_ERROR, URL_BLOCKED, ENDPOINT_DISABLED, ...' },
    deliveredAt: { type: ['string', 'null'], format: 'date-time' }, replayOf: { type: ['string', 'null'], format: 'uuid' }, createdAt: { type: 'string', format: 'date-time' },
  },
})
const DeliveryDetail = {
  ...Delivery, required: [...Delivery.required, 'payload', 'attemptLog'],
  properties: {
    ...Delivery.properties,
    payload: { type: 'object', additionalProperties: true, description: 'The event data sent' },
    attemptLog: {
      type: 'array',
      items: {
        type: 'object', required: ['attempt', 'attemptedAt', 'statusCode', 'errorCode', 'durationMs'],
        properties: { attempt: { type: 'integer' }, attemptedAt: { type: 'string', format: 'date-time' }, statusCode: { type: ['integer', 'null'] }, errorCode: { type: ['string', 'null'] }, durationMs: { type: ['integer', 'null'] } },
      },
    },
  },
}

const webhookParams = { type: 'object', required: ['webhookId'], properties: { webhookId: { type: 'string', maxLength: 64 } } }
const deliveryParams = { type: 'object', required: ['deliveryId'], properties: { deliveryId: { type: 'string', maxLength: 64 } } }
const cfg = { scopes: ['webhooks:manage' as const] }
const tags = ['Webhooks']

export function registerWebhookRoutes(app: FastifyInstance): void {
  app.post('/webhooks', {
    config: cfg,
    schema: {
      operationId: 'createWebhook', summary: 'Register a webhook endpoint', tags,
      description: `HTTPS only, public addresses only, at most 10 per environment. Events: ${EVENT_TYPES.join(', ')}. The signing secret is returned once.`,
      body: {
        type: 'object', additionalProperties: false, required: ['url', 'eventTypes'],
        properties: { url: { type: 'string', maxLength: 2048 }, eventTypes, description: { type: 'string', maxLength: 200 } },
      },
      response: { 201: successOf(EndpointWithSecret) },
    },
  }, async (req, reply) => {
    const ep = await withTenant(req.tenant!, c => createEndpoint(c, req.tenant!, req.body as { url: string; eventTypes: string[]; description?: string }, actorOf(req)))
    return reply.status(201).send({ success: true, data: ep })
  })

  app.get('/webhooks', {
    config: cfg, schema: { operationId: 'listWebhooks', summary: 'List webhook endpoints', tags, response: { 200: successOf({ type: 'array', items: Endpoint }) } },
  }, async (req) => ({ success: true, data: await withTenant(req.tenant!, c => listEndpoints(c, req.tenant!)) }))

  app.get('/webhooks/:webhookId', {
    config: cfg, schema: { operationId: 'getWebhook', summary: 'Get a webhook endpoint', tags, params: webhookParams, response: { 200: successOf(Endpoint) } },
  }, async (req) => ({ success: true, data: await withTenant(req.tenant!, c => getEndpoint(c, req.tenant!, (req.params as { webhookId: string }).webhookId)) }))

  app.patch('/webhooks/:webhookId', {
    config: cfg,
    schema: {
      operationId: 'updateWebhook', summary: 'Update or enable/disable a webhook endpoint', tags,
      description: 'Re-enabling an endpoint that was disabled for repeated failures resets its failure count.',
      params: webhookParams,
      body: {
        type: 'object', additionalProperties: false, minProperties: 1,
        properties: { url: { type: 'string', maxLength: 2048 }, eventTypes, description: { type: ['string', 'null'], maxLength: 200 }, status: { enum: ['active', 'disabled'] } },
      },
      response: { 200: successOf(Endpoint) },
    },
  }, async (req) => ({
    success: true,
    data: await withTenant(req.tenant!, c => updateEndpoint(c, req.tenant!, (req.params as { webhookId: string }).webhookId, req.body as Record<string, never>, actorOf(req))),
  }))

  app.delete('/webhooks/:webhookId', {
    config: cfg,
    schema: {
      operationId: 'deleteWebhook', summary: 'Delete a webhook endpoint', tags, description: 'Pending deliveries to it are cancelled.', params: webhookParams,
      response: { 200: successOf({ type: 'object', required: ['id', 'deleted'], properties: { id: uuid, deleted: { const: true } } }) },
    },
  }, async (req) => {
    const { webhookId } = req.params as { webhookId: string }
    await withTenant(req.tenant!, c => deleteEndpoint(c, req.tenant!, webhookId, actorOf(req)))
    return { success: true, data: { id: webhookId, deleted: true } }
  })

  app.post('/webhooks/:webhookId/rotate-secret', {
    config: cfg,
    schema: {
      operationId: 'rotateWebhookSecret', summary: 'Rotate the signing secret', tags,
      description: 'Returns the new secret once. The old one keeps signing alongside it for overlapHours (0-72, default 24).',
      params: webhookParams,
      body: { type: 'object', additionalProperties: false, properties: { overlapHours: { type: 'integer', minimum: 0, maximum: 72 } } },
      response: { 200: successOf(EndpointWithSecret) },
    },
  }, async (req) => ({
    success: true,
    data: await withTenant(req.tenant!, c => rotateSecret(c, req.tenant!, (req.params as { webhookId: string }).webhookId, (req.body as { overlapHours?: number } | undefined)?.overlapHours, actorOf(req))),
  }))

  app.post('/webhooks/:webhookId/test', {
    config: cfg,
    schema: {
      operationId: 'sendWebhookTest', summary: 'Send a test event', tags, description: 'Queues a webhook.test event to this endpoint only; follow it in the delivery log.',
      params: webhookParams,
      response: { 202: successOf({ type: 'object', required: ['eventId', 'deliveryId'], properties: { eventId: uuid, deliveryId: uuid } }) },
    },
  }, async (req, reply) => {
    const r = await withTenant(req.tenant!, c => sendTestEvent(c, req.tenant!, (req.params as { webhookId: string }).webhookId, actorOf(req)))
    return reply.status(202).send({ success: true, data: r })
  })

  app.get('/webhook-deliveries', {
    config: cfg,
    schema: {
      operationId: 'listWebhookDeliveries', summary: 'Delivery log', tags, description: 'Newest first. status=dead lists the dead-letter deliveries.',
      querystring: {
        type: 'object',
        properties: { ...paginationQuery, endpointId: { type: 'string', maxLength: 64 }, status: { enum: ['pending', 'retrying', 'delivered', 'dead', 'cancelled'] } },
      },
      response: { 200: listOf(Delivery) },
    },
  }, async (req) => {
    const q = req.query as { cursor?: string; limit?: number; endpointId?: string; status?: string }
    const limit = pageLimit(q.limit)
    const page = await withTenant(req.tenant!, c => listDeliveries(c, req.tenant!, { endpointId: q.endpointId, status: q.status, limit, cursor: q.cursor }))
    return { success: true, data: page.items, pagination: { nextCursor: page.nextCursor, limit } }
  })

  app.get('/webhook-deliveries/:deliveryId', {
    config: cfg, schema: { operationId: 'getWebhookDelivery', summary: 'A delivery, with its payload and every attempt', tags, params: deliveryParams, response: { 200: successOf(DeliveryDetail) } },
  }, async (req) => ({ success: true, data: await withTenant(req.tenant!, c => getDelivery(c, req.tenant!, (req.params as { deliveryId: string }).deliveryId)) }))

  app.post('/webhook-deliveries/:deliveryId/replay', {
    config: cfg,
    schema: {
      operationId: 'replayWebhookDelivery', summary: 'Replay a delivery', tags, description: 'Sends the same event again to the same endpoint as a new delivery (any status, including dead).',
      params: deliveryParams, response: { 202: successOf(Delivery) },
    },
  }, async (req, reply) => {
    const d = await withTenant(req.tenant!, c => replayDelivery(c, req.tenant!, (req.params as { deliveryId: string }).deliveryId, actorOf(req)))
    return reply.status(202).send({ success: true, data: d })
  })
}
