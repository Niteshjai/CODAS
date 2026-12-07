// Event bus, consumer side. One consumer group `<service>.<consumer>` per stream. Each message is
// handled inside one pg transaction together with its inbox row, so the handler's writes and the
// "already handled" marker commit or roll back together (at-least-once delivery, exactly-once
// effect). Failed messages stay unacked, are reclaimed with XAUTOCLAIM after `minIdleMs`, and move
// to `events:dlq` after `maxDeliveries` attempts.
import { randomBytes } from 'crypto'
import type { Pool, PoolClient } from 'pg'
import type Redis from 'ioredis'
import { logger } from '../utils/logger'
import { assertService, DLQ_STREAM, streamFor, type BusEvent, type EventService } from './eventTypes'

export interface SubscribeOptions {
  /** The service that owns the inbox table (`<service>.inbox_events`). */
  service: EventService
  /** Consumer name, unique per service; the group is `<service>.<consumer>`. */
  consumer: string
  /** Event types to read, e.g. `['identity.user_deleted']`. */
  types: string[]
  handler: (event: BusEvent, client: PoolClient) => Promise<void>
  /** Where a newly created group starts: '$' (new events only, default) or '0' (the whole stream). */
  startFrom?: '$' | '0'
  blockMs?: number
  /** Messages read per call. */
  count?: number
  /** A pending message idle this long is reclaimed and redelivered. Default 60s. */
  minIdleMs?: number
  /** How often to look for reclaimable messages. Default min(minIdleMs, 5s). */
  reclaimEveryMs?: number
  /** Deliveries before a failing message goes to the DLQ. Default 5. */
  maxDeliveries?: number
  /** Dedicated connection for blocking reads; default: a duplicate of the shared client. */
  redis?: Redis
}

type Fields = Record<string, string>

function toFields(raw: string[]): Fields {
  const out: Fields = {}
  for (let i = 0; i + 1 < raw.length; i += 2) out[raw[i]] = raw[i + 1]
  return out
}

