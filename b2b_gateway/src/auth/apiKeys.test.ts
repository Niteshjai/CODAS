import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { withTenant } from '../tenancy/context.js'
import { ApiError } from '../http/errors.js'
import { createApiKey, listApiKeys, revokeApiKey, rotateApiKey, loadKeyRecord } from './apiKeys.js'
import { parseApiKey, randomBase62, hashApiKey } from './apiKeyFormat.js'
import { normaliseCidrs, ipAllowed, CidrError } from './ipAllowlist.js'

let A: TestOrg   // pending review: sandbox only
let P: TestOrg   // active with production
const actor = { type: 'system' as const, id: 'test-suite' }
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => (e instanceof ApiError ? e.code : `UNEXPECTED ${(e as Error).message}`))

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('KeysA')
  P = await createTestOrg('KeysP', { status: 'active', production: true })
})

test('key format: am_test_ for sandbox, am_live_ for production; base62 is unbiased enough', async () => {
  const sandbox = await createApiKey(A.ctx('sandbox'), { name: 'ci', scopes: ['assets:read'] }, actor)
  assert.match(sandbox.apiKey, /^am_test_[A-Za-z0-9]{12}_[A-Za-z0-9]{40}$/)
  assert.deepEqual(parseApiKey(sandbox.apiKey)?.environment, 'sandbox')
  const live = await createApiKey(P.ctx('production'), { name: 'prod', scopes: ['assets:read'] }, actor)
  assert.match(live.apiKey, /^am_live_/)
  const s = randomBase62(20000)
  assert.equal(new Set(s).size, 62)
})

test('only a keyed hash is stored; the key and signing secret are shown once', async () => {
  const k = await createApiKey(A.ctx(), { name: 'signed', scopes: ['consent:write'], signingRequired: true }, actor)
  assert.match(String(k.signingSecret), /^amsig_/)
  const row = await withTenant(A.ctx(), c => c.query(`SELECT * FROM b2b.api_keys WHERE id = $1`, [k.id]))
  const stored = JSON.stringify(row.rows[0])
  assert.ok(!stored.includes(k.apiKey.split('_')[3]), 'secret part not stored')
  assert.ok(!stored.includes(String(k.signingSecret)), 'signing secret not stored in clear')
  assert.equal(row.rows[0].key_hash, hashApiKey(k.apiKey))
  const listed = (await listApiKeys(A.ctx())).find(x => x.id === k.id)!
  assert.deepEqual(Object.keys(listed).filter(x => /hash|secret/i.test(x)), [])
  assert.equal(listed.prefix, k.prefix)
})

test('production keys need an approved org with production enabled; nothing while suspended', async () => {
  assert.equal(await code(createApiKey(A.ctx('production'), { name: 'x', scopes: ['assets:read'] }, actor)), 'ORG_PENDING_REVIEW')
  const S = await createTestOrg('KeysSuspended', { status: 'suspended' })
  assert.equal(await code(createApiKey(S.ctx('sandbox'), { name: 'x', scopes: ['assets:read'] }, actor)), 'ORG_SUSPENDED')
})

test('scopes, expiry and allowlists are validated', async () => {
  for (const input of [
    { name: 'x', scopes: [] },
    { name: 'x', scopes: ['admin:all'] },
    { name: 'x', scopes: ['assets:read'], expiresInDays: 0 },
    { name: 'x', scopes: ['assets:read'], expiresInDays: 731 },
    { name: 'x', scopes: ['assets:read'], ipAllowlist: ['10.0.0.0/4'] },
    { name: 'x', scopes: ['assets:read'], ipAllowlist: ['not-an-ip'] },
    { name: '', scopes: ['assets:read'] },
  ]) {
    assert.equal(await code(createApiKey(A.ctx(), input, actor)), 'VALIDATION_ERROR', JSON.stringify(input))
  }
  assert.deepEqual(normaliseCidrs(['203.0.113.7', '198.51.100.0/24', '2001:db8::/48', '203.0.113.7']), ['203.0.113.7/32', '198.51.100.0/24', '2001:db8::/48'])
  assert.throws(() => normaliseCidrs(['0.0.0.0/0']), CidrError)
  assert.equal(ipAllowed('198.51.100.25', ['198.51.100.0/24']), true)
  assert.equal(ipAllowed('::ffff:198.51.100.25', ['198.51.100.0/24']), true)
  assert.equal(ipAllowed('198.51.101.1', ['198.51.100.0/24']), false)
  assert.equal(ipAllowed('2001:db8::1', ['2001:db8::/48']), true)
  assert.equal(ipAllowed(undefined, ['198.51.100.0/24']), false)
  assert.equal(ipAllowed(undefined, []), true)
})

