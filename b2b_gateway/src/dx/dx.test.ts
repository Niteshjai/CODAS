// Developer-experience artifacts (ADR 0012): generated files are current, every operation is in
// every artifact, the TypeScript and Python SDKs work against the real app, and GET /docs is served
// with a strict CSP. Real Postgres and Redis, like the other gateway tests.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { signatureHeader } from '../webhooks/signing.js'
import { ROOT, differing, generateAll } from './generate.js'
import { MEANINGS, errorCodes } from './errorCodes.js'
import { renderMarkdown } from './markdown.js'
import { snake } from './pySdk.js'
import { packSamples } from './samples.js'
import { operations, specFromApp, webhookEvents, type Spec } from './spec.js'

const run = promisify(execFile)
const app: FastifyInstance = await testApp()
const spec: Spec = await specFromApp(app)
const ops = operations(spec)
const files = await generateAll(spec)
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')

let org: TestOrg
let base = ''
const actor = { type: 'system' as const, id: 'test-suite' }
const keys: Record<string, string> = {}
let signingSecret = ''
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sdk: any

before(async () => {
  await requireEnforcedRls()
  org = await createTestOrg('Dx')
  await setRateLimitPolicy(org.orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  keys.all = (await createApiKey(org.ctx(), { name: 'dx-all', scopes: [...SCOPES] }, actor)).apiKey
  keys.readOnly = (await createApiKey(org.ctx(), { name: 'dx-ro', scopes: ['assets:read'] }, actor)).apiKey
  const signed = await createApiKey(org.ctx(), { name: 'dx-signed', scopes: [...SCOPES], signingRequired: true }, actor)
  keys.signed = signed.apiKey
  signingSecret = signed.signingSecret!
  base = await app.listen({ port: 0, host: '127.0.0.1' })
  // The path is computed, so the compiler does not follow it out of src/ (the SDK is checked on its own)
  sdk = await import(pathToFileURL(join(ROOT, 'sdk', 'typescript', 'src', 'index.ts')).href)
})
after(() => { /* testApp() closes the app and the shared connections */ })

// ---- generated files ---------------------------------------------------------------------------

test('generated files are up to date (same check as npm run dx:check)', () => {
  assert.deepEqual(differing(files), [], 'run `npm run dx:generate` and commit the result')
})

test('generation is deterministic', async () => {
  const again = await generateAll(spec)
  for (const [path, content] of files) assert.equal(again.get(path), content, path)
})

test('every OpenAPI operation is in the Postman collection, both SDKs and the docs reference', () => {
  const collection = JSON.parse(files.get('postman/assetmap-gateway.postman_collection.json')!)
  const requests = collection.item.flatMap((f: { item: { name: string; request: { method: string; description: string } }[] }) => f.item)
  const ts = files.get('sdk/typescript/src/index.ts')!
  const py = files.get('sdk/python/assetmap_gateway/client.py')!
  const html = files.get('docs/site/index.html')!
  assert.ok(ops.length >= 40, 'the document has the expected operations')
  for (const op of ops) {
    assert.ok(requests.some((r: { request: { method: string; description: string } }) => r.request.method === op.method && r.request.description.includes(`operationId: ${op.operationId}`)), `Postman: ${op.operationId}`)
    assert.ok(ts.includes(`async ${op.operationId}(`), `TypeScript SDK: ${op.operationId}`)
    assert.ok(py.includes(`def ${snake(op.operationId)}(`), `Python SDK: ${op.operationId}`)
    assert.ok(html.includes(`id="op-${op.operationId}"`), `docs: ${op.operationId}`)
    if (op.idempotent) {
      const req = requests.find((r: { request: { description: string } }) => r.request.description.includes(`operationId: ${op.operationId}`))
      assert.ok(req.request.header.some((h: { key: string; value: string }) => h.key === 'Idempotency-Key' && h.value === '{{$guid}}'), `Postman Idempotency-Key: ${op.operationId}`)
    }
  }
  for (const e of webhookEvents(spec)) assert.ok(html.includes(`id="webhook-${e.type.replace('.', '-').replace('_', '-')}"`) || html.includes(e.type), `docs webhook ${e.type}`)
  assert.equal(requests.length, ops.length, 'one Postman request per operation')
})

test('the Postman environment holds placeholders only', () => {
  const env = JSON.parse(files.get('postman/assetmap-sandbox.postman_environment.json')!)
  const key = env.values.find((v: { key: string }) => v.key === 'apiKey')
  assert.ok(!/^am_(live|test)_/.test(key.value), 'no real-looking key')
  assert.equal(key.type, 'secret')
})

test('the docs make no compliance or SLA claims', () => {
  const text = [files.get('docs/site/index.html')!, ...readdirSync(join(ROOT, 'docs', 'guides')).map(f => read(`docs/guides/${f}`))].join('\n')
  assert.ok(!/ISO ?\/?(IEC )?27001|SOC ?2|\bSLA\b|certified/i.test(text))
})

test('every error code found in src/ has a documented meaning', () => {
  const codes = errorCodes(join(ROOT, 'src'))
  assert.ok(codes.length > 30)
  assert.deepEqual(codes.filter(c => !c.meaning).map(c => c.code), [])
  for (const code of Object.keys(MEANINGS)) assert.match(code, /^[A-Z][A-Z0-9_]+$/)
})

test('the markdown renderer escapes HTML and refuses script links', () => {
  const html = renderMarkdown('# T\n\n<script>alert(1)</script> [x](javascript:alert(1)) [ok](/status) `a<b`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two')
  assert.ok(!html.includes('<script>') && !html.includes('javascript:'))
  assert.ok(html.includes('href="/status"') && html.includes('<code>a&lt;b</code>') && html.includes('<table>') && html.includes('<li>two</li>'))
})

test('pack samples come from the real pack functions on sandbox personas', async () => {
  const samples = await packSamples()
  assert.deepEqual(samples.map(s => s.pack), ['lending', 'lending', 'estate', 'wealth'])
  type Data = { result?: { scoreBand?: string; summary?: { leads: number }; narrative?: { source: string } }; totals?: { assets: number } }
  const [steady, stressed, estate, wealth] = samples.map(s => (s.response as { data: Data }).data)
  assert.ok(['A', 'B', 'C', 'D', 'E'].includes(steady.result!.scoreBand!))
  assert.ok(['D', 'E'].includes(stressed.result!.scoreBand!), 'the over-leveraged persona lands low')
  assert.ok(estate.result!.summary!.leads > 0)
  assert.ok(wealth.totals!.assets > 0)
  assert.equal(steady.result!.narrative!.source, 'template')
})

// ---- GET /docs ----------------------------------------------------------------------------------

test('GET /docs serves the site publicly with a strict CSP', async () => {
  const r = await app.inject({ method: 'GET', url: '/docs' })
  assert.equal(r.statusCode, 200)
  assert.match(String(r.headers['content-type']), /^text\/html/)
  assert.match(String(r.headers['content-security-policy']), /default-src 'none'/)
  assert.ok(!/script-src|unsafe-eval|https?:/.test(String(r.headers['content-security-policy'])))
  assert.equal(r.headers['x-content-type-options'], 'nosniff')
  assert.match(String(r.headers['cache-control']), /max-age=\d+/)
  for (const op of ops) assert.ok(r.body.includes(op.operationId), op.operationId)
  assert.ok(!/<script|<link |src="http|href="http/i.test(r.body), 'no scripts and no external resources')
  assert.ok(r.body.includes('href="/status"'))
  assert.equal((await app.inject({ method: 'GET', url: '/docs/' })).statusCode, 200)
  assert.equal((await app.inject({ method: 'GET', url: '/docs', headers: { 'if-none-match': String(r.headers.etag) } })).statusCode, 304)
  assert.ok(!('/docs' in spec.paths) && !('/v1/docs' in spec.paths), 'docs are not part of the OpenAPI document')
})

// ---- TypeScript SDK against the real app -----------------------------------------------------------

test('TypeScript SDK: read operations, idempotency, pagination, errors', async () => {
  const client = new sdk.AssetMapClient({ apiKey: keys.all, baseUrl: base })
  const who = await client.checkAuth()
  assert.equal(who.data.environment, 'sandbox')
  assert.deepEqual([...who.data.scopes].sort(), [...SCOPES].sort())

  const created = []
  for (let i = 0; i < 3; i++) created.push((await client.createCustomer({})).data.id)
  const key = 'dx-test-idempotency-key-1'
  const first = await client.createCustomer({ externalRef: 'dx-ref-1' }, { idempotencyKey: key })
  const replay = await client.createCustomer({ externalRef: 'dx-ref-1' }, { idempotencyKey: key })
  assert.equal(replay.data.id, first.data.id, 'the same Idempotency-Key replays the first answer')

  const page = await client.listCustomers({ limit: 2 })
  assert.equal(page.data.length, 2)
  assert.ok(page.pagination.nextCursor)
  const seen = new Set<string>()
  for await (const c of client.iterateCustomers({ limit: 2 })) seen.add(c.id)
  for (const id of [...created, first.data.id]) assert.ok(seen.has(id), 'the iterator follows every page')

  assert.equal((await client.getCustomer({ customerId: created[0] })).data.id, created[0])
  const personas = await client.listSandboxPersonas()
  assert.equal(personas.success, true)
  assert.equal((await client.getUsage()).success, true)
  assert.equal((await client.getBillingPlan()).success, true)

  await assert.rejects(client.getCustomer({ customerId: '00000000-0000-4000-8000-000000000000' }), (err: Error & { status: number; code: string; requestId: string }) => {
    assert.ok(err instanceof sdk.ApiError)
    assert.equal(err.status, 404)
    assert.equal(err.code, 'CUSTOMER_NOT_FOUND')
    assert.match(err.requestId, /\S/)
    return true
  })
  await assert.rejects(client.listConsents({ customerId: created[0], limit: 0 }), (err: { code: string; status: number }) => err.status === 400 && err.code === 'VALIDATION_ERROR')
  await assert.rejects(new sdk.AssetMapClient({ apiKey: keys.readOnly, baseUrl: base }).createCustomer({}), (err: { code: string; details: { required: string[] } }) => err.code === 'INSUFFICIENT_SCOPE' && err.details.required[0] === 'consent:write')
  await assert.rejects(new sdk.AssetMapClient({ apiKey: 'am_test_nonexistent', baseUrl: base }).checkAuth(), (err: { code: string; status: number }) => err.status === 401 && err.code === 'INVALID_API_KEY')
  await assert.rejects(new sdk.AssetMapClient({ apiKey: keys.all, baseUrl: 'http://127.0.0.1:1' }).checkAuth(), (err: { code: string; status: number }) => err.status === 0 && err.code === 'NETWORK_ERROR')
})

test('TypeScript SDK: consent, data push and a consented read', async () => {
  const client = new sdk.AssetMapClient({ apiKey: keys.all, baseUrl: base })
  const customerId = (await client.createCustomer({})).data.id
  const now = Date.now()
  const consent = (await client.recordConsent({ customerId }, {
    purpose: 'credit_assessment', dataScopes: ['accounts', 'transactions'], grantedAt: new Date(now - 86_400_000).toISOString(),
    expiresAt: new Date(now + 30 * 86_400_000).toISOString(), collectedBy: 'institution_digital',
  })).data
  const pushed = await client.pushCustomerData({ customerId }, {
    consentId: consent.id, source: 'account_aggregator',
    accounts: [{ type: 'savings', institution: 'Example Bank', accountRef: '123456789012', currentValue: '1,000.00', nominee: 'registered' }],
  })
  assert.equal(pushed.data.accounts.stored, 1)
  const assets = await client.listHoldings({ customerId, purpose: 'credit_assessment' })
  assert.equal(assets.data.holdings.length, 1)
  const items = []
  for await (const h of client.iterateHoldings({ customerId, purpose: 'credit_assessment' })) items.push(h)
  assert.equal(items.length, 1)
  const receipt = await client.getConsentReceipt({ consentId: consent.id })
  assert.ok(receipt instanceof Uint8Array && receipt.length > 100, 'a PDF comes back as bytes')
  await assert.rejects(client.listHoldings({ customerId, purpose: 'wealth_advisory' }), (err: { code: string }) => err.code === 'CONSENT_REQUIRED')
})

test('TypeScript SDK: signed requests are accepted by the gateway (with and without a body or query)', async () => {
  const client = new sdk.AssetMapClient({ apiKey: keys.signed, baseUrl: base, signingSecret })
  assert.equal((await client.checkAuth()).data.signingRequired, true)
  assert.equal((await client.listCustomers({ limit: 5 })).success, true)
  assert.equal((await client.createCustomer({ externalRef: 'signed-ref' })).success, true)
  await assert.rejects(new sdk.AssetMapClient({ apiKey: keys.signed, baseUrl: base }).checkAuth(), (err: { code: string }) => err.code === 'SIGNATURE_REQUIRED')
  await assert.rejects(new sdk.AssetMapClient({ apiKey: keys.signed, baseUrl: base, signingSecret: 'wrong-secret' }).checkAuth(), (err: { code: string }) => err.code === 'SIGNATURE_INVALID')
})

test('TypeScript SDK: verifyWebhookSignature matches the gateway signer', async () => {
  const secret = 'whsec_dx_test_secret'
  const body = JSON.stringify({ id: 'e1', type: 'webhook.test', data: { message: 'héllo' } })
  const ts = Math.floor(Date.now() / 1000)
  const signature = signatureHeader([secret], ts, body)
  const h = { timestamp: String(ts), signature }
  assert.equal(await sdk.verifyWebhookSignature(secret, body, h), true)
  assert.equal(await sdk.verifyWebhookSignature(secret, new TextEncoder().encode(body), h), true, 'raw bytes work too')
  assert.equal(await sdk.verifyWebhookSignature(secret, body + ' ', h), false, 'a changed body fails')
  assert.equal(await sdk.verifyWebhookSignature('another-secret', body, h), false)
  assert.equal(await sdk.verifyWebhookSignature(secret, body, { timestamp: String(ts - 400), signature: signatureHeader([secret], ts - 400, body) }), false, 'older than 5 minutes')
  assert.equal(await sdk.verifyWebhookSignature(secret, body, { timestamp: String(ts), signature: 'v1=' + 'a'.repeat(64) }), false)
  const rotated = signatureHeader(['whsec_new_secret', secret], ts, body)
  assert.equal(await sdk.verifyWebhookSignature(secret, body, { timestamp: String(ts), signature: rotated }), true, 'either secret during a rotation')
  assert.equal(await sdk.verifyWebhookSignature(secret, body, { timestamp: 'abc', signature }), false)
})

// ---- Python SDK ------------------------------------------------------------------------------------

async function findPython(): Promise<string | null> {
  for (const cmd of ['python3', 'python']) {
    try {
      const { stdout, stderr } = await run(cmd, ['--version'])
      if (/Python 3\.\d+/.test(stdout + stderr)) return cmd
    } catch { /* not on PATH, or a stub that does not run */ }
  }
  return null
}

test('Python SDK: calls, pagination, errors, signing and webhook verification against the real app', async t => {
  const python = await findPython()
  if (!python) return t.skip('python3/python is not on PATH: the Python SDK was not exercised')

  const secret = 'whsec_dx_test_secret'
  const body = JSON.stringify({ id: 'e2', type: 'webhook.test', data: { message: 'hello' } })
  const ts = Math.floor(Date.now() / 1000)
  const dir = mkdtempSync(join(tmpdir(), 'dx-py-'))
  const script = join(dir, 'check.py')
  writeFileSync(script, `
import json, os, sys
sys.path.insert(0, os.environ["SDK_DIR"])
from assetmap_gateway import ApiError, AssetMapClient, verify_webhook_signature

base = os.environ["BASE_URL"]
out = {}
c = AssetMapClient(api_key=os.environ["KEY_ALL"], base_url=base)
out["env"] = c.check_auth()["data"]["environment"]
ids = [c.create_customer({})["data"]["id"] for _ in range(3)]
out["created"] = len(ids)
seen = [x["id"] for x in c.iterate_customers(limit=2)]
out["iterated_all"] = all(i in seen for i in ids)
out["page"] = len(c.list_customers(limit=2)["data"])
try:
    c.get_customer("00000000-0000-4000-8000-000000000000")
except ApiError as e:
    out["error"] = [e.status, e.code, bool(e.request_id)]
try:
    AssetMapClient(api_key="am_test_nonexistent", base_url=base).check_auth()
except ApiError as e:
    out["bad_key"] = [e.status, e.code]
try:
    AssetMapClient(api_key=os.environ["KEY_ALL"], base_url="http://127.0.0.1:1").check_auth()
except ApiError as e:
    out["network"] = [e.status, e.code]
s = AssetMapClient(api_key=os.environ["KEY_SIGNED"], base_url=base, signing_secret=os.environ["SIGNING_SECRET"])
out["signed_get"] = s.list_customers(limit=3)["success"]
out["signed_post"] = s.create_customer({"externalRef": "py-signed"})["success"]
out["audit_from_kw"] = c.list_audit_events(limit=1, from_="2020-01-01T00:00:00Z")["success"]
raw, tsv, sig = os.environ["WH_BODY"], os.environ["WH_TS"], os.environ["WH_SIG"]
out["wh_ok"] = verify_webhook_signature(os.environ["WH_SECRET"], raw, tsv, sig)
out["wh_bytes"] = verify_webhook_signature(os.environ["WH_SECRET"], raw.encode(), tsv, sig)
out["wh_tampered"] = verify_webhook_signature(os.environ["WH_SECRET"], raw + " ", tsv, sig)
out["wh_old"] = verify_webhook_signature(os.environ["WH_SECRET"], raw, tsv, sig, now=int(tsv) + 400)
print(json.dumps(out))
`)
  try {
    const { stdout } = await run(python, [script], {
      env: {
        ...process.env, SDK_DIR: join(ROOT, 'sdk', 'python'), BASE_URL: base, KEY_ALL: keys.all, KEY_SIGNED: keys.signed, SIGNING_SECRET: signingSecret,
        WH_SECRET: secret, WH_BODY: body, WH_TS: String(ts), WH_SIG: signatureHeader([secret], ts, body),
      },
      timeout: 60_000,
    })
    const out = JSON.parse(stdout.trim().split('\n').pop()!)
    assert.deepEqual(out, {
      env: 'sandbox', created: 3, iterated_all: true, page: 2, error: [404, 'CUSTOMER_NOT_FOUND', true], bad_key: [401, 'INVALID_API_KEY'], network: [0, 'NETWORK_ERROR'],
      signed_get: true, signed_post: true, audit_from_kw: true, wh_ok: true, wh_bytes: true, wh_tampered: false, wh_old: false,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