function parseEvent(f: Fields): BusEvent {
  return {
    id: f.id,
    type: f.type,
    aggregateId: f.aggregateId ? f.aggregateId : null,
    payload: JSON.parse(f.payload || '{}'),
    occurredAt: f.occurredAt,
    producer: f.producer,
  }
}

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500)
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Starts consuming. Returns stop(), which closes the dedicated Redis connection. */
export async function subscribe(pool: Pool, opts: SubscribeOptions): Promise<() => Promise<void>> {
  assertService(opts.service)
  if (!/^[a-z0-9_.-]+$/i.test(opts.consumer)) throw new Error('Invalid consumer name')
  const group = `${opts.service}.${opts.consumer}`
  const workerName = `${process.pid}-${randomBytes(4).toString('hex')}`
  const minIdleMs = opts.minIdleMs ?? 60000
  const reclaimEveryMs = opts.reclaimEveryMs ?? Math.min(minIdleMs, 5000)
  const maxDeliveries = opts.maxDeliveries ?? 5
  const blockMs = opts.blockMs ?? 1000
  const count = opts.count ?? 10
  const streams = opts.types.map(streamFor)

  const base = opts.redis ?? (await import('../db/connection')).redis
  const conn = base.duplicate({ retryStrategy: (times: number) => Math.min(times * 200, 5000), enableOfflineQueue: true })
  conn.on('error', (err) => logger.warn('[EventConsumer] Redis error', { group, error: err.message }))
  try {
    await conn.connect()
    for (const s of streams) {
      try {
        await conn.xgroup('CREATE', s, group, opts.startFrom ?? '$', 'MKSTREAM')
      } catch (err) {
        if (!String((err as Error).message).includes('BUSYGROUP')) throw err
      }
    }
  } catch (err) {
    conn.disconnect()
    throw err
  }

  let stopped = false
  let inRead = false

  async function ack(stream: string, id: string): Promise<void> {
    await conn.xack(stream, group, id)
  }

  async function deliveries(stream: string, id: string): Promise<number> {
    const rows = await conn.xpending(stream, group, id, id, 1) as unknown as Array<[string, string, number, number]>
    return rows?.[0]?.[3] ?? 1
  }

  async function deadLetter(stream: string, id: string, f: Fields, error: string): Promise<void> {
    await conn.xadd(DLQ_STREAM, 'MAXLEN', '~', 10000, '*',
      'stream', stream, 'group', group, 'messageId', id, 'eventId', f.id ?? '', 'type', f.type ?? '',
      'payload', f.payload ?? '', 'error', error, 'failedAt', new Date().toISOString())
    await ack(stream, id)
    logger.error('[EventConsumer] Event moved to the DLQ', { group, stream, eventId: f.id, error })
  }

  async function handleMessage(stream: string, id: string, raw: string[]): Promise<void> {
    const f = toFields(raw)
    let event: BusEvent
    try {
      event = parseEvent(f)
      if (!event.id) throw new Error('missing event id')
    } catch (err) {
      await deadLetter(stream, id, f, `unreadable event: ${errMsg(err)}`)
      return
    }

    const client = await pool.connect()
    let failure: unknown
    let alreadyHandled = false
    try {
      await client.query('BEGIN')
      const ins = await client.query(
        `INSERT INTO ${opts.service}.inbox_events (consumer, event_id, event_type) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING event_id`, [opts.consumer, event.id, event.type])
      if (ins.rowCount === 0) {
        alreadyHandled = true
        await client.query('ROLLBACK')
      } else {
        await opts.handler(event, client)
        await client.query('COMMIT')
      }
    } catch (err) {
      failure = err
      await client.query('ROLLBACK').catch(() => undefined)
    } finally {
      client.release()
    }

    if (!failure) {
      if (alreadyHandled) logger.debug('[EventConsumer] Duplicate delivery skipped', { group, eventId: event.id })
      await ack(stream, id)
      return
    }
    const error = errMsg(failure)
    const n = await deliveries(stream, id)
    if (n >= maxDeliveries) {
      await deadLetter(stream, id, f, error)
    } else {
      logger.warn('[EventConsumer] Handler failed, will be redelivered', { group, eventId: event.id, delivery: n, error })
    }
  }

  // XPENDING + XCLAIM instead of XAUTOCLAIM, which needs Redis 6.2 (older local installs lack it).
  // XCLAIM with min-idle also makes concurrent reclaimers safe: only one wins each message.
  async function reclaim(): Promise<void> {
    for (const stream of streams) {
      const pending = await conn.xpending(stream, group, '-', '+', 50) as unknown as Array<[string, string, number, number]>
      const stale = (pending ?? []).filter((p) => p[2] >= minIdleMs).map((p) => p[0])
      if (!stale.length) continue
      const claimed = await conn.xclaim(stream, group, workerName, minIdleMs, ...stale) as unknown as Array<[string, string[] | null]>
      for (const entry of claimed ?? []) {
        if (stopped) return
        if (entry && entry[1]) await handleMessage(stream, entry[0], entry[1])
      }
    }
  }

  async function loop(): Promise<void> {
    let lastReclaim = 0
    while (!stopped) {
      try {
        if (Date.now() - lastReclaim >= reclaimEveryMs) {
          lastReclaim = Date.now()
          await reclaim()
        }
        if (stopped) break
        inRead = true
        const res = await conn.xreadgroup(
          'GROUP', group, workerName, 'COUNT', count, 'BLOCK', blockMs, 'STREAMS', ...streams, ...streams.map(() => '>'),
        ) as unknown as Array<[string, Array<[string, string[]]>]> | null
        inRead = false
        for (const [stream, messages] of res ?? []) {
          for (const [id, raw] of messages) {
            if (stopped) break
            await handleMessage(stream, id, raw)
          }
        }
      } catch (err) {
        inRead = false
        if (stopped) break
        logger.warn('[EventConsumer] Loop error, retrying', { group, error: errMsg(err) })
        await sleep(500)
      }
    }
  }

  const loopDone = loop().finally(() => { try { conn.disconnect() } catch { /* already closed */ } })

  return async () => {
    if (stopped) return loopDone
    stopped = true
    // A blocked XREADGROUP only returns on its own after blockMs: cut it short by closing the connection
    if (inRead) conn.disconnect()
    await loopDone
  }
}
