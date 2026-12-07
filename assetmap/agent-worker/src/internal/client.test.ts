import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { signServiceToken } from './serviceToken'
import { InternalCallError, internalGet } from './client'
import { loadUnclaimed } from '../agent/loaders/unclaimed'

const SECRET = 'test-secret-test-secret-test-secret'

function decode(token: string) {
  const [h, p, sig] = token.split('.')
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString()),
    claims: JSON.parse(Buffer.from(p, 'base64url').toString()),
    validSig: createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url') === sig,
  }
}

test('signs an HS256 service token with issuer, audience, subject and a 60s lifetime', () => {
  const t = decode(signServiceToken({ secret: SECRET, to: 'legacy', onBehalfOf: 'u1', now: 1_000_000 }))
  assert.equal(t.header.alg, 'HS256')
  assert.equal(t.validSig, true)
  assert.deepEqual({ iss: t.claims.iss, aud: t.claims.aud, sub: t.claims.sub, iat: t.claims.iat, exp: t.claims.exp },
    { iss: 'agent-worker', aud: 'legacy', sub: 'u1', iat: 1_000_000, exp: 1_000_060 })
  assert.equal(typeof t.claims.jti, 'string')
})

test('internalGet sends the token and unwraps the envelope; the URL comes from SERVICE_URL_<TARGET> or BACKEND_INTERNAL_URL', async () => {
  let seen: { url: string; token: string } | undefined
  const fetchImpl = (async (url: string, init: any) => {
    seen = { url, token: init.headers['x-service-token'] }
    return new Response(JSON.stringify({ success: true, data: { ok: 1 } }), { status: 200 })
  }) as unknown as typeof fetch
  const env = { INTERNAL_SERVICE_SECRET: SECRET, BACKEND_INTERNAL_URL: 'http://backend:3000/' }
  const r = await internalGet<{ ok: number }>('legacy', 'users/x/unclaimed-assets', { env, fetchImpl, query: { a: 1, b: undefined } })
  assert.deepEqual(r, { ok: 1 })
  assert.equal(seen!.url, 'http://backend:3000/internal/legacy/users/x/unclaimed-assets?a=1')
  assert.equal(decode(seen!.token).claims.aud, 'legacy')
  assert.equal(decode(seen!.token).validSig, true)

  await internalGet('legacy', 'p', { env: { ...env, SERVICE_URL_LEGACY: 'http://legacy:3104' }, fetchImpl })
  assert.equal(seen!.url, 'http://legacy:3104/internal/legacy/p')
})

test('internalGet fails with 503 when unconfigured and keeps the status of an error response', async () => {
  await assert.rejects(internalGet('legacy', 'p', { env: {} }), (e: any) => e instanceof InternalCallError && e.status === 503)
  const fetchImpl = (async () => new Response(JSON.stringify({ success: false, error: { code: 'FORBIDDEN', message: 'nope' } }), { status: 403 })) as unknown as typeof fetch
  await assert.rejects(
    internalGet('identity', 'p', { env: { INTERNAL_SERVICE_SECRET: SECRET, BACKEND_INTERNAL_URL: 'http://b' }, fetchImpl }),
    (e: any) => e instanceof InternalCallError && e.status === 403 && e.message === 'nope')
})

test('loadUnclaimed turns a failed fetch into a failed source (partial run), not a throw', async () => {
  const r = await loadUnclaimed(null, 'u', async () => { throw new InternalCallError('legacy', 503, 'down') })
  assert.equal(r.success, false)
  assert.equal(r.iepf.records.length, 0)
})

test('loadUnclaimed keeps the newest row per holding and skips claimed and placeholder rows', async () => {
  const row = (o: Partial<any>) => ({ id: 'i', source: 'iepf', assetType: null, companyName: 'Acme', folioNumberEnc: null,
    amountPaise: '250000', claimUrl: null, isClaimed: false, createdAt: '2026-01-02T00:00:00.000Z', ...o })
  const r = await loadUnclaimed(null, 'u', async () => [
    row({}), row({ createdAt: '2026-01-01T00:00:00.000Z', amountPaise: '1' }),   // older duplicate of the same holding
    row({ companyName: 'Done', isClaimed: true }),
    row({ companyName: 'Manual', amountPaise: '0' }),
  ])
  assert.equal(r.iepf.records.length, 1)
  assert.equal(r.iepf.records[0].amount, 2500)
  assert.equal(r.iepf.records[0].found_at, '2026-01-02T00:00:00.000Z')
})
