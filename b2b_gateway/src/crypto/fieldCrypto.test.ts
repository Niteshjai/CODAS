import 'dotenv/config'
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { encryptField, decryptField, keyIdOf, keyedHash, setKeyProvider, localKeyProvider, type KeyProvider } from './fieldCrypto.js'
import { findPii } from '../privacy/piiGuard.js'

afterEach(() => setKeyProvider(localKeyProvider))

test('round trip, with a fresh IV every time', () => {
  const a = encryptField('person@example.test', 'org_members.email:org-1')
  const b = encryptField('person@example.test', 'org_members.email:org-1')
  assert.notEqual(a, b)
  assert.equal(decryptField(a, 'org_members.email:org-1'), 'person@example.test')
  assert.ok(!a.includes('example'))
})

test('a ciphertext moved to another org or column does not decrypt', () => {
  const token = encryptField('person@example.test', 'org_members.email:org-A')
  assert.throws(() => decryptField(token, 'org_members.email:org-B'))
  assert.throws(() => decryptField(token, 'customers.ref:org-A'))
})

test('tampered or malformed tokens are rejected', () => {
  const token = encryptField('x', 'ctx')
  const parts = token.split('.')
  parts[4] = Buffer.from('tampered').toString('base64url')
  assert.throws(() => decryptField(parts.join('.'), 'ctx'))
  assert.throws(() => decryptField('iv:tag:ct', 'ctx'), /format/)
})

test('rotation: new values use the active key, old values still decrypt', () => {
  const keys = new Map([['k1', randomBytes(32)], ['k2', randomBytes(32)]])
  let active = 'k1'
  const provider: KeyProvider = {
    activeKeyId: () => active,
    getKey: (id) => { const k = keys.get(id); if (!k) throw new Error(`Unknown data key "${id}"`); return k },
  }
  setKeyProvider(provider)
  const old = encryptField('secret', 'ctx')
  active = 'k2'
  const fresh = encryptField('secret', 'ctx')
  assert.equal(keyIdOf(old), 'k1')
  assert.equal(keyIdOf(fresh), 'k2')
  assert.equal(decryptField(old, 'ctx'), 'secret')
  keys.delete('k1')
  assert.throws(() => decryptField(old, 'ctx'), /Unknown data key/)
})

test('keyed hashes are deterministic per purpose and unrelated across purposes', () => {
  assert.equal(keyedHash('a@b.test', 'member-email'), keyedHash('a@b.test', 'member-email'))
  assert.notEqual(keyedHash('a@b.test', 'member-email'), keyedHash('a@b.test', 'customer-ref'))
  assert.match(keyedHash('x', 'p'), /^[0-9a-f]{64}$/)
})

test('PII guard: catches identifiers, ignores our own IDs and ordinary values', () => {
  for (const v of ['ABCDE1234F', 'pan abcde1234f', '2345 6789 0123', '2345-6789-0123', '9876543210', '+91 98765 43210', 'a/c 0012345678901', 'x@y.co']) {
    assert.ok(findPii(v), `should flag ${v}`)
  }
  for (const v of ['0a1b2c3d-1111-4222-8333-123456789012', 'req_0123456789abcdef0123456789abcdef', 'sha 9f86d081884c7d659a2feaa0c55ad015', '2026-12-01T10:00:00.000Z', 'k1', 'nbfc', 'Rs 1,25,000']) {
    assert.equal(findPii(v), null, `should not flag ${v}`)
  }
  assert.ok(findPii({ customer: { first_name: 'x' } }))
  assert.equal(findPii({ role: 'admin', count: 3 }), null)
})
