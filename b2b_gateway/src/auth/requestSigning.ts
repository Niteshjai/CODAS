import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { ApiError } from '../http/errors.js'
import { decryptField } from '../crypto/fieldCrypto.js'
import { redis, withRedisDeadline } from '../db/redisSafe.js'
import { signingAad, type ApiKeyRecord } from './apiKeys.js'

// Optional HMAC request signing (per key: signing_required).
//
//   X-AssetMap-Timestamp: <unix seconds>
//   X-AssetMap-Nonce:     <16-64 chars [A-Za-z0-9_-], unique per request>
//   X-AssetMap-Signature: v1=<hex HMAC-SHA256(signing secret, string-to-sign)>
//
//   string-to-sign = "v1\n" + timestamp + "\n" + nonce + "\n" + METHOD + "\n" +
//                    path-with-query + "\n" + hex(SHA-256(raw body bytes))
//
// Replay protection: the timestamp must be within 5 minutes, and each nonce is accepted once per
// key (remembered for 10 minutes, longer than the timestamp window). If Redis cannot record the
// nonce, the request is refused (fail closed): replay protection cannot be guaranteed.

export const SIGNATURE_SKEW_SECONDS = 300
const NONCE_TTL_SECONDS = 600
const NONCE = /^[A-Za-z0-9_-]{16,64}$/

export function stringToSign(p: { timestamp: string; nonce: string; method: string; pathWithQuery: string; body: Buffer }): string {
  const bodyHash = createHash('sha256').update(p.body).digest('hex')
  return ['v1', p.timestamp, p.nonce, p.method.toUpperCase(), p.pathWithQuery, bodyHash].join('\n')
}

/** For SDKs, tests and docs: the signature header value. */
export function signRequest(secret: string, p: Parameters<typeof stringToSign>[0]): string {
  return `v1=${createHmac('sha256', secret).update(stringToSign(p)).digest('hex')}`
}

const header = (headers: Record<string, unknown>, name: string): string | undefined => {
  const v = headers[name]
  return Array.isArray(v) ? v[0] : (v as string | undefined)
}

export async function verifyRequestSignature(record: ApiKeyRecord, req: {
  method: string; url: string; headers: Record<string, unknown>; rawBody?: Buffer
}, nowSeconds = Math.floor(Date.now() / 1000)): Promise<void> {
  const timestamp = header(req.headers, 'x-assetmap-timestamp')
  const nonce = header(req.headers, 'x-assetmap-nonce')
  const signature = header(req.headers, 'x-assetmap-signature')
  if (!timestamp || !nonce || !signature) {
    throw new ApiError(401, 'SIGNATURE_REQUIRED', 'This API key requires signed requests (X-AssetMap-Timestamp, X-AssetMap-Nonce, X-AssetMap-Signature)')
  }
  if (!/^\d{9,11}$/.test(timestamp) || Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_SKEW_SECONDS) {
    throw new ApiError(401, 'SIGNATURE_TIMESTAMP_INVALID', `X-AssetMap-Timestamp must be the current Unix time (±${SIGNATURE_SKEW_SECONDS}s)`)
  }
  if (!NONCE.test(nonce)) throw new ApiError(401, 'SIGNATURE_INVALID', 'X-AssetMap-Nonce must be 16–64 characters [A-Za-z0-9_-]')
  const m = /^v1=([0-9a-f]{64})$/.exec(signature)
  if (!m || !record.signingSecretEnc) throw new ApiError(401, 'SIGNATURE_INVALID', 'Request signature is invalid')

  const secret = decryptField(record.signingSecretEnc, signingAad(record.keyId))
  const expected = createHmac('sha256', secret)
    .update(stringToSign({ timestamp, nonce, method: req.method, pathWithQuery: req.url, body: req.rawBody ?? Buffer.alloc(0) }))
    .digest()
  const given = Buffer.from(m[1], 'hex')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new ApiError(401, 'SIGNATURE_INVALID', 'Request signature is invalid')
  }

  // Only a correctly signed request may consume its nonce
  const stored = await withRedisDeadline(() => redis.set(`b2b:nonce:${record.keyId}:${nonce}`, '1', 'EX', NONCE_TTL_SECONDS, 'NX'), 1000)
  if (stored === undefined) throw new ApiError(503, 'SIGNATURE_CHECK_UNAVAILABLE', 'Signed requests cannot be verified right now. Retry shortly.')
  if (stored !== 'OK') throw new ApiError(401, 'REPLAY_DETECTED', 'This nonce has already been used')
}
