import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { decryptField, encryptField } from '../crypto/fieldCrypto.js'
import { tenantContext, tenantRows, type TenantContext } from '../tenancy/context.js'
import { auditActor, isUuid, type ApiActor } from '../customers/customers.js'
import { decodeCursor, toPage, type Page } from '../http/pagination.js'
import { registerProcessor } from '../packs/jobs.js'
import { API_VERSION } from '../v1/openapi.js'
import { createDeliveries, emitEvent, EVENT_TYPES, TEST_EVENT_TYPE } from './events.js'
import { generateWebhookSecret, signatureHeader } from './signing.js'
import { webhookTransport } from './transport.js'

// Webhook endpoints, delivery, delivery log, dead letters and replay (migration 051).

export const MAX_ENDPOINTS = 10
export const AUTO_DISABLE_AFTER_DEAD = 10
const MAX_ROTATION_OVERLAP_H = 72
const secretAad = (ctx: TenantContext, id: string) => `webhook_endpoints.secret:${ctx.orgId}:${ctx.environment}:${id}`

export interface Endpoint {
  id: string; url: string; description: string | null; eventTypes: string[]; status: 'active' | 'disabled'
  disabledReason: string | null; previousSecretValidUntil: string | null; createdAt: string; updatedAt: string
}
const toEndpoint = (r: Record<string, any>): Endpoint => ({
  id: r.id, url: r.url, description: r.description ?? null, eventTypes: r.event_types, status: r.status, disabledReason: r.disabled_reason ?? null,
  previousSecretValidUntil: r.previous_secret_expires_at && new Date(r.previous_secret_expires_at) > new Date() ? new Date(r.previous_secret_expires_at).toISOString() : null,
  createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
})

const invalid = (field: string, message: string) => new ApiError(400, 'VALIDATION_ERROR', message, { fields: [{ field, rule: 'invalid' }] })

async function checkUrl(url: string): Promise<string> {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw invalid('url', 'url must be an absolute https URL') }
  if (parsed.protocol !== 'https:') throw invalid('url', 'url must use https')
  if (parsed.username || parsed.password) throw invalid('url', 'url must not contain credentials; authenticate requests with the signature')
  try {
    await webhookTransport().validateUrl(parsed.toString())
  } catch {
    throw new ApiError(400, 'WEBHOOK_URL_NOT_ALLOWED', 'The URL must resolve to a public internet address')
  }
  return parsed.toString()
}

function checkEventTypes(types: unknown): string[] {
  const list = [...new Set(Array.isArray(types) ? types : [])]
  if (!list.length || !list.every(t => (EVENT_TYPES as readonly string[]).includes(t as string))) {
    throw invalid('eventTypes', `eventTypes must be a non-empty list of ${EVENT_TYPES.join(', ')}`)
  }
  return EVENT_TYPES.filter(t => list.includes(t))
}

async function loadEndpoint(client: pg.PoolClient, ctx: TenantContext, id: string, lock = false): Promise<Record<string, any>> {
  if (!isUuid(id)) throw new ApiError(404, 'WEBHOOK_NOT_FOUND', 'Webhook endpoint not found')
  const r = (await tenantRows(client, ctx, `SELECT * FROM b2b.webhook_endpoints WHERE id = $1 AND org_id = $2 AND environment = $3 AND status <> 'deleted'${lock ? ' FOR UPDATE' : ''}`, [id, ctx.orgId, ctx.environment]))[0]
  if (!r) throw new ApiError(404, 'WEBHOOK_NOT_FOUND', 'Webhook endpoint not found')
  return r
}

const audit = (client: pg.PoolClient, ctx: TenantContext, actor: ApiActor, action: string, id: string, metadata: Record<string, unknown> = {}) =>
  appendAuditEvent(client, ctx.orgId, { action, ...auditActor(actor), environment: ctx.environment, resourceType: 'webhook_endpoint', resourceId: id, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null, metadata })

