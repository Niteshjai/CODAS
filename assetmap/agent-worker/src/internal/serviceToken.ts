import { createHmac, randomUUID } from 'node:crypto'

// Signs the short-lived service-to-service token the backend's /internal/* routes require.
// Port of the signing half of backend/src/platform/serviceToken.ts (HS256 JWT: iss = calling
// service, aud = target service, sub = user the call is for, iat/exp, jti); keep the two compatible.
// The worker only signs, it never verifies.

export const SERVICE_NAME = 'agent-worker'
const TOKEN_TTL_SEC = 60
const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64url')

export function signServiceToken(opts: {
  secret: string; to: string; onBehalfOf?: string; from?: string; now?: number
}): string {
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  const claims = {
    iss: opts.from ?? SERVICE_NAME, aud: opts.to, iat: now, exp: now + TOKEN_TTL_SEC, jti: randomUUID(),
    ...(opts.onBehalfOf ? { sub: opts.onBehalfOf } : {}),
  }
  const data = `${HEADER}.${b64(JSON.stringify(claims))}`
  return `${data}.${b64(createHmac('sha256', opts.secret).update(data).digest())}`
}
