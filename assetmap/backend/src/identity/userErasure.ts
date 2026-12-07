// Identity's side of account deletion (saga described in platform/erasure.ts).
//
//   requestUserErasure   the delete-account request: one transaction that marks the user, revokes
//                        sessions, records the saga row and publishes identity.user_erasure_requested
//   erasureAckSubscription  consumes <service>.user_data_erased / user_erasure_failed, advances the
//                        stages and, after the last one, deletes identity's own rows and the user
//   reconcileStalledErasures  republishes a stage that made no progress (a consumer group that was
//                        down, a message that reached the DLQ); also the no-Redis driver
//   isDeletionPending    login / token issue refuse a user that is being erased
//
// Without Redis there is no bus: requestUserErasure then runs the erasers in this process, stage by
// stage, through the same handlers (see runErasureInProcess).
import type { PoolClient } from 'pg'
import { pool, isRedisAvailable } from '../db/connection'
import { publishEvent, type BusEvent } from '../platform/events'
import type { SubscriptionSpec } from '../platform/subscriptions'
import {
  ERASURE_COMPLETED, ERASURE_REQUESTED, ERASURE_SERVICES, ERASURE_STAGES, ERASER_CONSUMER,
  dataErasedType, erasureFailedType, safeReason,
} from '../platform/erasure'
import { sessionStore } from '../services/sessionStore'
import { auditLogger } from '../services/auditLogger'
import { logger } from '../utils/logger'

/** Thrown by token issue for a user whose erasure is under way. statusCode makes the error handler answer 403. */
export class AccountDeletionPendingError extends Error {
  readonly statusCode = 403
  readonly code = 'ACCOUNT_DELETION_PENDING'
  constructor() { super('This account is being deleted and can no longer be used') }
}

export function isAccountDeletionPending(err: unknown): err is AccountDeletionPendingError {
  return err instanceof AccountDeletionPendingError
}

/** True while the user has deletion_requested_at set (false for an unknown user). */
export async function isDeletionPending(userId: string): Promise<boolean> {
  const r = await pool.query('SELECT deletion_requested_at FROM users WHERE id = $1', [userId])
  return r.rows.length > 0 && r.rows[0].deletion_requested_at !== null
}

/** True when an account with this Aadhaar hash exists and its deletion is still under way. */
export async function isDeletionPendingForAadhaar(aadhaarHash: string): Promise<boolean> {
  const r = await pool.query(
    'SELECT 1 FROM users WHERE aadhaar_hash = $1 AND deletion_requested_at IS NOT NULL LIMIT 1', [aadhaarHash])
  return r.rows.length > 0
}

/** User-facing text for sign-in or sign-up while an account's deletion is still finishing. */
export const DELETION_PENDING_MESSAGE =
  'This account is being deleted. Please try again in a few minutes to sign up afresh.'

export async function assertNotDeletionPending(userId: string): Promise<void> {
  if (await isDeletionPending(userId)) throw new AccountDeletionPendingError()
}

export type ErasureRequestResult = 'started' | 'already_in_progress' | 'not_found'

export interface ErasureRequestMeta { ip?: string; userAgent?: string }

/**
 * Starts the erasure of a user. Idempotent: a second request while one is under way (or after it
 * finished and the user row is gone) changes nothing. The deletion is durable once this commits;
 * with Redis the rest happens on the bus, without it in this process before returning.
 */
export async function requestUserErasure(userId: string, meta: ErasureRequestMeta = {}): Promise<ErasureRequestResult> {
  const client = await pool.connect()
  let result = 'started' as ErasureRequestResult
  try {
    await client.query('BEGIN')
    const user = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId])
    if (user.rows.length === 0) {
      await client.query('COMMIT')
      return 'not_found'
    }
    const existing = await client.query('SELECT 1 FROM user_erasures WHERE user_id = $1', [userId])
    if (existing.rows.length > 0) {
      await client.query('COMMIT')
      result = 'already_in_progress'
    } else {
      const services = [...ERASURE_STAGES[0]]
      await client.query('UPDATE users SET deletion_requested_at = now() WHERE id = $1', [userId])
      await client.query('DELETE FROM sessions WHERE user_id = $1', [userId])
      await client.query('DELETE FROM refresh_tokens WHERE user_id = $1', [userId])
      await client.query('DELETE FROM pending_2fa_sessions WHERE user_id = $1', [userId])
      await client.query('INSERT INTO user_erasures (user_id, stage, pending) VALUES ($1, 1, $2)', [userId, services])
      await publishEvent(client, 'identity', {
        type: ERASURE_REQUESTED, aggregateId: userId, payload: { userId, stage: 1, services },
      })
      await client.query('COMMIT')
      result = 'started'
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }

  // Log the user out everywhere now (outside the transaction: the store is Redis, not Postgres)
  try {
    await sessionStore.revokeAllForUser(userId)
  } catch (err) {
    logger.error('Session revoke after deletion request failed', { userId, error: (err as Error).message })
  }
  if (result === 'started') {
    await auditLogger.log(userId, 'USER_DELETION_REQUESTED', 'users', userId, meta.ip, meta.userAgent)
    logger.info('User erasure requested', { userId })
  }
  if (!isRedisAvailable()) {
    await runErasureInProcess(userId).catch((err) =>
      logger.error('In-process erasure failed, the reconciler will retry', { userId, error: safeReason(err) }))
  }
  return result
}

