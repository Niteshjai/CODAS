import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { ApiError } from '../http/errors.js'
import { beginIdempotent, finishIdempotent, type IdempotencyState } from '../http/idempotency.js'
import { authenticate, type Principal } from '../auth/strategies.js'
import { ipAllowed } from '../auth/ipAllowlist.js'
import { verifyRequestSignature } from '../auth/requestSigning.js'
import { checkRateLimit } from '../auth/rateLimit.js'
import { meterApiCall } from '../billing/meter.js'
import { touchKeyUsage, type ApiKeyRecord } from '../auth/apiKeys.js'
import type { Scope } from '../auth/apiKeyFormat.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { redis, withRedisDeadline } from '../db/redisSafe.js'
import { assertOrgCanAccess } from '../tenancy/orgAccess.js'
import { tenantContext, withTenant, type TenantContext } from '../tenancy/context.js'
import { b2bConfig } from '../config/b2bConfig.js'
import { parseUpload } from '../statements/multipart.js'

// The request pipeline for every /v1 route, in order:
//   1. authenticate (API key; mTLS-ready strategy chain)    401
//   2. IP allowlist of the key                               403 IP_NOT_ALLOWED
//   3. organisation status and environment                   403 ORG_SUSPENDED / ...
//   4. request signature, when the key requires it           401 SIGNATURE_* / REPLAY_DETECTED
//   5. route scope (config.scopes)                           403 INSUFFICIENT_SCOPE
//   6. rate limit and daily quota                            429 (+ X-RateLimit-*, X-Quota-*)
//   7. Idempotency-Key for POST                              replay / 409 / 422
// Handlers then get request.tenant (org + environment from the KEY, never from the request)
// and request.principal.

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer
    principal?: Principal
    tenant?: TenantContext
    idempotency?: IdempotencyState
  }
  interface FastifyContextConfig {
    scopes?: Scope[]
    /** Serve without authentication. Only for the OpenAPI document. */
    public?: boolean
    /** Marks a /v1 route deprecated: Deprecation, Sunset and Link headers on every response. */
    deprecated?: { since: string; sunset: string; link: string }
    /** OpenAPI overrides for responses that are not JSON (e.g. a PDF). */
    openapiResponses?: Record<string, unknown>
    /** Accept multipart/form-data on this route (file uploads); every other /v1 route still accepts JSON only */
    multipart?: boolean
    /** OpenAPI request body for a route without schema.body (multipart uploads) */
    openapiRequestBody?: Record<string, unknown>
  }
}

const BODY_LIMIT = 1024 * 1024

function safeJsonParse(text: string): unknown {
  return JSON.parse(text, (key, value) => {
    if (key === '__proto__' || (key === 'constructor' && value && typeof value === 'object' && 'prototype' in value)) {
      throw Object.assign(new Error('Forbidden property in JSON body'), { statusCode: 400 })
    }
    return value
  })
}

/** Security-relevant rejections of a real key go to that org's audit log (throttled per minute). */
async function auditRejection(record: ApiKeyRecord, req: FastifyRequest, code: string): Promise<void> {
  const first = await withRedisDeadline(() => redis.set(`b2b:authrej:${record.keyId}:${code}`, '1', 'EX', 60, 'NX'))
  if (first !== 'OK') return
  try {
    await withTenant(tenantContext(record.orgId, record.environment), c => appendAuditEvent(c, record.orgId, {
      action: 'auth.rejected', actorType: 'api_key', actorId: record.keyId, apiKeyId: record.keyId,
      environment: record.environment, requestId: req.id, sourceIp: req.ip ?? null, metadata: { reason: code },
    }))
  } catch (err) {
    req.log.warn({ err: (err as Error).message }, 'could not audit an auth rejection')
  }
}

