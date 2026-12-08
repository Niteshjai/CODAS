import { randomBytes, timingSafeEqual } from 'node:crypto'
import { keyedHash } from '../crypto/fieldCrypto.js'
import type { Environment } from '../tenancy/context.js'

// API key format:  am_<live|test>_<publicId 12>_<secret 40>      (base62)
//   am_live_ = production, am_test_ = sandbox
//   publicId (~71 bits) identifies the key and is safe to show and log
//   secret   (~238 bits) is never stored: only a keyed HMAC of the whole key is
//
// The HMAC key (B2B_HASH_KEY) lives outside the database, so a database leak alone does not
// allow offline checking of guessed keys.

export const SCOPES = ['assets:read', 'cashflow:read', 'score:read', 'estate:read', 'consent:write', 'data:write', 'webhooks:manage', 'audit:read', 'statements:read', 'statements:write'] as const
export type Scope = typeof SCOPES[number]
export const isScope = (s: string): s is Scope => (SCOPES as readonly string[]).includes(s)

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const KEY_RE = /^am_(live|test)_([A-Za-z0-9]{12})_([A-Za-z0-9]{40})$/

/** Unbiased base62 (rejection sampling). */
export function randomBase62(length: number): string {
  let out = ''
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte < 248) out += ALPHABET[byte % 62]     // 248 = 4 * 62
      if (out.length === length) break
    }
  }
  return out
}

export const envPrefix = (environment: Environment) => (environment === 'production' ? 'am_live' : 'am_test')

export function generateApiKey(environment: Environment): { apiKey: string; publicId: string; prefix: string; keyHash: string } {
  const publicId = randomBase62(12)
  const apiKey = `${envPrefix(environment)}_${publicId}_${randomBase62(40)}`
  return { apiKey, publicId, prefix: `${envPrefix(environment)}_${publicId}`, keyHash: hashApiKey(apiKey) }
}

export function parseApiKey(raw: string): { environment: Environment; publicId: string } | null {
  const m = KEY_RE.exec(raw)
  if (!m) return null
  return { environment: m[1] === 'live' ? 'production' : 'sandbox', publicId: m[2] }
}

export function hashApiKey(apiKey: string): string {
  return keyedHash(apiKey, 'api-key')
}

/** Constant-time comparison of two hex digests. */
export function hashesMatch(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}
