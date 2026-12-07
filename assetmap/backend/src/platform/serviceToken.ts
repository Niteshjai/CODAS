// Short-lived service-to-service tokens (HS256 JWT, node crypto, no extra dependency).
// Claims: iss = calling service, aud = target service, sub = user the call is made for (optional),
// iat / exp, jti. Secret: INTERNAL_SERVICE_SECRET (required in production for split roles; the
// all-in-one process and dev fall back to a random per-process secret, enough for in-process calls).
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { logger } from '../utils/logger'
import { isAllInOneProcess } from '../runtime/role'

export const CLOCK_SKEW_SEC = 30
export const DEFAULT_TOKEN_TTL_SEC = 60

export interface ServiceTokenClaims {
  iss: string
  aud: string
  sub?: string
  iat: number
  exp: number
  jti: string
}

export type ServiceTokenResult =
  | { ok: true; claims: ServiceTokenClaims }
  | { ok: false; reason: 'missing' | 'malformed' | 'bad_signature' | 'expired' | 'wrong_audience' | 'missing_issuer' }

let randomSecret: string | undefined

function secret(): string {
  const configured = process.env.INTERNAL_SERVICE_SECRET
  if (configured) return configured
  if (process.env.NODE_ENV === 'production' && !isAllInOneProcess()) {
    throw new Error('INTERNAL_SERVICE_SECRET is required in production when services run as separate processes')
  }
  if (!randomSecret) {
    randomSecret = randomBytes(32).toString('hex')
    logger.debug('INTERNAL_SERVICE_SECRET not set: using a random per-process secret (cross-process service calls will fail)')
  }
  return randomSecret
}

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64url')
const mac = (data: string) => createHmac('sha256', secret()).update(data).digest()

const HEADER = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))

export function signServiceToken(opts: { from: string; to: string; onBehalfOf?: string; ttlSec?: number }): string {
  const now = Math.floor(Date.now() / 1000)
  const claims: ServiceTokenClaims = {
    iss: opts.from, aud: opts.to, iat: now, exp: now + (opts.ttlSec ?? DEFAULT_TOKEN_TTL_SEC), jti: randomUUID(),
    ...(opts.onBehalfOf ? { sub: opts.onBehalfOf } : {}),
  }
  const data = `${HEADER}.${b64(JSON.stringify(claims))}`
  return `${data}.${b64(mac(data))}`
}

/** Verifies signature, algorithm, audience and expiry (30 s clock skew). Never throws on bad input. */
export function checkServiceToken(token: string | undefined | null, expectedAudience: string): ServiceTokenResult {
  if (!token || typeof token !== 'string') return { ok: false, reason: 'missing' }
  const parts = token.split('.')
  if (parts.length !== 3) return { ok: false, reason: 'malformed' }
  const [h, p, sig] = parts
  let header: any
  try { header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) } catch { return { ok: false, reason: 'malformed' } }
  if (header?.alg !== 'HS256') return { ok: false, reason: 'malformed' }
  const given = Buffer.from(sig, 'base64url')
  const expected = mac(`${h}.${p}`)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature' }
  let claims: any
  try { claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) } catch { return { ok: false, reason: 'malformed' } }
  if (!claims || typeof claims !== 'object' || typeof claims.exp !== 'number') return { ok: false, reason: 'malformed' }
  const now = Math.floor(Date.now() / 1000)
  if (claims.exp + CLOCK_SKEW_SEC < now) return { ok: false, reason: 'expired' }
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_SEC > now) return { ok: false, reason: 'malformed' }
  if (typeof claims.iss !== 'string' || !claims.iss) return { ok: false, reason: 'missing_issuer' }
  if (claims.aud !== expectedAudience) return { ok: false, reason: 'wrong_audience' }
  return { ok: true, claims: claims as ServiceTokenClaims }
}

/** Returns the claims, or throws Error('service token <reason>'). */
export function verifyServiceToken(token: string | undefined | null, expectedAudience: string): ServiceTokenClaims {
  const r = checkServiceToken(token, expectedAudience)
  if (!r.ok) throw new Error(`service token ${r.reason}`)
  return r.claims
}