// ─── identity's own rows ──────────────────────────────────────────────────────

// The B2B gateway's b2b_user_consents rows (no FK to users) are not deleted here: the gateway
// consumes identity.user_erasure_requested itself (b2b_gateway/src/workers/userErasure.ts) and
// sweeps rows of users that no longer exist through /internal/identity/users/exists.
const IDENTITY_STEPS = [
  'DELETE FROM sessions WHERE user_id = $1',
  'DELETE FROM refresh_tokens WHERE user_id = $1',
  'DELETE FROM pending_2fa_sessions WHERE user_id = $1',
  'DELETE FROM two_factor_backup_codes WHERE user_id = $1',
  'DELETE FROM two_factor_audit_log WHERE user_id = $1',
  'DELETE FROM trusted_devices WHERE user_id = $1',
  'DELETE FROM user_two_factor WHERE user_id = $1',
  'DELETE FROM users WHERE id = $1',
]

async function deleteIdentityRows(client: PoolClient, userId: string): Promise<void> {
  for (const sql of IDENTITY_STEPS) await client.query(sql, [userId])
}

// ─── consuming acknowledgements ───────────────────────────────────────────────

function ackFields(event: BusEvent): { userId: string; stage: number; service: string } | null {
  const { userId, stage } = event.payload as { userId?: unknown; stage?: unknown }
  if (typeof userId !== 'string' || typeof stage !== 'number') return null
  return { userId, stage, service: event.type.split('.')[0] }
}

/** Handles `<service>.user_data_erased`. Idempotent: unknown, finished or stale (other stage) erasures are ignored. */
export async function handleDataErased(event: BusEvent, client: PoolClient): Promise<void> {
  const f = ackFields(event)
  if (!f) throw new Error('malformed user_data_erased event')
  const row = (await client.query('SELECT stage, pending, completed_at FROM user_erasures WHERE user_id = $1 FOR UPDATE', [f.userId])).rows[0]
  if (!row || row.completed_at || row.stage !== f.stage) return
  const pending = (row.pending as string[]).filter((s) => s !== f.service)
  if (pending.length > 0) {
    await client.query('UPDATE user_erasures SET pending = $2, updated_at = now(), last_error = NULL WHERE user_id = $1', [f.userId, pending])
    return
  }
  const next = ERASURE_STAGES[f.stage] // stages are 1-based, so index f.stage is the next one
  if (next) {
    const services = [...next]
    await client.query(
      'UPDATE user_erasures SET stage = $2, pending = $3, updated_at = now(), last_error = NULL WHERE user_id = $1',
      [f.userId, f.stage + 1, services])
    await publishEvent(client, 'identity', {
      type: ERASURE_REQUESTED, aggregateId: f.userId, payload: { userId: f.userId, stage: f.stage + 1, services },
    })
    return
  }
  // Last stage done: identity deletes its own rows and the user, last
  await deleteIdentityRows(client, f.userId)
  await client.query(
    "UPDATE user_erasures SET pending = '{}', completed_at = now(), updated_at = now(), last_error = NULL WHERE user_id = $1", [f.userId])
  await publishEvent(client, 'identity', { type: ERASURE_COMPLETED, aggregateId: f.userId, payload: { userId: f.userId } })
  try { await sessionStore.revokeAllForUser(f.userId) } catch { /* the request already revoked them */ }
  await auditLogger.log(f.userId, 'USER_DATA_DELETED', 'users', f.userId)
  logger.info('User data deleted (right to erasure)', { userId: f.userId })
}

/** Handles `<service>.user_erasure_failed`: records the reason; the consumer's redelivery does the retrying. */
export async function handleErasureFailed(event: BusEvent, client: PoolClient): Promise<void> {
  const f = ackFields(event)
  if (!f) throw new Error('malformed user_erasure_failed event')
  const reason = String((event.payload as { reason?: unknown }).reason ?? 'unknown').slice(0, 200)
  await client.query(
    `UPDATE user_erasures SET last_error = $2, attempts = attempts + 1
      WHERE user_id = $1 AND stage = $3 AND completed_at IS NULL`,
    [f.userId, `${f.service}: ${reason}`, f.stage])
}

export const ACK_CONSUMER = 'user-erasure-acks'

export function erasureAckSubscription(): SubscriptionSpec {
  return {
    service: 'identity',
    consumer: ACK_CONSUMER,
    types: [...ERASURE_SERVICES.map(dataErasedType), ...ERASURE_SERVICES.map(erasureFailedType)],
    startFrom: '0',
    handler: async (event, client) => {
      if (event.type.endsWith('.user_erasure_failed')) return handleErasureFailed(event, client)
      return handleDataErased(event, client)
    },
  }
}

