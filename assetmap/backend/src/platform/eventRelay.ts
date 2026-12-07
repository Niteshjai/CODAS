// Outbox relay: moves rows from `<service>.outbox_events` to the Redis stream `events:<type>`.
// Safe with several replicas: rows are claimed with FOR UPDATE SKIP LOCKED inside a transaction.
// Delivery is at least once (a crash between XADD and COMMIT republishes); consumers dedupe by id.
import type { Pool } from 'pg'
import type Redis from 'ioredis'
import { logger } from '../utils/logger'
import { assertService, streamFor, type EventService } from './eventTypes'

export const STREAM_MAXLEN = 100000

export interface RelayOptions {
  intervalMs?: number
  batch?: number
  /** Redis client for XADD; defaults to the shared client from db/connection (loaded lazily). */
  redis?: Redis
  /** Identifies the relay: starting a relay with a name that is already running returns the running one. */
  name?: string
}

const running = new Map<string, () => Promise<void>>()
const MAX_BACKOFF_MS = 30000

function safeError(err: unknown): string {
  // Redis and pg errors do not carry event payloads; truncate anyway
  return (err instanceof Error ? err.message : String(err)).slice(0, 300)
}

/** Publishes up to `batch` pending events of one service. Returns how many were published. */
export async function relayOnce(pool: Pool, redis: Redis, service: EventService, batch: number): Promise<number> {
  // Cheap peek (partial index): an idle service costs one small query per interval
  const peek = await pool.query(`SELECT 1 FROM ${service}.outbox_events WHERE published_at IS NULL LIMIT 1`)
  if (peek.rowCount === 0) return 0

  const client = await pool.connect()
  let published = 0
  let failure: unknown
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      `SELECT id, event_type, aggregate_id, payload, occurred_at FROM ${service}.outbox_events
        WHERE published_at IS NULL ORDER BY occurred_at, id FOR UPDATE SKIP LOCKED LIMIT $1`, [batch])
    for (const row of rows) {
      try {
        await redis.xadd(
          streamFor(row.event_type), 'MAXLEN', '~', STREAM_MAXLEN, '*',
          'id', row.id, 'type', row.event_type, 'aggregateId', row.aggregate_id ?? '',
          'payload', JSON.stringify(row.payload), 'occurredAt', new Date(row.occurred_at).toISOString(), 'producer', service,
        )
      } catch (err) {
        failure = err
        await client.query(
          `UPDATE ${service}.outbox_events SET attempts = attempts + 1, last_error = $2 WHERE id = $1`,
          [row.id, safeError(err)])
        break
      }
      await client.query(`UPDATE ${service}.outbox_events SET published_at = now(), last_error = NULL WHERE id = $1`, [row.id])
      published++
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
  if (failure) throw failure
  return published
}

/**
 * Starts polling the outbox of each service. Returns stop(), which waits for the running tick.
 * Calling it again with the same `name` while running returns the existing relay's stop().
 */
export function startOutboxRelay(pool: Pool, services: readonly EventService[], opts: RelayOptions = {}): () => Promise<void> {
  const name = opts.name ?? 'default'
  const existing = running.get(name)
  if (existing) return existing
  services.forEach(assertService)

  const intervalMs = opts.intervalMs ?? 500
  const batch = opts.batch ?? 100
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  let current: Promise<void> = Promise.resolve()
  let redis = opts.redis
  const failures = new Map<EventService, number>()
  const nextAllowed = new Map<EventService, number>()
  const lastLogged = new Map<EventService, number>()

  async function tick(): Promise<void> {
    if (!redis) redis = (await import('../db/connection')).redis
    for (const service of services) {
      if (stopped) return
      if ((nextAllowed.get(service) ?? 0) > Date.now()) continue
      try {
        // Drain: keep going while full batches come back
        while (!stopped && await relayOnce(pool, redis, service, batch) >= batch) { /* next batch */ }
        failures.delete(service)
      } catch (err) {
        const n = (failures.get(service) ?? 0) + 1
        failures.set(service, n)
        nextAllowed.set(service, Date.now() + Math.min(MAX_BACKOFF_MS, intervalMs * 2 ** n))
        if (Date.now() - (lastLogged.get(service) ?? 0) > 60000) {
          lastLogged.set(service, Date.now())
          logger.warn('[EventRelay] Publishing failed, will retry', { service, failures: n, error: safeError(err) })
        }
      }
    }
  }

  function schedule(): void {
    if (stopped) return
    timer = setTimeout(() => {
      current = tick().catch((err) => { logger.error('[EventRelay] Tick failed', { error: safeError(err) }) }).finally(schedule)
    }, intervalMs)
    timer.unref()
  }
  schedule()

  const stop = async (): Promise<void> => {
    if (stopped) return current
    stopped = true
    if (timer) clearTimeout(timer)
    running.delete(name)
    await current
  }
  running.set(name, stop)
  return stop
}
