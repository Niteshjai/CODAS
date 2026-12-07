import type pg from 'pg'
import type { Redis } from 'ioredis'
import { randomBytes } from 'node:crypto'

// Account erasure, gateway side. The backend's identity service publishes
// `identity.user_erasure_requested {userId, stage, services}` (once per saga stage) to the Redis
// stream `events:identity.user_erasure_requested`. The gateway owns public.b2b_user_consents (no
// foreign key to users), so it deletes those rows itself instead of identity doing it.
//
// Consumer group `gateway.user-erasure`, created at '0' so a gateway started after the event still
// sees it (until Redis trims the stream; the orphan sweep in orphanConsents.ts covers that gap).
// Stream entry fields written by the backend's outbox relay (platform/eventRelay.ts):
//   id, type, aggregateId, payload (JSON {userId, stage, services}), occurredAt, producer
// Delivery is at least once; the DELETE is idempotent, so a redelivery just deletes 0 rows. A
// failed message stays pending and is reclaimed after `minIdleMs`; after `maxDeliveries` it is
// acknowledged and logged (the sweep removes whatever is left). Logs never carry user ids.

export const ERASURE_STREAM = 'events:identity.user_erasure_requested'
export const ERASURE_GROUP = 'gateway.user-erasure'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface ConsumerLog {
  info: (m: string) => void
  warn: (o: object, m: string) => void
  error: (o: object, m: string) => void
}

export interface ErasureConsumerOptions {
  redis: Redis
  pool: Pick<pg.Pool, 'query'>
  log: ConsumerLog
  stream?: string
  group?: string
  blockMs?: number
  /** A pending message idle this long is reclaimed and redelivered (default 30 s) */
  minIdleMs?: number
  reclaimEveryMs?: number
  maxDeliveries?: number
}

/** Deletes every legacy consent row of the user. Idempotent. Returns the number of rows deleted. */
export async function deleteConsentsForUser(pool: Pick<pg.Pool, 'query'>, userId: string): Promise<number> {
  const r = await pool.query('DELETE FROM b2b_user_consents WHERE user_id = $1', [userId])
  return r.rowCount ?? 0
}

function fieldsOf(raw: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i + 1 < raw.length; i += 2) out[raw[i]] = raw[i + 1]
  return out
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200)
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export async function startUserErasureConsumer(opts: ErasureConsumerOptions): Promise<{ close: () => Promise<void> }> {
  const stream = opts.stream ?? ERASURE_STREAM
  const group = opts.group ?? ERASURE_GROUP
  const minIdleMs = opts.minIdleMs ?? 30_000
  const reclaimEveryMs = opts.reclaimEveryMs ?? Math.min(minIdleMs, 5_000)
  const maxDeliveries = opts.maxDeliveries ?? 10
  const blockMs = opts.blockMs ?? 1_000
  const consumerName = `gateway-${process.pid}-${randomBytes(4).toString('hex')}`
  const { log, pool } = opts

  // Blocking reads need their own connection
  const conn = opts.redis.duplicate({ retryStrategy: (n: number) => Math.min(n * 200, 5_000), enableOfflineQueue: true })
  conn.on('error', (err: Error) => log.warn({ error: errText(err) }, '[user-erasure] Redis error'))
  try {
    for (const attempt of [1, 2, 3]) {
      try {
        await conn.xgroup('CREATE', stream, group, '0', 'MKSTREAM')
        break
      } catch (err) {
        if (String((err as Error).message).includes('BUSYGROUP')) break
        if (attempt === 3) throw err
        await sleep(300)
      }
    }
  } catch (err) {
    conn.disconnect()
    throw err
  }

  let stopped = false

  async function handle(id: string, raw: string[]): Promise<void> {
    const f = fieldsOf(raw)
    let userId: unknown
    try { userId = JSON.parse(f.payload || '{}').userId } catch { userId = undefined }
    if (typeof userId !== 'string' || !UUID.test(userId)) {
      log.warn({ messageId: id, eventId: f.id }, '[user-erasure] Unreadable event acknowledged')
      await conn.xack(stream, group, id)
      return
    }
    try {
      const n = await deleteConsentsForUser(pool, userId)
      await conn.xack(stream, group, id)
      if (n > 0) log.info(`[user-erasure] Deleted ${n} consent row(s) for an erased user (event ${f.id})`)
    } catch (err) {
      const pending = await conn.xpending(stream, group, id, id, 1) as unknown as Array<[string, string, number, number]>
      const deliveries = pending?.[0]?.[3] ?? 1
      if (deliveries >= maxDeliveries) {
        await conn.xack(stream, group, id)
        log.error({ eventId: f.id, deliveries, error: errText(err) }, '[user-erasure] Giving up on event; the orphan sweep will clean up')
      } else {
        log.warn({ eventId: f.id, deliveries, error: errText(err) }, '[user-erasure] Delete failed, will be redelivered')
      }
    }
  }

  // XPENDING + XCLAIM (not XAUTOCLAIM, which needs Redis 6.2); min-idle makes concurrent reclaimers safe
  async function reclaim(): Promise<void> {
    const pending = await conn.xpending(stream, group, '-', '+', 50) as unknown as Array<[string, string, number, number]>
    const stale = (pending ?? []).filter(p => p[2] >= minIdleMs).map(p => p[0])
    if (!stale.length) return
    const claimed = await (conn as any).xclaim(stream, group, consumerName, minIdleMs, ...stale) as Array<[string, string[] | null]>
    for (const entry of claimed ?? []) {
      if (stopped) return
      if (entry && entry[1]) await handle(entry[0], entry[1])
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
        const res = await (conn as any).xreadgroup('GROUP', group, consumerName, 'COUNT', 10, 'BLOCK', blockMs, 'STREAMS', stream, '>') as
          Array<[string, Array<[string, string[]]>]> | null
        for (const [, messages] of res ?? []) {
          for (const [id, raw] of messages) {
            if (stopped) break
            await handle(id, raw)
          }
        }
      } catch (err) {
        if (stopped) break
        log.warn({ error: errText(err) }, '[user-erasure] Loop error, retrying')
        await sleep(500)
      }
    }
  }

  const done = loop().finally(() => { try { conn.disconnect() } catch { /* already closed */ } })
  log.info(`[user-erasure] Consuming ${stream} as group ${group}`)

  return {
    close: async () => {
      stopped = true
      try { conn.disconnect() } catch { /* already closed */ }
      await done.catch(() => undefined)
    },
  }
}