// ─── reconciler, in-process driver, status ───────────────────────────────────

export interface ErasureStatus {
  userId: string
  requestedAt: Date
  updatedAt: Date
  stage: number
  pending: string[]
  completedAt: Date | null
  attempts: number
  lastError: string | null
}

const toStatus = (r: any): ErasureStatus => ({
  userId: r.user_id, requestedAt: r.requested_at, updatedAt: r.updated_at, stage: r.stage,
  pending: r.pending, completedAt: r.completed_at, attempts: r.attempts, lastError: r.last_error,
})

/** Erasures that are not complete, optionally only those without progress for `olderThanMinutes`. Ids only, no PII. */
export async function listIncompleteErasures(olderThanMinutes = 0, userId?: string): Promise<ErasureStatus[]> {
  const r = await pool.query(
    `SELECT * FROM user_erasures
      WHERE completed_at IS NULL AND updated_at <= now() - make_interval(mins => $1::int)
        AND ($2::uuid IS NULL OR user_id = $2::uuid)
      ORDER BY requested_at`, [olderThanMinutes, userId ?? null])
  return r.rows.map(toStatus)
}

export async function getErasureStatus(userId: string): Promise<ErasureStatus | null> {
  const r = await pool.query('SELECT * FROM user_erasures WHERE user_id = $1', [userId])
  return r.rows[0] ? toStatus(r.rows[0]) : null
}

/**
 * For every erasure without progress for `stalledMs`: republish the current stage for the services
 * still pending (erasers are idempotent), or, without Redis, run it in this process. Returns the
 * number of erasures touched. Logs an error for each so a stuck one is visible.
 */
export async function reconcileStalledErasures(stalledMs = 10 * 60 * 1000): Promise<number> {
  const stalled = await listIncompleteErasures(Math.max(0, Math.ceil(stalledMs / 60000)))
  for (const e of stalled) {
    logger.error('User erasure stalled', { userId: e.userId, stage: e.stage, pending: e.pending, lastError: e.lastError })
    if (!isRedisAvailable()) {
      await runErasureInProcess(e.userId).catch((err) =>
        logger.error('In-process erasure failed', { userId: e.userId, error: safeReason(err) }))
      continue
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await publishEvent(client, 'identity', {
        type: ERASURE_REQUESTED, aggregateId: e.userId, payload: { userId: e.userId, stage: e.stage, services: e.pending },
      })
      await client.query('UPDATE user_erasures SET updated_at = now() WHERE user_id = $1', [e.userId])
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined)
      logger.error('Could not republish stalled erasure', { userId: e.userId, error: safeReason(err) })
    } finally {
      client.release()
    }
  }
  return stalled.length
}

/**
 * Runs the saga in this process, for a deployment without Redis (development): each pending
 * service's eraser handler runs in its own transaction, then identity's handler records it, exactly
 * as the consumers would. Events they publish stay in the outboxes (never relayed without Redis;
 * if Redis arrives later they are replayed and ignored as stale or no-ops).
 */
export async function runErasureInProcess(userId: string): Promise<void> {
  // Only services whose code is in this process can be erased in-process (all of them under SERVICE=all)
  const EVENT_SUBSCRIPTIONS = (await import('../runtime/registry')).eventSubscriptions()
  for (let guard = 0; guard < ERASURE_STAGES.length + 2; guard++) {
    const st = await getErasureStatus(userId)
    if (!st || st.completedAt) return
    for (const service of st.pending) {
      const loaders = EVENT_SUBSCRIPTIONS[service as keyof typeof EVENT_SUBSCRIPTIONS] ?? []
      let spec: SubscriptionSpec | undefined
      for (const load of loaders) {
        const loaded = await load()
        spec = (Array.isArray(loaded) ? loaded : [loaded]).find((s) => s.consumer === ERASER_CONSUMER)
        if (spec) break
      }
      if (!spec) throw new Error(`no eraser registered for service ${service}`)
      const request = syntheticEvent(ERASURE_REQUESTED, 'identity', { userId, stage: st.stage, services: [service] })
      try {
        await inTransaction((c) => spec!.handler(request, c))
      } catch (err) {
        // No bus to carry user_erasure_failed: record it directly
        await pool.query(
          'UPDATE user_erasures SET last_error = $2, attempts = attempts + 1 WHERE user_id = $1',
          [userId, `${service}: ${safeReason(err)}`]).catch(() => undefined)
        throw err
      }
      const ack = syntheticEvent(dataErasedType(service), service, { userId, stage: st.stage })
      await inTransaction((c) => handleDataErased(ack, c))
    }
  }
}

function syntheticEvent(type: string, producer: string, payload: Record<string, unknown>): BusEvent {
  return { id: 'in-process', type, aggregateId: String(payload.userId), payload, occurredAt: new Date().toISOString(), producer }
}

async function inTransaction(fn: (c: PoolClient) => Promise<void>): Promise<void> {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    await fn(c)
    await c.query('COMMIT')
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    c.release()
  }
}