export function applyV1Pipeline(app: FastifyInstance): void {
  // Keep the exact bytes: request signatures and idempotency hash the raw body
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: BODY_LIMIT }, (req, body, done) => {
    const buf = body as Buffer
    req.rawBody = buf
    if (!buf.length) return done(null, undefined)
    try {
      done(null, safeJsonParse(buf.toString('utf8')))
    } catch (err) {
      done(Object.assign(err as Error, { statusCode: 400 }), undefined)
    }
  })

  // Multipart uploads (statements) on routes that opt in with config.multipart. Same rule as JSON: the
  // exact bytes go to request.rawBody (signing and idempotency hash them), then the buffered body is parsed.
  // The cap is the file limit plus form overhead; busboy enforces the file limit itself.
  const multipartLimit = () => b2bConfig().statements.maxFileBytes + 1024 * 1024
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: multipartLimit() }, (req, body, done) => {
    const buf = body as Buffer
    req.rawBody = buf
    if (!req.routeOptions.config?.multipart) return done(Object.assign(new Error('Unsupported media type'), { statusCode: 415 }), undefined)
    parseUpload(buf, String(req.headers['content-type']), { maxFileBytes: b2bConfig().statements.maxFileBytes })
      .then(parts => done(null, parts), err => done(err as Error, undefined))
  })
  // Before the body is read: a multipart body on a JSON route is refused outright, and an upload must
  // come with a valid API key and a declared length within the limit, so nobody buffers 20 MB for free.
  app.addHook('preParsing', async (req: FastifyRequest, _reply: FastifyReply, payload) => {
    const type = String(req.headers['content-type'] ?? '')
    if (!type.toLowerCase().startsWith('multipart/form-data')) return payload
    if (!req.routeOptions.config?.multipart) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'This endpoint accepts application/json')
    await authenticate(req)
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > multipartLimit()) {
      throw new ApiError(413, 'FILE_TOO_LARGE', `The upload is larger than the ${Math.floor(b2bConfig().statements.maxFileBytes / 1024 / 1024)} MB limit`)
    }
    return payload
  })

  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.routeOptions.config?.public) return
    let record: ApiKeyRecord | undefined
    try {
      const principal = await authenticate(req)
      record = principal.record
      const ctx = tenantContext(principal.orgId, principal.environment)

      if (!ipAllowed(req.ip, record.ipAllowlist)) {
        throw new ApiError(403, 'IP_NOT_ALLOWED', 'Requests with this API key are not allowed from this IP address')
      }
      await assertOrgCanAccess(ctx)
      if (record.signingRequired) await verifyRequestSignature(record, { method: req.method, url: req.url, headers: req.headers, rawBody: req.rawBody })

      const needed = req.routeOptions.config?.scopes ?? []
      const missing = needed.filter(s => !principal.scopes.includes(s))
      if (missing.length) {
        throw new ApiError(403, 'INSUFFICIENT_SCOPE', `This API key lacks the scope${missing.length > 1 ? 's' : ''} ${missing.join(', ')}`, { required: needed })
      }

      const rl = await checkRateLimit(ctx, principal.keyId)
      if (!rl.degraded) {
        reply.header('X-RateLimit-Limit', String(rl.limit))
          .header('X-RateLimit-Remaining', String(rl.remaining))
          .header('X-RateLimit-Reset', String(rl.resetSeconds))
          .header('X-Quota-Limit', String(rl.quotaLimit))
          .header('X-Quota-Remaining', String(rl.quotaRemaining))
          .header('X-Quota-Reset', String(rl.quotaResetSeconds))
      } else {
        req.log.warn('rate limiter unavailable: request allowed without limits')
      }
      if (!rl.allowed) {
        reply.header('Retry-After', String(rl.retryAfterSeconds ?? 60))
        if (rl.exceeded === 'month') {
          throw new ApiError(402, 'PLAN_LIMIT_REACHED', `The plan's monthly API call allowance (${rl.monthlyCap}) is used up. Ask AssetMap to change the plan.`, { meter: 'api_calls', limit: rl.monthlyCap })
        }
        throw rl.exceeded === 'quota'
          ? new ApiError(429, 'QUOTA_EXCEEDED', 'The daily request quota for this environment is used up', { resetsInSeconds: rl.quotaResetSeconds })
          : new ApiError(429, 'RATE_LIMIT_EXCEEDED', `Too many requests (${rl.exceeded === 'org' ? 'organisation' : 'API key'} limit). Retry after ${rl.retryAfterSeconds}s.`)
      }

      req.principal = principal
      req.tenant = ctx
      void touchKeyUsage(record).catch(() => {})

      if (await beginIdempotent(req, reply, ctx, principal.keyId)) return reply
    } catch (err) {
      const known = record ?? (err as { keyRecord?: ApiKeyRecord }).keyRecord
      if (known && err instanceof ApiError && ['IP_NOT_ALLOWED', 'SIGNATURE_REQUIRED', 'SIGNATURE_INVALID', 'SIGNATURE_TIMESTAMP_INVALID', 'REPLAY_DETECTED', 'API_KEY_REVOKED', 'API_KEY_EXPIRED'].includes(err.code)) {
        await auditRejection(known, req, err.code)
      }
      throw err
    }
  })

  // Count every authenticated call after the response (batched; see meterApiCall)
  app.addHook('onResponse', async (req, reply) => {
    if (!req.tenant || req.routeOptions.config?.public) return
    const operation = (req.routeOptions.schema as { operationId?: string } | undefined)?.operationId ?? `${req.method} ${req.routeOptions.url ?? 'unknown'}`
    meterApiCall(req.tenant, operation, reply.statusCode)
  })

  app.addHook('onSend', async (req, reply, payload) => {
    const dep = req.routeOptions.config?.deprecated
    if (dep) {
      // RFC 9745 (Deprecation: @<unix seconds>), RFC 8594 (Sunset: HTTP-date), and a link to the migration notes
      reply.header('Deprecation', `@${Math.floor(Date.parse(dep.since) / 1000)}`)
        .header('Sunset', new Date(dep.sunset).toUTCString())
        .header('Link', `<${dep.link}>; rel="deprecation"`)
    }
    if (req.idempotency) await finishIdempotent(req, reply, payload)
    return payload
  })
}
