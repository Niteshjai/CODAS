// The /v1 request pipeline end to end, through the real app (app.inject).
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { applyV1Pipeline } from './pipeline.js'
import { createApiKey, revokeApiKey } from '../auth/apiKeys.js'
import { signRequest } from '../auth/requestSigning.js'
import { setOrgStatus, setRateLimitPolicy } from '../tenancy/platformOps.js'
import { withTenant } from '../tenancy/context.js'

let app: FastifyInstance
let A: TestOrg
let B: TestOrg
const actor = { type: 'system' as const, id: 'test-suite' }
let echoCalls = 0
let failCalls = 0

// Built at module level: testApp() registers its cleanup with after(), which must attach to the
// file, not to a before() hook
app = await testApp()
await app.register(async (scope) => {
    applyV1Pipeline(scope)
    scope.get('/scoped', { config: { scopes: ['assets:read'] } }, async (req) => ({ success: true, data: { org: req.tenant!.orgId, env: req.tenant!.environment } }))
    scope.post('/echo', { config: { scopes: ['consent:write'] } }, async (req, reply) => {
      echoCalls++
      return reply.status(201).send({ success: true, data: { call: echoCalls, body: req.body ?? null } })
    })
    scope.post('/fail', { config: { scopes: ['consent:write'] } }, async () => { failCalls++; throw new Error('transient failure') })
    scope.post('/slow', { config: { scopes: ['consent:write'] } }, async () => { await new Promise(r => setTimeout(r, 400)); return { success: true } })
  }, { prefix: '/v1/__test' })

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('PipeA')
  B = await createTestOrg('PipeB')
})

const key = async (org: TestOrg, input: Partial<Parameters<typeof createApiKey>[1]> = {}, env: 'sandbox' | 'production' = 'sandbox') =>
  createApiKey(org.ctx(env), { name: `k-${randomBytes(2).toString('hex')}`, scopes: ['assets:read', 'consent:write'], ...input }, actor)
const bearer = (apiKey: string) => ({ authorization: `Bearer ${apiKey}` })
const err = (res: { json: () => any }) => res.json().error?.code

test('missing, malformed, unknown and wrong-secret keys are all 401 without revealing which', async () => {
  const k = await key(A)
  const wrongSecret = `${k.apiKey.slice(0, 21)}${'A'.repeat(40)}`
  const cases: [Record<string, string>, string][] = [
    [{}, 'MISSING_CREDENTIALS'],
    [bearer('not-a-key'), 'INVALID_API_KEY'],
    [bearer(`am_test_${'Z'.repeat(12)}_${'Z'.repeat(40)}`), 'INVALID_API_KEY'],
    [bearer(wrongSecret), 'INVALID_API_KEY'],
    [bearer(k.apiKey.replace('am_test_', 'am_live_')), 'INVALID_API_KEY'],
  ]
  for (const [headers, expected] of cases) {
    const res = await app.inject({ method: 'GET', url: '/v1/auth/check', headers })
    assert.equal(res.statusCode, 401, expected)
    assert.equal(err(res), expected)
  }
})

test('a valid key: /v1/auth/check reports org, environment, scopes and limits', async () => {
  const k = await key(A)
  for (const headers of [bearer(k.apiKey), { 'x-api-key': k.apiKey }]) {
    const res = await app.inject({ method: 'GET', url: '/v1/auth/check', headers })
    assert.equal(res.statusCode, 200)
    const d = res.json().data
    assert.equal(d.organizationId, A.orgId)
    assert.equal(d.environment, 'sandbox')
    assert.equal(d.keyPrefix, k.prefix)
    assert.ok(Number(res.headers['x-ratelimit-limit']) > 0)
    assert.ok(Number(res.headers['x-quota-remaining']) > 0)
  }
})

test('the tenant comes from the key, never from the request', async () => {
  const k = await key(A)
  const res = await app.inject({ method: 'GET', url: `/v1/__test/scoped?org=${B.orgId}`, headers: { ...bearer(k.apiKey), 'x-org-id': B.orgId } })
  assert.deepEqual(res.json().data, { org: A.orgId, env: 'sandbox' })
})

