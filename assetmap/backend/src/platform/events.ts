// Service event bus, producer side: the transactional outbox. A service writes its event with the
// caller's own client, so the event commits or rolls back with the change that caused it. The
// relay (eventRelay.ts) publishes it to a Redis stream; consumers (eventConsumer.ts) read it with
// a consumer group and dedupe through their inbox table.
import {
  assertEventType, assertPayloadSafe, assertService, MAX_PAYLOAD_BYTES,
  type EventInput, type EventService,
} from './eventTypes'

export * from './eventTypes'
export { startOutboxRelay, type RelayOptions } from './eventRelay'
export { subscribe, type SubscribeOptions } from './eventConsumer'

/** Anything with a pg `query` (a PoolClient inside the caller's transaction). */
export interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>
}

/**
 * Inserts the event into `<service>.outbox_events` using the caller's client/transaction.
 * Returns the event id. Throws before inserting if the type, producer prefix or payload is invalid.
 */
export async function publishEvent(client: Queryable, service: EventService, event: EventInput): Promise<string> {
  assertService(service)
  assertEventType(service, event.type)
  const payload = event.payload ?? {}
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Event payload must be an object')
  }
  assertPayloadSafe(payload)
  const json = JSON.stringify(payload)
  if (Buffer.byteLength(json, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new Error(`Event payload exceeds ${MAX_PAYLOAD_BYTES} bytes`)
  }
  if (event.aggregateId !== undefined) assertPayloadSafe(event.aggregateId, 'aggregateId')
  // `service` is validated against a fixed list, so interpolating the schema name is safe
  const res = await client.query(
    `INSERT INTO ${service}.outbox_events (event_type, aggregate_id, payload) VALUES ($1, $2, $3::jsonb) RETURNING id`,
    [event.type, event.aggregateId ?? null, json],
  )
  return res.rows[0].id as string
}