// ---- endpoint management ----------------------------------------------------------------------

export async function createEndpoint(client: pg.PoolClient, ctx: TenantContext, input: { url: string; eventTypes: string[]; description?: string }, actor: ApiActor): Promise<Endpoint & { secret: string }> {
  const url = await checkUrl(input.url)
  const eventTypes = checkEventTypes(input.eventTypes)
  const count = (await client.query(`SELECT count(*)::int AS n FROM b2b.webhook_endpoints WHERE org_id = $1 AND environment = $2 AND status <> 'deleted'`, [ctx.orgId, ctx.environment])).rows[0].n
  if (count >= MAX_ENDPOINTS) throw new ApiError(409, 'WEBHOOK_LIMIT_REACHED', `At most ${MAX_ENDPOINTS} webhook endpoints per environment`)
  const id = randomUUID()
  const secret = generateWebhookSecret()
  const row = (await tenantRows(client, ctx, `
    INSERT INTO b2b.webhook_endpoints (id, org_id, environment, url, description, event_types, secret_enc, created_by_key)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [id, ctx.orgId, ctx.environment, url, input.description ?? null, eventTypes, encryptField(secret, secretAad(ctx, id)), actor.apiKeyId]))[0]
  await audit(client, ctx, actor, 'webhook.endpoint_created', id, { eventTypes })
  return { ...toEndpoint(row), secret }
}

export async function listEndpoints(client: pg.PoolClient, ctx: TenantContext): Promise<Endpoint[]> {
  return (await tenantRows(client, ctx, `SELECT * FROM b2b.webhook_endpoints WHERE org_id = $1 AND environment = $2 AND status <> 'deleted' ORDER BY created_at`, [ctx.orgId, ctx.environment])).map(toEndpoint)
}

export async function getEndpoint(client: pg.PoolClient, ctx: TenantContext, id: string): Promise<Endpoint> {
  return toEndpoint(await loadEndpoint(client, ctx, id))
}

export async function updateEndpoint(client: pg.PoolClient, ctx: TenantContext, id: string, input: { url?: string; eventTypes?: string[]; description?: string | null; status?: 'active' | 'disabled' }, actor: ApiActor): Promise<Endpoint> {
  const current = await loadEndpoint(client, ctx, id, true)
  const url = input.url !== undefined ? await checkUrl(input.url) : current.url
  const eventTypes = input.eventTypes !== undefined ? checkEventTypes(input.eventTypes) : current.event_types
  const status = input.status ?? current.status
  const row = (await tenantRows(client, ctx, `
    UPDATE b2b.webhook_endpoints SET url = $2, event_types = $3, description = $4, status = $5,
           disabled_reason = CASE WHEN $5 = 'disabled' THEN COALESCE(CASE WHEN $6 THEN 'manual' END, disabled_reason) ELSE NULL END,
           consecutive_dead = CASE WHEN $5 = 'active' THEN 0 ELSE consecutive_dead END, updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [id, url, eventTypes, input.description !== undefined ? input.description : current.description, status, input.status === 'disabled']))[0]
  await audit(client, ctx, actor, 'webhook.endpoint_updated', id, { fields: Object.keys(input).filter(k => (input as Record<string, unknown>)[k] !== undefined), status })
  return toEndpoint(row)
}

export async function deleteEndpoint(client: pg.PoolClient, ctx: TenantContext, id: string, actor: ApiActor): Promise<void> {
  await loadEndpoint(client, ctx, id, true)
  await client.query(`UPDATE b2b.webhook_endpoints SET status = 'deleted', updated_at = NOW() WHERE id = $1`, [id])
  await client.query(`UPDATE b2b.webhook_deliveries SET status = 'cancelled', last_error_code = 'ENDPOINT_DELETED' WHERE endpoint_id = $1 AND status IN ('pending', 'retrying')`, [id])
  await audit(client, ctx, actor, 'webhook.endpoint_deleted', id)
}