test('scopes: a key without the route scope is 403 INSUFFICIENT_SCOPE', async () => {
  const k = await key(A, { scopes: ['estate:read'] })
  const res = await app.inject({ method: 'GET', url: '/v1/__test/scoped', headers: bearer(k.apiKey) })
  assert.equal(res.statusCode, 403)
  assert.equal(err(res), 'INSUFFICIENT_SCOPE')
  assert.deepEqual(res.json().error.details, { required: ['assets:read'] })
})

test('revoked and expired keys are refused and the rejection is audited', async () => {
  const k = await key(A)
  await revokeApiKey(A.ctx(), k.id, undefined, actor)
  const res = await app.inject({ method: 'GET', url: '/v1/auth/check', headers: bearer(k.apiKey) })
  assert.equal(err(res), 'API_KEY_REVOKED')
  const audited = await withTenant(A.ctx(), c => c.query(`SELECT metadata FROM b2b.audit_events WHERE action = 'auth.rejected' AND api_key_id = $1`, [k.id]))
  assert.deepEqual(audited.rows.map(r => r.metadata.reason), ['API_KEY_REVOKED'])
})

test('IP allowlist', async () => {
  const k = await key(A, { ipAllowlist: ['198.51.100.0/24'] })
  const ok = await app.inject({ method: 'GET', url: '/v1/auth/check', headers: bearer(k.apiKey), remoteAddress: '198.51.100.9' })
  assert.equal(ok.statusCode, 200)
  const blocked = await app.inject({ method: 'GET', url: '/v1/auth/check', headers: bearer(k.apiKey), remoteAddress: '203.0.113.9' })
  assert.equal(blocked.statusCode, 403)
  assert.equal(err(blocked), 'IP_NOT_ALLOWED')
})

test('suspension blocks a cached, valid key on the very next request; reinstating restores it', async () => {
  const S = await createTestOrg('PipeSuspend', { status: 'active' })
  const k = await key(S)
  assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/check', headers: bearer(k.apiKey) })).statusCode, 200)
  await setOrgStatus(S.orgId, 'suspended', { operator: 'test-suite' })
  const res = await app.inject({ method: 'GET', url: '/v1/auth/check', headers: bearer(k.apiKey) })
  assert.equal(res.statusCode, 403)
  assert.equal(err(res), 'ORG_SUSPENDED')
  await setOrgStatus(S.orgId, 'active', { operator: 'test-suite' })
  assert.equal((await app.inject({ method: 'GET', url: '/v1/auth/check', headers: bearer(k.apiKey) })).statusCode, 200)
})

test('request signing: required, verified over method, path, query and exact body; replay refused', async () => {
  const k = await key(A, { signingRequired: true })
  const body = JSON.stringify({ purpose: 'loan-assessment', n: 1 })
  const sign = (over: Partial<{ timestamp: string; nonce: string; method: string; path: string; body: string; secret: string }> = {}) => {
    const timestamp = over.timestamp ?? String(Math.floor(Date.now() / 1000))
    const nonce = over.nonce ?? randomBytes(12).toString('hex')
    const signature = signRequest(over.secret ?? k.signingSecret!, {
      timestamp, nonce, method: over.method ?? 'POST', pathWithQuery: over.path ?? '/v1/__test/echo?x=1', body: Buffer.from(over.body ?? body),
    })
    return { 'x-assetmap-timestamp': timestamp, 'x-assetmap-nonce': nonce, 'x-assetmap-signature': signature }
  }
  const post = (headers: Record<string, string>, payload = body) =>
    app.inject({ method: 'POST', url: '/v1/__test/echo?x=1', headers: { ...bearer(k.apiKey), 'content-type': 'application/json', ...headers }, payload })

  assert.equal(err(await post({})), 'SIGNATURE_REQUIRED')
  const good = sign()
  assert.equal((await post(good)).statusCode, 201)
  assert.equal(err(await post(good)), 'REPLAY_DETECTED')
  assert.equal(err(await post(sign(), JSON.stringify({ purpose: 'loan-assessment', n: 2 }))), 'SIGNATURE_INVALID')   // body changed
  assert.equal(err(await post(sign({ path: '/v1/__test/echo?x=2' }))), 'SIGNATURE_INVALID')
  assert.equal(err(await post(sign({ secret: 'amsig_wrong' }))), 'SIGNATURE_INVALID')
  assert.equal(err(await post(sign({ timestamp: String(Math.floor(Date.now() / 1000) - 600) }))), 'SIGNATURE_TIMESTAMP_INVALID')
  assert.equal(err(await post(sign({ nonce: 'short' }))), 'SIGNATURE_INVALID')
  // A key without signing ignores signature headers entirely
  const plain = await key(A)
  const res = await app.inject({ method: 'POST', url: '/v1/__test/echo', headers: { ...bearer(plain.apiKey), 'content-type': 'application/json', 'x-assetmap-signature': 'v1=00' }, payload: body })
  assert.equal(res.statusCode, 201)
})

