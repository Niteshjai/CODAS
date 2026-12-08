import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { b2bConfig } from '../config/b2bConfig.js'

// Field-level encryption for institution data, with key IDs so keys can be rotated.
//
// Token format:  v1.<keyId>.<iv>.<tag>.<ciphertext>   (base64url parts, AES-256-GCM)
//
// Every value is bound to its context with AES-GCM additional authenticated data, for example
// `org_members.email:<orgId>`. A ciphertext copied into another organisation's row, or into a
// different column, fails to decrypt instead of revealing data across tenants.
//
// Keys come from a KeyProvider. The local provider reads B2B_DATA_KEYS from the environment
// (development / CI). A KMS-backed provider plugs in behind the same interface (Phase 8:
// TODO(verify with vendor docs) for the chosen KMS's envelope-encryption API).

export interface KeyProvider {
  activeKeyId(): string
  getKey(keyId: string): Buffer
}

export const localKeyProvider: KeyProvider = {
  activeKeyId: () => b2bConfig().activeKeyId,
  getKey: (keyId) => {
    const key = b2bConfig().dataKeys.get(keyId)
    if (!key) throw new Error(`Unknown data key "${keyId}"`)
    return key
  },
}

let provider: KeyProvider = localKeyProvider
export function setKeyProvider(p: KeyProvider): void { provider = p }

const b64 = (b: Buffer) => b.toString('base64url')

export function encryptField(plaintext: string, aad: string): string {
  const keyId = provider.activeKeyId()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', provider.getKey(keyId), iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return ['v1', keyId, b64(iv), b64(cipher.getAuthTag()), b64(ct)].join('.')
}

export function decryptField(token: string, aad: string): string {
  const parts = token.split('.')
  if (parts.length !== 5 || parts[0] !== 'v1') throw new Error('Unrecognised encrypted field format')
  const [, keyId, iv, tag, ct] = parts
  const decipher = createDecipheriv('aes-256-gcm', provider.getKey(keyId), Buffer.from(iv, 'base64url'))
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8')
}

/** Key ID a token was encrypted with (for the re-encryption job). */
export function keyIdOf(token: string): string | null {
  const parts = token.split('.')
  return parts.length === 5 && parts[0] === 'v1' ? parts[1] : null
}

/**
 * Keyed, deterministic hash for lookups and pseudonymous identifiers. The purpose is part of the
 * input, so the same value hashed for two purposes gives unrelated results.
 */
export function keyedHash(value: string, purpose: string): string {
  return createHmac('sha256', b2bConfig().hashKey).update(`${purpose}\u0000${value}`).digest('hex')
}

/** keyedHash for binary input (files): same construction, without turning the bytes into a string. */
export function keyedHashBuffer(value: Buffer, purpose: string): string {
  return createHmac('sha256', b2bConfig().hashKey).update(`${purpose}\u0000`).update(value).digest('hex')
}