test('revocation is immediate even with the key record cached', async () => {
  const k = await createApiKey(A.ctx(), { name: 'to-revoke', scopes: ['assets:read'] }, actor)
  const publicId = parseApiKey(k.apiKey)!.publicId
  assert.equal((await loadKeyRecord(publicId))?.revokedAt, null)     // now cached
  await revokeApiKey(A.ctx(), k.id, 'leaked in a log', actor)
  assert.ok((await loadKeyRecord(publicId))?.revokedAt)
  const listed = (await listApiKeys(A.ctx())).find(x => x.id === k.id)!
  assert.equal(listed.status, 'revoked')
})

test('rotation issues a new key and keeps the old one only for the overlap window', async () => {
  const k = await createApiKey(A.ctx(), { name: 'rotating', scopes: ['assets:read', 'estate:read'], ipAllowlist: ['198.51.100.0/24'] }, actor)
  const r = await rotateApiKey(A.ctx(), k.id, { overlapHours: 2 }, actor)
  assert.notEqual(r.apiKey, k.apiKey)
  assert.deepEqual(r.scopes, ['assets:read', 'estate:read'])
  const oldExpiry = new Date(r.oldKeyExpiresAt).getTime()
  assert.ok(Math.abs(oldExpiry - (Date.now() + 2 * 3_600_000)) < 60_000)
  const fresh = (await listApiKeys(A.ctx())).find(x => x.id === r.id)!
  assert.equal(fresh.rotatedFromId, k.id)
  assert.deepEqual(fresh.ipAllowlist, ['198.51.100.0/24'])
  // Old key's cached record reflects the shortened expiry immediately
  assert.equal((await loadKeyRecord(parseApiKey(k.apiKey)!.publicId))?.expiresAt, r.oldKeyExpiresAt)
  // A zero overlap ends the old key now; a revoked key cannot be rotated
  const z = await rotateApiKey(A.ctx(), r.id, { overlapHours: 0 }, actor)
  assert.ok(new Date(z.oldKeyExpiresAt).getTime() <= Date.now() + 1000)
  await revokeApiKey(A.ctx(), z.id, undefined, actor)
  assert.equal(await code(rotateApiKey(A.ctx(), z.id, {}, actor)), 'KEY_NOT_ACTIVE')
})

test('keys are isolated by org AND environment', async () => {
  const kP = await createApiKey(P.ctx('sandbox'), { name: 'p-sandbox', scopes: ['assets:read'] }, actor)
  assert.ok(!(await listApiKeys(A.ctx())).some(x => x.id === kP.id))
  assert.ok(!(await listApiKeys(P.ctx('production'))).some(x => x.id === kP.id), 'a sandbox key is not listed in production')
  assert.equal(await code(revokeApiKey(A.ctx(), kP.id, undefined, actor)), 'NOT_FOUND')
  assert.equal(await code(rotateApiKey(A.ctx(), kP.id, {}, actor)), 'NOT_FOUND')
  // Nor can org A read the lookup index directly
  await assert.rejects(withTenant(A.ctx(), c => c.query(`SELECT * FROM b2b.api_key_index`)), /permission denied/)
})

test('key identity columns cannot be changed, and keys cannot be deleted', async () => {
  const k = await createApiKey(A.ctx(), { name: 'fixed', scopes: ['assets:read'] }, actor)
  await assert.rejects(withTenant(A.ctx(), c => c.query(`UPDATE b2b.api_keys SET scopes = ARRAY['webhooks:manage'] WHERE id = $1`, [k.id])), /permission denied/)
  await assert.rejects(withTenant(A.ctx(), c => c.query(`DELETE FROM b2b.api_keys WHERE id = $1`, [k.id])), /permission denied/)
})

test('key lifecycle events are audited without secrets', async () => {
  const r = await withTenant(A.ctx(), c => c.query(`SELECT action, metadata::text AS m FROM b2b.audit_events WHERE action LIKE 'key.%' ORDER BY seq`))
  const actions = r.rows.map(x => x.action)
  for (const a of ['key.created', 'key.revoked', 'key.rotated']) assert.ok(actions.includes(a), a)
  assert.ok(r.rows.every(x => !/am_(test|live)_|amsig_/.test(x.m)))
})
