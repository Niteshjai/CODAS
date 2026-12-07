import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import { ApiError } from '../http/errors.js'

// Console passwords: scrypt (memory-hard, built into Node), stored as
//   scrypt$<N>$<r>$<p>$<salt b64url>$<hash b64url>
// so the cost can be raised later without breaking existing hashes (needsRehash).

const N = 1 << 15, R = 8, P = 1, KEYLEN = 32
const MAXMEM = 128 * N * R * 2

function scrypt(password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCb(password.normalize('NFKC'), salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))))
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const hash = await scrypt(password, salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM })
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [n, r, p] = parts.slice(1, 4).map(Number)
  if (![n, r, p].every(Number.isInteger) || n > 1 << 20 || r > 32 || p > 16) return false
  const expected = Buffer.from(parts[5], 'base64url')
  const actual = await scrypt(password, Buffer.from(parts[4], 'base64url'), expected.length, { N: n, r, p, maxmem: 128 * n * r * 2 })
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** A real hash of nothing, so a sign-in for an unknown email costs the same time as a real one. */
let dummy: Promise<string> | null = null
export async function burnPasswordCheck(password: string): Promise<void> {
  dummy ??= hashPassword(randomBytes(12).toString('hex'))
  await verifyPassword(password, await dummy)
}

export const MIN_PASSWORD = 12
export const MAX_PASSWORD = 128

/**
 * Length-based policy (NIST SP 800-63B style): 12–128 characters, not mostly one character,
 * not the email or its local part. No composition rules and no forced expiry.
 */
export function assertPasswordPolicy(password: unknown, email: string): asserts password is string {
  if (typeof password !== 'string' || [...password].length < MIN_PASSWORD || [...password].length > MAX_PASSWORD) {
    throw new ApiError(400, 'WEAK_PASSWORD', `Password must be ${MIN_PASSWORD}–${MAX_PASSWORD} characters`)
  }
  const lower = password.toLowerCase()
  const local = email.split('@')[0]
  if (lower === email || (local.length >= 4 && lower.includes(local))) {
    throw new ApiError(400, 'WEAK_PASSWORD', 'Password must not contain your email address')
  }
  if (new Set(lower).size < 5) throw new ApiError(400, 'WEAK_PASSWORD', 'Password is too repetitive')
}