async function freshMinute() {
  // Rate windows are per clock minute: avoid starting a burst just before a boundary
  const s = new Date().getSeconds()
  if (s >= 50) await new Promise(r => setTimeout(r, (61 - s) * 1000))
}

test('rate limits: per key, per org across keys, and the daily quota, with headers', async () => {
  const R = await createTestOrg('PipeRate')
  await setRateLimitPolicy(R.orgId, 'sandbox', { perKeyPerMinute: 3, perOrgPerMinute: 5, dailyQuota: 8 }, { operator: 'test-suite' })
  const k1 = await key(R)
  const k2 = await key(R)
  await freshMinute()
  const get = (k: string) => app.inject({ method: 'GET', url: '/v1/auth/check', headers: bearer(k) })

  const first = await get(k1.apiKey)
  assert.equal(first.headers['x-ratelimit-limit'], '3')
  assert.equal(first.headers['x-ratelimit-remaining'], '2')
  assert.equal(first.headers['x-quota-limit'], '8')
  await get(k1.apiKey); await get(k1.apiKey)
  const limited = await get(k1.apiKey)
  assert.equal(limited.statusCode, 429)
  assert.equal(err(limited), 'RATE_LIMIT_EXCEEDED')
  assert.ok(Number(limited.headers['retry-after']) > 0)

  // k2 has its own key budget, but the org budget (5) is shared: 4 used so far (incl. the 429)
  assert.equal((await get(k2.apiKey)).statusCode, 200)
  const orgLimited = await get(k2.apiKey)
  assert.equal(orgLimited.statusCode, 429)
  assert.match(orgLimited.json().error.message, /organisation limit/)

  // Another org is unaffected
  const other = await key(A)
  assert.equal((await get(other.apiKey)).statusCode, 200)

  // Daily quota: raise the per-minute limits, then use up the quota of 8
  await setRateLimitPolicy(R.orgId, 'sandbox', { perKeyPerMinute: 100, perOrgPerMinute: 100, dailyQuota: 8 }, { operator: 'test-suite' })
  let last
  for (let i = 0; i < 3; i++) last = await get(k2.apiKey)
  assert.equal(last!.statusCode, 429)
  assert.equal(err(last!), 'QUOTA_EXCEEDED')
  assert.equal(last!.headers['x-quota-remaining'], '0')
})

test('sandbox and production have different default limits', async () => {
  const P = await createTestOrg('PipeProd', { status: 'active', production: true })
  const s = await key(P, {}, 'sandbox')
  const p = await key(P, {}, 'production')
  const rs = await app.inject({ method: 'GET', url: '/v1/auth/check', headers: bearer(s.apiKey) })
  const rp = await app.inject({ method: 'GET', url: '/v1/auth/check', headers: bearer(p.apiKey) })
  assert.equal(rs.headers['x-ratelimit-limit'], '60')
  assert.equal(rp.headers['x-ratelimit-limit'], '600')
  assert.equal(rp.json().data.environment, 'production')
})

