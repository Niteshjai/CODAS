// Account deletion saga, shared pieces (docs/microservices-plan.md, phase M3).
//
// Flow (events carry ids only):
//   identity  POST /api/auth/user/delete -> one transaction: users.deletion_requested_at, sessions
//             revoked, identity.user_erasures row, event identity.user_erasure_requested
//             {userId, stage, services}
//   service   each service of the stage erases ONLY its own tables for the user (its eraser, in
//             <service>/userErasure.ts) and publishes <service>.user_data_erased {userId, stage}
//             in the same transaction
//   identity  removes the service from user_erasures.pending; when the stage is complete it
//             publishes the next stage's request; after the last stage it deletes its own rows and
//             the users row last, sets completed_at and publishes identity.user_deleted {userId}
// Everything is idempotent: an eraser on a user without rows is a no-op, a duplicate or stale
// event is ignored. A failing eraser throws (its transaction rolls back and the consumer redelivers,
// see ERASER_CONSUMER) and reports <service>.user_erasure_failed so identity records last_error;
// identity's reconciler (identity/userErasure.ts) republishes stalled stages.
//
// STAGES come from the foreign-key graph between the user-scoped tables of different services
// (pg_constraint, checked by tests/runtime/userErasure.test.ts against the live schema):
//   * every service's tables reference identity.users (that is why identity deletes last)
//   * family.ancestral_search_results   -> accounts.canonical_assets   (NO ACTION)
//   * spend.classified_transactions     -> accounts.canonical_assets   (NO ACTION)
//   No other table references another service's table. A referencing table must be erased before
//   the table it references, so family and spend erase before accounts. legacy and commerce have
//   no cross-service FK; they run with stage 1 because nothing needs them later.
import type { PoolClient } from 'pg'
import { publishEvent, type BusEvent, type EventService } from './events'
import type { SubscriptionSpec } from './subscriptions'

export const ERASURE_STAGES: ReadonlyArray<readonly EventService[]> = [
  ['legacy', 'family', 'commerce', 'spend'],
  ['accounts'],
]
export const ERASURE_SERVICES: readonly EventService[] = ERASURE_STAGES.flat()

export const ERASURE_REQUESTED = 'identity.user_erasure_requested'
export const ERASURE_COMPLETED = 'identity.user_deleted'
export const dataErasedType = (service: string) => `${service}.user_data_erased`
export const erasureFailedType = (service: string) => `${service}.user_erasure_failed`

/** Consumer name of every eraser (group `<service>.user-erasure`). */
export const ERASER_CONSUMER = 'user-erasure'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One DELETE of an eraser, tagged with its table so tests can check the order against the FKs. */
export interface ErasureStep { table: string; sql: string }

/** `DELETE FROM <table> WHERE <column> = $1` (column defaults to user_id). */
export const del = (table: string, column = 'user_id'): ErasureStep => ({
  table, sql: `DELETE FROM ${table} WHERE ${column} = $1`,
})

export async function runSteps(client: PoolClient, steps: readonly ErasureStep[], userId: string): Promise<void> {
  for (const s of steps) await client.query(s.sql, [userId])
}

/** Error text safe for an event or a status table: no uuids, no long digit runs, bounded. */
export function safeReason(err: unknown): string {
  const e = err as { code?: string; constraint?: string; message?: string }
  const raw = [e?.code, e?.constraint, e?.message].filter(Boolean).join(' ')
  return (raw || String(err))
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\d{9,}/g, '<n>')
    .slice(0, 200)
}

export interface EraserOptions {
  service: EventService
  /** Deletes the user's rows from the service's own tables (and its caches/files), with the handler's client. */
  erase: (client: PoolClient, userId: string) => Promise<void>
  consumer?: string
  minIdleMs?: number
  maxDeliveries?: number
}

/**
 * The subscription of one service's eraser. startFrom '0' so a consumer group created after a
 * request was published still sees it. A failed attempt is redelivered after minIdleMs, up to
 * maxDeliveries times (about 5 minutes with the defaults) before the message goes to the DLQ;
 * after that identity's reconciler republishes the stage.
 */
export function eraserSubscription(opts: EraserOptions): SubscriptionSpec {
  const { service, erase } = opts
  return {
    service,
    consumer: opts.consumer ?? ERASER_CONSUMER,
    types: [ERASURE_REQUESTED],
    startFrom: '0',
    minIdleMs: opts.minIdleMs ?? 20000,
    maxDeliveries: opts.maxDeliveries ?? 15,
    handler: async (event: BusEvent, client: PoolClient) => {
      const { userId, stage, services } = event.payload as { userId?: unknown; stage?: unknown; services?: unknown }
      if (typeof userId !== 'string' || !UUID.test(userId) || typeof stage !== 'number' || !Array.isArray(services)) {
        throw new Error('malformed user_erasure_requested event')
      }
      if (!services.includes(service)) return
      try {
        await erase(client, userId)
        await publishEvent(client, service, { type: dataErasedType(service), aggregateId: userId, payload: { userId, stage } })
      } catch (err) {
        await reportFailure(service, userId, stage, err)
        throw err
      }
    },
  }
}

/** Written outside the handler's (rolled back) transaction, straight to the service's own outbox. */
async function reportFailure(service: EventService, userId: string, stage: number, err: unknown): Promise<void> {
  try {
    const { pool } = await import('../db/connection')
    await publishEvent(pool, service, {
      type: erasureFailedType(service), aggregateId: userId, payload: { userId, stage, reason: safeReason(err) },
    })
  } catch { /* reporting must never hide the original error */ }
}