export async function rotateSecret(client: pg.PoolClient, ctx: TenantContext, id: string, overlapHours: number | undefined, actor: ApiActor): Promise<Endpoint & { secret: string }> {
  const hours = overlapHours ?? 24
  if (!Number.isInteger(hours) || hours < 0 || hours > MAX_ROTATION_OVERLAP_H) throw invalid('overlapHours', `overlapHours must be 0-${MAX_ROTATION_OVERLAP_H}`)
  const current = await loadEndpoint(client, ctx, id, true)
  const secret = generateWebhookSecret()
  // The previous secret keeps signing (alongside the new one) during the overlap
  const previous = hours > 0 ? encryptField(decryptField(current.secret_enc, secretAad(ctx, id)), secretAad(ctx, id)) : null
  const row = (await tenantRows(client, ctx, `
    UPDATE b2b.webhook_endpoints SET secret_enc = $2, previous_secret_enc = $3,
           previous_secret_expires_at = CASE WHEN $3::text IS NULL THEN NULL ELSE NOW() + make_interval(hours => $4) END, updated_at = NOW()
     WHERE id = $1 RETURNING *`, [id, encryptField(secret, secretAad(ctx, id)), previous, hours]))[0]
  await audit(client, ctx, actor, 'webhook.secret_rotated', id, { overlapHours: hours })
  return { ...toEndpoint(row), secret }
}

export async function sendTestEvent(client: pg.PoolClient, ctx: TenantContext, id: string, actor: ApiActor): Promise<{ eventId: string; deliveryId: string }> {
  const ep = await loadEndpoint(client, ctx, id)
  if (ep.status !== 'active') throw new ApiError(409, 'WEBHOOK_DISABLED', 'Enable the endpoint before sending a test event')
  const { eventId, deliveryIds } = await emitEvent(client, ctx, TEST_EVENT_TYPE, { message: 'Test event from AssetMap. Verify the signature, then respond with any 2xx status.', endpointId: id }, id)
  await audit(client, ctx, actor, 'webhook.test_sent', id)
  return { eventId, deliveryId: deliveryIds[0] }
}

// ---- deliveries ---------------------------------------------------------------------------------

export interface Delivery {
  id: string; eventId: string; eventType: string; endpointId: string; status: string; attempts: number
  lastAttemptAt: string | null; lastStatusCode: number | null; lastErrorCode: string | null; deliveredAt: string | null
  replayOf: string | null; createdAt: string
}
const toDelivery = (r: Record<string, any>): Delivery => ({
  id: r.id, eventId: r.event_id, eventType: r.type, endpointId: r.endpoint_id, status: r.status, attempts: r.attempts,
  lastAttemptAt: r.last_attempt_at ? new Date(r.last_attempt_at).toISOString() : null, lastStatusCode: r.last_status_code ?? null,
  lastErrorCode: r.last_error_code ?? null, deliveredAt: r.delivered_at ? new Date(r.delivered_at).toISOString() : null,
  replayOf: r.replay_of ?? null, createdAt: new Date(r.created_at).toISOString(),
})

export async function listDeliveries(client: pg.PoolClient, ctx: TenantContext, opts: { endpointId?: string; status?: string; limit: number; cursor?: string }): Promise<Page<Delivery>> {
  if (opts.endpointId) await loadEndpoint(client, ctx, opts.endpointId)
  const after = decodeCursor('webhook_deliveries', opts.cursor, 2)
  const rows = await tenantRows(client, ctx, `
    SELECT d.*, e.type, d.created_at::text AS created_key FROM b2b.webhook_deliveries d JOIN b2b.webhook_events e ON e.id = d.event_id
     WHERE d.org_id = $1 AND d.environment = $2 AND ($3::uuid IS NULL OR d.endpoint_id = $3::uuid) AND ($4::text IS NULL OR d.status = $4)
       AND ($5::timestamptz IS NULL OR (d.created_at, d.id) < ($5::timestamptz, $6::uuid))
     ORDER BY d.created_at DESC, d.id DESC LIMIT $7`,
    [ctx.orgId, ctx.environment, opts.endpointId ?? null, opts.status ?? null, after?.[0] ?? null, after?.[1] ?? null, opts.limit + 1])
  return toPage('webhook_deliveries', rows, opts.limit, r => [r.created_key as string, r.id as string], toDelivery)
}

