// Phase 7: webhooks v2 end to end against a scripted fake network.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Ajv2020 } from 'ajv/dist/2020.js'
import addFormatsModule from 'ajv-formats'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { withTenant } from '../tenancy/context.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { platformPool } from '../db/tenantPool.js'
import { setDeletionDispatcher } from '../consent/deletion.js'
import { runNextJob } from '../packs/jobs.js'
import { emitEvent } from './events.js'
import { notifyExpiringKeys } from './keyExpiry.js'
import { eventEnvelope } from './payloadSchemas.js'
import { sign, signatureHeader, verifyWebhook } from './signing.js'
import { httpsTransport, setWebhookTransportForTests, type SendResult } from './transport.js'
import { AUTO_DISABLE_AFTER_DEAD } from './webhooks.js'

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => void
const app: FastifyInstance = await testApp()
const log = { info: () => {}, warn: () => {}, error: () => {} }
let A: TestOrg
let B: TestOrg
const keys: Record<string, string> = {}

interface Captured { url: string; headers: Record<string, string>; body: string }
const sent: Captured[] = []
let responder: (c: Captured) => SendResult = () => ({ statusCode: 200, errorCode: null, durationMs: 5 })

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('HooksA')
  B = await createTestOrg('HooksB')
  for (const o of [A, B]) await setRateLimitPolicy(o.orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  keys.A = (await createApiKey(A.ctx(), { name: 'a', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
  keys.B = (await createApiKey(B.ctx(), { name: 'b', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
  keys.noScope = (await createApiKey(A.ctx(), { name: 'n', scopes: ['assets:read'] }, { type: 'system', id: 'test-suite' })).apiKey
  setWebhookTransportForTests({
    async validateUrl(url) { if (!url.startsWith('https://hooks.')) throw new Error('blocked') },
    async send(url, headers, body) { const c = { url, headers, body }; sent.push(c); return responder(c) },
  })
  setDeletionDispatcher(async () => {})
})
after(() => { setWebhookTransportForTests(null); setDeletionDispatcher(null) })

const call = (k: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${keys[k]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })
async function drain(): Promise<void> { while (await runNextJob('test', log)) { /* run every ready job */ } }
/** Make retries due now instead of after their backoff. */
const due = () => platformPool().query(`UPDATE b2b.job_queue SET run_after = NOW() WHERE state = 'queued' AND org_id = ANY($1::uuid[])`, [[A.orgId, B.orgId]])
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()

async function customerWithConsent(k = 'A') {
  const cid = (await call(k, 'POST', '/customers', {})).json().data.id
  const consent = (await call(k, 'POST', `/customers/${cid}/consents`, { purpose: 'credit_assessment', dataScopes: ['accounts'], grantedAt: iso(-1), expiresAt: iso(30), collectedBy: 'institution_digital' })).json().data
  return { cid, consentId: consent.id as string }
}

// ---- signing and transport ----------------------------------------------------------------------

test('signatures: HMAC over timestamp and body, both secrets during rotation, replay window', () => {
  const body = '{"a":1}'
  const now = 1_800_000_000
  const header = signatureHeader(['whsec_new', 'whsec_old'], now, body)
  assert.match(header, /^v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/)
  assert.equal(verifyWebhook('whsec_new', { timestamp: String(now), signature: header }, body, now), true)
  assert.equal(verifyWebhook('whsec_old', { timestamp: String(now), signature: header }, body, now), true)
  assert.equal(verifyWebhook('whsec_other', { timestamp: String(now), signature: header }, body, now), false)
  assert.equal(verifyWebhook('whsec_new', { timestamp: String(now), signature: header }, '{"a":2}', now), false, 'tampered body')
  assert.equal(verifyWebhook('whsec_new', { timestamp: String(now - 301), signature: `v1=${sign('whsec_new', now - 301, body)}` }, body, now), false, 'stale')
})

test('the real transport refuses internal addresses at connect time, plain http and IP literals', async () => {
  for (const url of ['http://example.com/hook', 'https://127.0.0.1/hook', 'https://10.1.2.3/x', 'https://[::1]/x', 'https://169.254.169.254/latest/meta-data', 'https://[::ffff:7f00:1]/x', 'https://[64:ff9b::a00:1]/x', 'https://[2002:a00:1::]/x', 'https://198.18.0.1/x']) {
    assert.equal((await httpsTransport.send(url, {}, '{}')).errorCode, 'URL_BLOCKED', url)
  }
  // A hostname is checked by the lookup the connection itself uses: localhost resolves to loopback
  assert.equal((await httpsTransport.send('https://localhost:9/hook', {}, '{}')).errorCode, 'URL_BLOCKED')
  await assert.rejects(httpsTransport.validateUrl('https://localhost/hook'))
})

// ---- endpoints ----------------------------------------------------------------------------------

test('endpoints: https and public only, secret shown once and stored encrypted, scope required', async () => {
  assert.equal((await call('noScope', 'POST', '/webhooks', { url: 'https://hooks.example/a', eventTypes: ['consent.revoked'] })).json().error.code, 'INSUFFICIENT_SCOPE')
  for (const [body, code] of [
    [{ url: 'http://hooks.example/a', eventTypes: ['consent.revoked'] }, 'VALIDATION_ERROR'],
    [{ url: 'https://user:pw@hooks.example/a', eventTypes: ['consent.revoked'] }, 'VALIDATION_ERROR'],
    [{ url: 'https://internal.example/a', eventTypes: ['consent.revoked'] }, 'WEBHOOK_URL_NOT_ALLOWED'],
    [{ url: 'https://hooks.example/a', eventTypes: ['everything'] }, 'VALIDATION_ERROR'],
  ] as const) {
    assert.equal((await call('A', 'POST', '/webhooks', body)).json().error.code, code, JSON.stringify(body))
  }
  const created = await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/a', eventTypes: ['consent.revoked', 'data.refreshed'], description: 'main' })
  assert.equal(created.statusCode, 201)
  const ep = created.json().data
  assert.match(ep.secret, /^whsec_[A-Za-z0-9]{40}$/)
  const listed = (await call('A', 'GET', '/webhooks')).json().data
  assert.equal(listed.length, 1)
  assert.equal(listed[0].secret, undefined, 'never shown again')
  const row = await withTenant(A.ctx(), c => c.query(`SELECT secret_enc FROM b2b.webhook_endpoints WHERE id = $1`, [ep.id]))
  assert.ok(!row.rows[0].secret_enc.includes(ep.secret))
  assert.match(row.rows[0].secret_enc, /^v1\./)
  await call('A', 'DELETE', `/webhooks/${ep.id}`)
})

// ---- delivery -----------------------------------------------------------------------------------

test('events are delivered signed, with thin payloads that match the published schema, only to subscribers', async () => {
  const ep = (await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/revocations', eventTypes: ['consent.revoked'] })).json().data
  const ep2 = (await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/data', eventTypes: ['data.refreshed'] })).json().data
  const bHook = (await call('B', 'POST', '/webhooks', { url: 'https://hooks.example/b', eventTypes: ['consent.revoked', 'data.refreshed'] })).json().data
  const { cid, consentId } = await customerWithConsent()
  await call('A', 'POST', `/customers/${cid}/data`, { consentId, source: 'institution_records', accounts: [{ type: 'savings', institution: 'Bank', accountRef: 'SB-99', currentValue: 1000 }] })
  await call('A', 'POST', `/consents/${consentId}/revoke`, { reason: 'customer_request' })
  sent.length = 0
  await drain()

  assert.deepEqual(sent.map(s => s.url).sort(), ['https://hooks.example/data', 'https://hooks.example/revocations'], 'nothing to org B, each event only to its subscriber')
  const ajv = new Ajv2020({ strict: false })
  addFormats(ajv)
  for (const s of sent) {
    const body = JSON.parse(s.body)
    const secret = s.url.endsWith('revocations') ? ep.secret : ep2.secret
    assert.ok(verifyWebhook(secret, { timestamp: s.headers['X-AssetMap-Timestamp'], signature: s.headers['X-AssetMap-Signature'] }, s.body))
    assert.equal(s.headers['X-AssetMap-Event'], body.type)
    assert.equal(s.headers['X-AssetMap-Event-Id'], body.id)
    assert.ok(ajv.validate(eventEnvelope(body.type), body), JSON.stringify(ajv.errors))
    assert.ok(!/SB-99|Bank/.test(s.body), 'no account reference or institution in the payload')
  }
  const revoked = JSON.parse(sent.find(s => s.url.endsWith('revocations'))!.body)
  assert.deepEqual(Object.keys(revoked.data).sort(), ['consentId', 'customerId', 'reason', 'revokedAt'])
  const log = (await call('A', 'GET', `/webhook-deliveries?endpointId=${ep.id}`)).json().data
  assert.equal(log[0].status, 'delivered')
  assert.equal(log[0].eventType, 'consent.revoked')
  // Payloads must never carry personal data
  await assert.rejects(withTenant(A.ctx(), c => emitEvent(c, A.ctx(), 'data.refreshed', { note: 'customer PAN ABCDE1234F' })), /Personal identifier/)
  for (const [k, id] of [['A', ep.id], ['A', ep2.id], ['B', bHook.id]] as const) await call(k, 'DELETE', `/webhooks/${id}`)
})

test('failed attempts retry with backoff and are logged; exhausted ones are dead-lettered and can be replayed', async () => {
  const ep = (await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/flaky', eventTypes: ['consent.revoked'] })).json().data
  let failures = 2
  responder = () => (failures-- > 0 ? { statusCode: 500, errorCode: null, durationMs: 3 } : { statusCode: 204, errorCode: null, durationMs: 3 })
  const { consentId } = await customerWithConsent()
  await call('A', 'POST', `/consents/${consentId}/revoke`, {})
  await drain()
  let d = (await call('A', 'GET', `/webhook-deliveries?endpointId=${ep.id}`)).json().data[0]
  assert.deepEqual([d.status, d.attempts, d.lastErrorCode], ['retrying', 1, 'HTTP_500'])
  const job = (await platformPool().query(`SELECT run_after > NOW() + interval '20 seconds' AS later FROM b2b.job_queue WHERE resource_id = $1`, [d.id])).rows[0]
  assert.equal(job.later, true, 'next attempt waits for the backoff')
  for (let i = 0; i < 2; i++) { await due(); await drain() }
  const detail = (await call('A', 'GET', `/webhook-deliveries/${d.id}`)).json().data
  assert.equal(detail.status, 'delivered')
  assert.deepEqual(detail.attemptLog.map((a: any) => [a.attempt, a.statusCode, a.errorCode]), [[1, 500, 'HTTP_500'], [2, 500, 'HTTP_500'], [3, 204, null]])

  // Always failing: 8 attempts, then dead
  responder = () => ({ statusCode: null, errorCode: 'TIMEOUT', durationMs: 10_000 })
  const second = await customerWithConsent()
  await call('A', 'POST', `/consents/${second.consentId}/revoke`, {})
  for (let i = 0; i < 9; i++) { await due(); await drain() }
  const dead = (await call('A', 'GET', `/webhook-deliveries?status=dead&endpointId=${ep.id}`)).json().data
  assert.equal(dead.length, 1)
  assert.equal(dead[0].attempts, 8)
  assert.equal(dead[0].lastErrorCode, 'TIMEOUT')

  // Replay once the endpoint works again
  responder = () => ({ statusCode: 200, errorCode: null, durationMs: 2 })
  const replay = await call('A', 'POST', `/webhook-deliveries/${dead[0].id}/replay`)
  assert.equal(replay.statusCode, 202)
  assert.equal(replay.json().data.replayOf, dead[0].id)
  await drain()
  d = (await call('A', 'GET', `/webhook-deliveries/${replay.json().data.id}`)).json().data
  assert.equal(d.status, 'delivered')
  assert.equal(d.eventId, dead[0].eventId, 'same event, same id: receivers can de-duplicate')
  await call('A', 'DELETE', `/webhooks/${ep.id}`)
})

test('an endpoint that keeps failing is disabled automatically; re-enabling resets it', async () => {
  const ep = (await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/broken', eventTypes: ['consent.revoked'] })).json().data
  await platformPool().query(`UPDATE b2b.webhook_endpoints SET consecutive_dead = $2 WHERE id = $1`, [ep.id, AUTO_DISABLE_AFTER_DEAD - 1])
  responder = () => ({ statusCode: 410, errorCode: null, durationMs: 2 })
  const { consentId } = await customerWithConsent()
  await call('A', 'POST', `/consents/${consentId}/revoke`, {})
  for (let i = 0; i < 9; i++) { await due(); await drain() }
  let got = (await call('A', 'GET', `/webhooks/${ep.id}`)).json().data
  assert.deepEqual([got.status, got.disabledReason], ['disabled', 'repeated_failures'])
  const audit = await withTenant(A.ctx(), c => c.query(`SELECT count(*)::int AS n FROM b2b.audit_events WHERE action = 'webhook.endpoint_disabled' AND resource_id = $1`, [ep.id]))
  assert.equal(audit.rows[0].n, 1)
  // Disabled endpoints get nothing; a queued delivery is cancelled
  const more = await customerWithConsent()
  sent.length = 0
  await call('A', 'POST', `/consents/${more.consentId}/revoke`, {})
  await drain()
  assert.equal(sent.length, 0)
  got = (await call('A', 'PATCH', `/webhooks/${ep.id}`, { status: 'active' })).json().data
  assert.deepEqual([got.status, got.disabledReason], ['active', null])
  responder = () => ({ statusCode: 200, errorCode: null, durationMs: 2 })
  await call('A', 'DELETE', `/webhooks/${ep.id}`)
})

test('secret rotation: both secrets sign during the overlap; test events go to one endpoint', async () => {
  const ep = (await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/rot', eventTypes: ['key.expiring'] })).json().data
  const rotated = (await call('A', 'POST', `/webhooks/${ep.id}/rotate-secret`, { overlapHours: 24 })).json().data
  assert.notEqual(rotated.secret, ep.secret)
  assert.ok(rotated.previousSecretValidUntil)
  sent.length = 0
  const t = await call('A', 'POST', `/webhooks/${ep.id}/test`)
  assert.equal(t.statusCode, 202)
  await drain()
  assert.equal(sent.length, 1)
  const s = sent[0]
  assert.equal(JSON.parse(s.body).type, 'webhook.test', 'test events reach endpoints not subscribed to them')
  for (const secret of [ep.secret, rotated.secret]) {
    assert.ok(verifyWebhook(secret, { timestamp: s.headers['X-AssetMap-Timestamp'], signature: s.headers['X-AssetMap-Signature'] }, s.body))
  }
  const now = (await call('A', 'POST', `/webhooks/${ep.id}/rotate-secret`, { overlapHours: 0 })).json().data
  assert.equal(now.previousSecretValidUntil, null)
  sent.length = 0
  await call('A', 'POST', `/webhooks/${ep.id}/test`)
  await drain()
  assert.equal(sent[0].headers['X-AssetMap-Signature'].split(',').length, 1)
  assert.ok(verifyWebhook(now.secret, { timestamp: sent[0].headers['X-AssetMap-Timestamp'], signature: sent[0].headers['X-AssetMap-Signature'] }, sent[0].body))
  await call('A', 'DELETE', `/webhooks/${ep.id}`)
})

test('key.expiring is sent at 14, 7 and 1 days, once per threshold', async () => {
  const ep = (await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/keys', eventTypes: ['key.expiring'] })).json().data
  const k = await createApiKey(A.ctx(), { name: 'soon', scopes: ['assets:read'], expiresInDays: 5 }, { type: 'system', id: 'test-suite' })
  const run = (now?: Date) => withTenant(A.ctx(), c => notifyExpiringKeys(c, A.ctx(), now))
  assert.ok(await run() >= 1)
  assert.equal(await run(), 0, 'already notified at this threshold')
  const notices = await withTenant(A.ctx(), c => c.query(`SELECT threshold_days FROM b2b.key_expiry_notices WHERE api_key_id = $1 ORDER BY threshold_days`, [k.id]))
  assert.deepEqual(notices.rows.map(r => r.threshold_days), [7, 14], 'one event, both passed thresholds recorded')
  assert.equal(await run(new Date(new Date(k.expiresAt).getTime() - 12 * 3_600_000)), 1, 'the 1-day notice')
  sent.length = 0
  await drain()
  const bodies = sent.map(s => JSON.parse(s.body)).filter(b => b.data.keyId === k.id)
  assert.deepEqual(bodies.map(b => b.data.daysLeft), [5, 1])
  assert.ok(bodies.every(b => b.data.keyPrefix === k.prefix))
  await call('A', 'DELETE', `/webhooks/${ep.id}`)
})

test('webhooks are isolated between organisations; legacy webhook tables are kept as a backup', async () => {
  const ep = (await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/iso', eventTypes: ['consent.revoked'] })).json().data
  const { consentId } = await customerWithConsent()
  await call('A', 'POST', `/consents/${consentId}/revoke`, {})
  await drain()
  const delivery = (await call('A', 'GET', `/webhook-deliveries?endpointId=${ep.id}`)).json().data[0]
  for (const [method, url] of [['GET', `/webhooks/${ep.id}`], ['PATCH', `/webhooks/${ep.id}`], ['DELETE', `/webhooks/${ep.id}`], ['POST', `/webhooks/${ep.id}/test`], ['POST', `/webhooks/${ep.id}/rotate-secret`]] as const) {
    assert.equal((await call('B', method, url, method === 'PATCH' ? { status: 'disabled' } : method === 'POST' ? {} : undefined)).json().error.code, 'WEBHOOK_NOT_FOUND', `${method} ${url}`)
  }
  assert.equal((await call('B', 'GET', `/webhook-deliveries/${delivery.id}`)).json().error.code, 'DELIVERY_NOT_FOUND')
  assert.equal((await call('B', 'POST', `/webhook-deliveries/${delivery.id}/replay`)).json().error.code, 'DELIVERY_NOT_FOUND')
  assert.equal((await call('B', 'GET', '/webhook-deliveries')).json().data.length, 0)
  const legacy = await platformPool().query(`SELECT to_regclass('public.b2b_webhook_deliveries') AS live, to_regclass('b2b_legacy.b2b_webhook_deliveries') AS backup`)
  assert.equal(legacy.rows[0].live, null)
  assert.ok(legacy.rows[0].backup)
  await call('A', 'DELETE', `/webhooks/${ep.id}`)
})
