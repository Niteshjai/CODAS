import type pg from 'pg'
import { assertNoPii } from '../privacy/piiGuard.js'
import type { TenantContext } from '../tenancy/context.js'
import { enqueueJob } from '../packs/jobs.js'

// Webhook events (outbox). emitEvent() is called inside the transaction of the change it reports,
// so an event exists if and only if the change committed. It writes the event, one delivery per
// subscribed active endpoint, and a job per delivery on the fair queue.
//
// Payloads are thin: ids, statuses and counts only, never financial detail or personal data. A
// partner that needs the data fetches it through the API, where consent is checked again.

export const EVENT_TYPES = ['assessment.completed', 'estate_report.completed', 'consent.revoked', 'data.refreshed', 'key.expiring', 'statement.analysis_completed', 'statement_set.analysis_completed'] as const
export type EventType = typeof EVENT_TYPES[number]
export const TEST_EVENT_TYPE = 'webhook.test'
export const MAX_DELIVERY_ATTEMPTS = 8

export const EVENT_DESCRIPTIONS: Record<EventType, string> = {
  'assessment.completed': 'A lending assessment finished (status completed, failed or cancelled). Fetch it with GET /v1/assessments/{assessmentId}.',
  'estate_report.completed': 'An estate report finished (status completed, failed or cancelled). Fetch it with GET /v1/estate-reports/{estateReportId}.',
  'consent.revoked': 'A consent was revoked: data access under it has stopped and deletion of uncovered data is queued.',
  'data.refreshed': 'New data was stored for a customer (a push, or a sandbox reset).',
  'key.expiring': 'An API key expires within 14, 7 or 1 days. Rotate it before then.',
  'statement.analysis_completed': 'A bank statement was analysed (status analysed or failed), integrity signals included. Fetch it with GET /v1/statements/{statementId}/analysis, /integrity or /report.',
  'statement_set.analysis_completed': 'A statement set was analysed (status completed or failed). Fetch it with GET /v1/statement-sets/{setId}.',
}

export async function createDeliveries(client: pg.PoolClient, ctx: TenantContext, eventId: string, endpointIds: string[], replayOf: string | null = null): Promise<string[]> {
  const ids: string[] = []
  for (const endpointId of endpointIds) {
    const d = await client.query(
      `INSERT INTO b2b.webhook_deliveries (org_id, environment, event_id, endpoint_id, replay_of) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [ctx.orgId, ctx.environment, eventId, endpointId, replayOf])
    await enqueueJob(client, ctx, 'webhook_delivery', d.rows[0].id, { maxAttempts: MAX_DELIVERY_ATTEMPTS })
    ids.push(d.rows[0].id as string)
  }
  return ids
}

export async function emitEvent(client: pg.PoolClient, ctx: TenantContext, type: EventType | typeof TEST_EVENT_TYPE, data: Record<string, unknown>, onlyEndpoint?: string): Promise<{ eventId: string; deliveryIds: string[] }> {
  assertNoPii(data, 'webhook payload')
  const event = await client.query(
    `INSERT INTO b2b.webhook_events (org_id, environment, type, payload) VALUES ($1, $2, $3, $4) RETURNING id`,
    [ctx.orgId, ctx.environment, type, JSON.stringify(data)])
  const eventId = event.rows[0].id as string
  const endpoints = onlyEndpoint
    ? [onlyEndpoint]
    : (await client.query(
        `SELECT id FROM b2b.webhook_endpoints WHERE org_id = $1 AND environment = $2 AND status = 'active' AND $3 = ANY(event_types) ORDER BY created_at`,
        [ctx.orgId, ctx.environment, type])).rows.map(r => r.id as string)
  return { eventId, deliveryIds: await createDeliveries(client, ctx, eventId, endpoints) }
}