export async function getDelivery(client: pg.PoolClient, ctx: TenantContext, id: string) {
  if (!isUuid(id)) throw new ApiError(404, 'DELIVERY_NOT_FOUND', 'Webhook delivery not found')
  const row = (await tenantRows(client, ctx, `
    SELECT d.*, e.type, e.payload FROM b2b.webhook_deliveries d JOIN b2b.webhook_events e ON e.id = d.event_id
     WHERE d.id = $1 AND d.org_id = $2 AND d.environment = $3`, [id, ctx.orgId, ctx.environment]))[0]
  if (!row) throw new ApiError(404, 'DELIVERY_NOT_FOUND', 'Webhook delivery not found')
  const attempts = await tenantRows(client, ctx, `
    SELECT attempt, attempted_at, status_code, error_code, duration_ms, org_id, environment FROM b2b.webhook_delivery_attempts
     WHERE delivery_id = $1 AND org_id = $2 AND environment = $3 ORDER BY attempt`, [id, ctx.orgId, ctx.environment])
  return {
    ...toDelivery(row),
    payload: row.payload as Record<string, unknown>,
    attemptLog: attempts.map(a => ({ attempt: a.attempt as number, attemptedAt: new Date(a.attempted_at as string).toISOString(), statusCode: (a.status_code as number | null) ?? null, errorCode: (a.error_code as string | null) ?? null, durationMs: (a.duration_ms as number | null) ?? null })),
  }
}

export async function replayDelivery(client: pg.PoolClient, ctx: TenantContext, id: string, actor: ApiActor): Promise<Delivery> {
  const original = await getDelivery(client, ctx, id)
  const ep = await loadEndpoint(client, ctx, original.endpointId).catch(() => null)
  if (!ep || ep.status !== 'active') throw new ApiError(409, 'WEBHOOK_DISABLED', 'The endpoint is disabled or deleted; enable it to replay')
  const [newId] = await createDeliveries(client, ctx, original.eventId, [original.endpointId], original.replayOf ?? original.id)
  await audit(client, ctx, actor, 'webhook.delivery_replayed', original.endpointId, { deliveryId: id, newDeliveryId: newId })
  const row = (await tenantRows(client, ctx, `SELECT d.*, e.type FROM b2b.webhook_deliveries d JOIN b2b.webhook_events e ON e.id = d.event_id WHERE d.id = $1`, [newId]))[0]
  return toDelivery(row)
}

// ---- the delivery processor (fair job queue) ---------------------------------------------------