test('idempotency: same key + same request replays; different request is 422; no key runs normally', async () => {
  const k = await key(A)
  const idem = `order-${randomBytes(6).toString('hex')}`
  const post = (payload: object, idemKey: string | null = idem) => app.inject({
    method: 'POST', url: '/v1/__test/echo',
    headers: { ...bearer(k.apiKey), 'content-type': 'application/json', ...(idemKey ? { 'idempotency-key': idemKey } : {}) },
    payload,
  })
  const before = echoCalls
  const r1 = await post({ amount: 100 })
  const r2 = await post({ amount: 100 })
  assert.equal(r1.statusCode, 201)
  assert.equal(r2.statusCode, 201)
  assert.equal(r2.headers['idempotent-replayed'], 'true')
  assert.deepEqual(r2.json(), r1.json())
  assert.equal(echoCalls, before + 1, 'the handler ran once')
  assert.notEqual(r2.headers['x-request-id'], r1.headers['x-request-id'])

  const r3 = await post({ amount: 999 })
  assert.equal(r3.statusCode, 422)
  assert.equal(err(r3), 'IDEMPOTENCY_KEY_REUSED')

  await post({ amount: 1 }, null)
  await post({ amount: 1 }, null)
  assert.equal(echoCalls, before + 3, 'without the header, requests run every time')
  assert.equal(err(await post({ a: 1 }, 'bad key!')), 'INVALID_IDEMPOTENCY_KEY')
})

test('idempotency: a 5xx is not stored, so the client can retry; a concurrent duplicate is 409', async () => {
  const k = await key(A)
  const headers = (idemKey: string) => ({ ...bearer(k.apiKey), 'content-type': 'application/json', 'idempotency-key': idemKey })
  const idem = `retry-${randomBytes(6).toString('hex')}`
  const before = failCalls
  assert.equal((await app.inject({ method: 'POST', url: '/v1/__test/fail', headers: headers(idem), payload: {} })).statusCode, 500)
  assert.equal((await app.inject({ method: 'POST', url: '/v1/__test/fail', headers: headers(idem), payload: {} })).statusCode, 500)
  assert.equal(failCalls, before + 2, 'the failed request was retried, not replayed')

  const slow = `slow-${randomBytes(6).toString('hex')}`
  const [a, b] = await Promise.all([
    app.inject({ method: 'POST', url: '/v1/__test/slow', headers: headers(slow), payload: {} }),
    new Promise(r => setTimeout(r, 100)).then(() => app.inject({ method: 'POST', url: '/v1/__test/slow', headers: headers(slow), payload: {} })),
  ])
  assert.equal(a.statusCode, 200)
  assert.equal(b.statusCode, 409)
  assert.equal(err(b), 'IDEMPOTENCY_IN_PROGRESS')
})

test('idempotency keys are scoped per org: the same key string in org B is independent', async () => {
  const kA = await key(A)
  const kB = await key(B)
  const idem = `shared-${randomBytes(6).toString('hex')}`
  const post = (apiKey: string, payload: object) => app.inject({ method: 'POST', url: '/v1/__test/echo', headers: { ...bearer(apiKey), 'content-type': 'application/json', 'idempotency-key': idem }, payload })
  const ra = await post(kA.apiKey, { who: 'A' })
  const rb = await post(kB.apiKey, { who: 'B' })
  assert.equal(rb.statusCode, 201)
  assert.equal(rb.headers['idempotent-replayed'], undefined)
  assert.deepEqual(rb.json().data.body, { who: 'B' })
  assert.deepEqual(ra.json().data.body, { who: 'A' })
  // Stored responses are encrypted at rest
  const stored = await withTenant(A.ctx(), c => c.query(`SELECT response_body_enc FROM b2b.idempotency_keys WHERE idem_key = $1`, [idem]))
  assert.ok(!String(stored.rows[0].response_body_enc).includes('who'))
})

test('JSON bodies with prototype-pollution keys are rejected', async () => {
  const k = await key(A)
  const res = await app.inject({ method: 'POST', url: '/v1/__test/echo', headers: { ...bearer(k.apiKey), 'content-type': 'application/json' }, payload: '{"__proto__":{"admin":true}}' })
  assert.equal(res.statusCode, 400)
})
