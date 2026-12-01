import { createHash } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { ApiError } from './errors.js'
import { encryptField, decryptField } from '../crypto/fieldCrypto.js'
import { withTenant, type TenantContext } from '../tenancy/context.js'

// Idempotency-Key support for every POST under /v1.
//
//   - First request with a key: runs, and its status + body are stored (encrypted) for 24 hours.
//   - Same key, same request: the stored response is replayed (header Idempotent-Replayed: true);
//     the handler does not run again.
//   - Same key, different request: 422 IDEMPOTENCY_KEY_REUSED.
//   - Same key while the first is still running: 409 IDEMPOTENCY_IN_PROGRESS (retry later).
//   - The first request failed with 5xx: the record is dropped so the client can retry.
// Keys are scoped to the org and environment; the header is optional.

const KEY = /^[A-Za-z0-9_.:-]{8,255}$/
const TTL_HOURS = 24

export interface IdempotencyState { key: string; ctx: TenantContext }

const aad = (ctx: TenantContext, key: string) => `idempotency:${ctx.orgId}:${ctx.environment}:${key}`

export function requestHash(req: FastifyRequest): string {
  const body = createHash('sha256').update(req.rawBody ?? Buffer.alloc(0)).digest('hex')
  return createHash('sha256').update(`${req.method}\n${req.url}\n${body}`).digest('hex')
}

/** preHandler step. Returns true when it already sent a response (replay or conflict). */
export async function beginIdempotent(req: FastifyRequest, reply: FastifyReply, ctx: TenantContext, apiKeyId: string): Promise<boolean> {
  if (req.method !== 'POST') return false
  const raw = req.headers['idempotency-key']
  const key = Array.isArray(raw) ? raw[0] : raw
  if (key === undefined) return false
  if (!KEY.test(key)) throw new ApiError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8–255 characters [A-Za-z0-9_.:-]')
  const hash = requestHash(req)

  const outcome = await withTenant(ctx, async client => {
    // Purge this tenant's expired records now and then (cheap, index-backed, tenant-scoped)
    if (Math.random() < 0.02) {
      await client.query(`DELETE FROM b2b.idempotency_keys WHERE expires_at < NOW()`)
    }
    const inserted = await client.query(`
      INSERT INTO b2b.idempotency_keys (org_id, environment, idem_key, api_key_id, request_hash, state, expires_at)
      VALUES ($1, $2, $3, $4, $5, 'in_progress', NOW() + make_interval(hours => $6))
      ON CONFLICT (org_id, environment, idem_key) DO NOTHING
      RETURNING idem_key`, [ctx.orgId, ctx.environment, key, apiKeyId, hash, TTL_HOURS])
    if (inserted.rowCount) return { kind: 'new' as const }

    const existing = (await client.query(
      `SELECT request_hash, state, response_status, response_body_enc, expires_at FROM b2b.idempotency_keys
        WHERE idem_key = $1 FOR UPDATE`, [key])).rows[0]
    if (!existing || new Date(existing.expires_at).getTime() <= Date.now()) {
      // Expired (or vanished): start over with this request
      await client.query(`DELETE FROM b2b.idempotency_keys WHERE idem_key = $1`, [key])
      await client.query(`
        INSERT INTO b2b.idempotency_keys (org_id, environment, idem_key, api_key_id, request_hash, state, expires_at)
        VALUES ($1, $2, $3, $4, $5, 'in_progress', NOW() + make_interval(hours => $6))`,
        [ctx.orgId, ctx.environment, key, apiKeyId, hash, TTL_HOURS])
      return { kind: 'new' as const }
    }
    if (existing.request_hash !== hash) return { kind: 'mismatch' as const }
    if (existing.state === 'in_progress') return { kind: 'in_progress' as const }
    return { kind: 'replay' as const, status: existing.response_status as number, body: decryptField(existing.response_body_enc, aad(ctx, key)) }
  })

  if (outcome.kind === 'mismatch') {
    throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request')
  }
  if (outcome.kind === 'in_progress') {
    reply.header('Retry-After', '1')
    throw new ApiError(409, 'IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed')
  }
  if (outcome.kind === 'replay') {
    reply.header('Idempotent-Replayed', 'true').header('content-type', 'application/json; charset=utf-8')
    await reply.status(outcome.status).send(outcome.body)
    return true
  }
  req.idempotency = { key, ctx }
  return false
}

/** onSend step: store the response for replay, or drop the record after a server error. */
export async function finishIdempotent(req: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<void> {
  const state = req.idempotency
  if (!state) return
  req.idempotency = undefined
  await withTenant(state.ctx, async client => {
    if (reply.statusCode >= 500) {
      await client.query(`DELETE FROM b2b.idempotency_keys WHERE idem_key = $1`, [state.key])
      return
    }
    const body = typeof payload === 'string' ? payload : Buffer.isBuffer(payload) ? payload.toString('utf8') : JSON.stringify(payload ?? null)
    await client.query(`
      UPDATE b2b.idempotency_keys SET state = 'completed', response_status = $2, response_body_enc = $3
       WHERE idem_key = $1`, [state.key, reply.statusCode, encryptField(body, aad(state.ctx, state.key))])
  })
}