registerProcessor('webhook_delivery', async (client, ctx, deliveryId, log) => {
  const d = (await tenantRows(client, ctx, `
    SELECT d.*, e.type, e.payload, e.created_at AS event_created_at, ep.url, ep.status AS endpoint_status, ep.secret_enc,
           ep.previous_secret_enc, ep.previous_secret_expires_at
      FROM b2b.webhook_deliveries d
      JOIN b2b.webhook_events e ON e.id = d.event_id
      JOIN b2b.webhook_endpoints ep ON ep.id = d.endpoint_id
     WHERE d.id = $1 AND d.org_id = $2 AND d.environment = $3 FOR UPDATE OF d`, [deliveryId, ctx.orgId, ctx.environment]))[0]
  if (!d || ['delivered', 'dead', 'cancelled'].includes(d.status as string)) return
  if (d.endpoint_status !== 'active') {
    await client.query(`UPDATE b2b.webhook_deliveries SET status = 'cancelled', last_error_code = 'ENDPOINT_DISABLED' WHERE id = $1`, [deliveryId])
    return
  }
  const body = JSON.stringify({
    id: d.event_id, type: d.type, apiVersion: API_VERSION, environment: ctx.environment,
    createdAt: new Date(d.event_created_at as string).toISOString(), data: d.payload,
  })
  const secrets = [decryptField(d.secret_enc as string, secretAad(ctx, d.endpoint_id as string))]
  if (d.previous_secret_enc && new Date(d.previous_secret_expires_at as string) > new Date()) {
    secrets.push(decryptField(d.previous_secret_enc as string, secretAad(ctx, d.endpoint_id as string)))
  }
  const timestamp = Math.floor(Date.now() / 1000)
  const result = await webhookTransport().send(d.url as string, {
    'X-AssetMap-Event': d.type as string,
    'X-AssetMap-Event-Id': d.event_id as string,
    'X-AssetMap-Delivery': deliveryId,
    'X-AssetMap-Timestamp': String(timestamp),
    'X-AssetMap-Signature': signatureHeader(secrets, timestamp, body),
  }, body)
  const ok = result.statusCode !== null && result.statusCode >= 200 && result.statusCode < 300
  const errorCode = ok ? null : (result.errorCode ?? `HTTP_${result.statusCode}`)
  const attempt = (d.attempts as number) + 1
  await client.query(`
    INSERT INTO b2b.webhook_delivery_attempts (org_id, environment, delivery_id, attempt, status_code, error_code, duration_ms)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`, [ctx.orgId, ctx.environment, deliveryId, attempt, result.statusCode, errorCode, result.durationMs])
  await client.query(`
    UPDATE b2b.webhook_deliveries SET attempts = $2, last_attempt_at = NOW(), last_status_code = $3, last_error_code = $4,
           status = $5, delivered_at = CASE WHEN $6 THEN NOW() ELSE delivered_at END
     WHERE id = $1`, [deliveryId, attempt, result.statusCode, errorCode, ok ? 'delivered' : 'retrying', ok])
  if (ok) {
    await client.query(`UPDATE b2b.webhook_endpoints SET consecutive_dead = 0 WHERE id = $1 AND consecutive_dead <> 0`, [d.endpoint_id])
    return
  }
  log.warn({ deliveryId, attempt, errorCode }, 'webhook delivery attempt failed')
  return { retry: errorCode! }
}, async (client, deliveryId) => {
  // Out of attempts: dead-letter the delivery; an endpoint that keeps failing is disabled
  const d = (await client.query(`
    UPDATE b2b.webhook_deliveries SET status = 'dead' WHERE id = $1 AND status IN ('pending', 'retrying')
    RETURNING endpoint_id, org_id, environment`, [deliveryId])).rows[0]
  if (!d) return
  const ep = (await client.query(`
    UPDATE b2b.webhook_endpoints SET consecutive_dead = consecutive_dead + 1,
           status = CASE WHEN consecutive_dead + 1 >= $2 AND status = 'active' THEN 'disabled' ELSE status END,
           disabled_reason = CASE WHEN consecutive_dead + 1 >= $2 AND status = 'active' THEN 'repeated_failures' ELSE disabled_reason END,
           updated_at = NOW()
     WHERE id = $1 RETURNING status, disabled_reason, consecutive_dead`, [d.endpoint_id, AUTO_DISABLE_AFTER_DEAD])).rows[0]
  if (ep?.status === 'disabled' && ep.disabled_reason === 'repeated_failures' && ep.consecutive_dead === AUTO_DISABLE_AFTER_DEAD) {
    const ctx = tenantContext(d.org_id, d.environment)
    await appendAuditEvent(client, ctx.orgId, {
      action: 'webhook.endpoint_disabled', actorType: 'system', actorId: 'webhook-worker', environment: ctx.environment,
      resourceType: 'webhook_endpoint', resourceId: d.endpoint_id, metadata: { reason: 'repeated_failures', deadDeliveries: AUTO_DISABLE_AFTER_DEAD },
    })
  }
})
