import { createHmac, timingSafeEqual } from 'node:crypto'
import { randomBase62 } from '../auth/apiKeyFormat.js'

// Webhook signatures (documented for partners in docs/webhooks.md):
//
//   X-AssetMap-Timestamp: <unix seconds>
//   X-AssetMap-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>[,v1=<...>]
//
// During a secret rotation both the new and the previous secret sign, so a partner verifying with
// either keeps working. Partners should compare in constant time and reject timestamps more than
// 5 minutes old (replay protection); X-AssetMap-Event-Id lets them drop duplicates.

export const SIGNATURE_TOLERANCE_S = 300

export function generateWebhookSecret(): string {
  return `whsec_${randomBase62(40)}`
}

export function sign(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
}

export function signatureHeader(secrets: string[], timestamp: number, body: string): string {
  return secrets.map(s => `v1=${sign(s, timestamp, body)}`).join(',')
}

/** Reference verifier (what a partner implements). */
export function verifyWebhook(secret: string, headers: { timestamp: string; signature: string }, body: string, nowS = Math.floor(Date.now() / 1000)): boolean {
  const ts = Number(headers.timestamp)
  if (!Number.isInteger(ts) || Math.abs(nowS - ts) > SIGNATURE_TOLERANCE_S) return false
  const expected = Buffer.from(sign(secret, ts, body), 'hex')
  return headers.signature.split(',').some(part => {
    const [scheme, hex] = part.trim().split('=')
    if (scheme !== 'v1' || !/^[0-9a-f]{64}$/.test(hex ?? '')) return false
    return timingSafeEqual(Buffer.from(hex, 'hex'), expected)
  })
}
