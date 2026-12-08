// Contract tests: real responses from a seeded sandbox, validated against the OpenAPI document the
// gateway serves. Plus the read endpoints' behaviour on the synthetic personas, pagination, and
// deprecation headers.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { Ajv2020 } from 'ajv/dist/2020.js'
import addFormatsModule from 'ajv-formats'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { createApiKey } from '../auth/apiKeys.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { applyV1Pipeline } from './pipeline.js'
import { buildOpenApi } from './openapi.js'
import { runNextJob } from '../packs/jobs.js'
import { multipartBody } from '../testing/multipart.js'
import { generateStatement } from '../sandbox/statementFiles.js'
import { useClassifier } from '../testing/statementClassifier.js'
import { setWebhookTransportForTests } from '../webhooks/transport.js'

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => void
const app: FastifyInstance = await testApp()
// A deprecated route, outside the documented surface, to check the headers
await app.register(async (scope) => {
  applyV1Pipeline(scope)
  scope.get('/old', { config: { deprecated: { since: '2026-10-01', sunset: '2027-06-30', link: 'https://docs.example/migrate' } } }, async () => ({ success: true }))
}, { prefix: '/v1/__test' })

let S: TestOrg
let key = ''
let spec: Record<string, any>
let ajv: Ajv2020
const ids: Record<string, string> = {}
const covered = new Set<string>()

before(async () => {
  await requireEnforcedRls()
  S = await createTestOrg('Contract', { seedSandbox: true })
  await setRateLimitPolicy(S.orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  key = (await createApiKey(S.ctx(), { name: 'contract', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
  const res = await app.inject({ method: 'GET', url: '/v1/openapi.json' })
  assert.equal(res.statusCode, 200, 'served without authentication')
  spec = res.json()
  ajv = new Ajv2020({ strict: false, allErrors: true })
  addFormats(ajv)
  ajv.addSchema({ ...spec, $id: 'openapi' })
  const personas = (await call('GET', '/sandbox/personas')).json().data as { id: string; customerId: string }[]
  for (const p of personas) ids[p.id] = p.customerId
})

type Res = Awaited<ReturnType<FastifyInstance['inject']>>
async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, apiKey = key): Promise<Res> {
  return app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })
}

const ptr = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1')
/** Validate a response against the spec for this operation and status; records the operation as covered. */
function conforms(res: Res, method: string, path: string): any {
  const op = spec.paths[path]?.[method.toLowerCase()]
  assert.ok(op, `${method} ${path} is documented`)
  const status = String(res.statusCode)
  assert.ok(op.responses[status], `${method} ${path}: status ${status} is documented (body: ${res.body.slice(0, 200)})`)
  const type = String(res.headers['content-type']).split(';')[0]
  const media = op.responses[status].content?.[type]
  assert.ok(media, `${method} ${path} ${status}: ${type} is documented`)
  if (type === 'application/json') {
    const ref = `openapi#/paths/${ptr(path)}/${method.toLowerCase()}/responses/${status}/content/${ptr(type)}/schema`
    const validate = ajv.getSchema(ref) ?? ajv.compile({ $ref: ref })
    const body = res.json()
    assert.ok(validate(body), `${method} ${path} ${status} does not match the spec: ${JSON.stringify(validate.errors?.slice(0, 3))}`)
    covered.add(`${method} ${path}`)
    return body
  }
  covered.add(`${method} ${path}`)
  return null
}

const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()

test('the OpenAPI document is complete and well-formed', () => {
  assert.equal(spec.openapi, '3.1.0')
  assert.match(spec.info.version, /^1\.\d+\.\d+$/)
  const ops = Object.entries(spec.paths).flatMap(([path, methods]) => Object.entries(methods as object).map(([m, op]) => ({ path, method: m, op: op as any })))
  assert.equal(ops.length, 50, `${ops.length} operations`)
  const opIds = ops.map(o => o.op.operationId)
  assert.equal(new Set(opIds).size, opIds.length, 'operationIds are unique')
  for (const { path, method, op } of ops) {
    assert.ok(op.summary && op.tags?.length, `${method} ${path} has a summary and tags`)
    for (const s of ['401', '429', '500']) assert.ok(op.responses[s], `${method} ${path} documents ${s}`)
    for (const p of path.match(/\{(\w+)\}/g) ?? []) {
      assert.ok(op.parameters.some((x: any) => x.in === 'path' && `{${x.name}}` === p), `${method} ${path} documents ${p}`)
    }
    if (method === 'post') assert.ok(op.parameters.some((x: any) => x.name === 'Idempotency-Key'))
    assert.ok(Array.isArray(op['x-required-scopes']))
  }
  // Every $ref resolves
  const refs = JSON.stringify(spec).match(/"#\/components\/schemas\/[A-Za-z]+"/g) ?? []
  for (const r of new Set(refs)) assert.ok(spec.components.schemas[r.slice(22, -1)], r)
  // Test-only routes and the document itself are not part of the contract
  assert.ok(!Object.keys(spec.paths).some(p => p.includes('__test') || p.endsWith('openapi.json')))
})

test('contract: account, customers and consents', async () => {
  conforms(await call('GET', '/auth/check'), 'GET', '/v1/auth/check')
  const usage = conforms(await call('GET', '/usage'), 'GET', '/v1/usage')
  assert.equal(usage.data.resources.customers, 17)
  assert.ok(usage.data.organization.daily.used >= 1)

  const created = conforms(await call('POST', '/customers', { externalRef: 'CONTRACT-1' }), 'POST', '/v1/customers')
  conforms(await call('POST', '/customers', { externalRef: 'CONTRACT-1' }), 'POST', '/v1/customers')
  const cid = created.data.id
  conforms(await call('GET', `/customers/${cid}`), 'GET', '/v1/customers/{customerId}')
  const consent = conforms(await call('POST', `/customers/${cid}/consents`, {
    purpose: 'wealth_advisory', dataScopes: ['investments'], grantedAt: iso(-1), expiresAt: iso(90), collectedBy: 'institution_digital',
  }), 'POST', '/v1/customers/{customerId}/consents').data
  conforms(await call('GET', `/customers/${cid}/consents`), 'GET', '/v1/customers/{customerId}/consents')
  conforms(await call('GET', `/consents/${consent.id}`), 'GET', '/v1/consents/{consentId}')
  conforms(await call('GET', `/consents/${consent.id}/receipt?format=json`), 'GET', '/v1/consents/{consentId}/receipt')
  conforms(await call('GET', `/consents/${consent.id}/receipt`), 'GET', '/v1/consents/{consentId}/receipt')
  const pushed = conforms(await call('POST', `/customers/${cid}/data`, {
    consentId: consent.id, source: 'institution_records',
    accounts: [{ type: 'mutual_fund', institution: 'Bluehill', accountRef: 'F-1', currentValue: 1000 }, { type: 'savings', institution: 'B', accountRef: 'S-1', currentValue: 5 }],
  }), 'POST', '/v1/customers/{customerId}/data')
  assert.equal(pushed.data.accounts.rejected, 1)

  // An investments-only consent: net worth is explicitly partial
  const nw = conforms(await call('GET', `/customers/${cid}/networth?purpose=wealth_advisory`), 'GET', '/v1/customers/{customerId}/networth')
  assert.equal(nw.data.totals.netWorth, 1000)
  assert.equal(nw.data.completeness.partial, true)
  assert.ok(nw.data.completeness.reasons.includes('LIABILITIES_NOT_CONSENTED'))
  // Cashflow and insurance gaps need transactions / insurance in the consent
  const cf = conforms(await call('GET', `/customers/${cid}/cashflow?purpose=wealth_advisory`), 'GET', '/v1/customers/{customerId}/cashflow')
  assert.equal(cf.error.code, 'CONSENT_REQUIRED')
  assert.deepEqual(cf.error.details.requiredScopes, ['transactions'])
  const ig = conforms(await call('GET', `/customers/${cid}/insurance-gaps?purpose=wealth_advisory`), 'GET', '/v1/customers/{customerId}/insurance-gaps')
  assert.equal(ig.error.details.reason, 'scope_not_covered')

  conforms(await call('POST', `/consents/${consent.id}/revoke`, { reason: 'customer_request' }), 'POST', '/v1/consents/{consentId}/revoke')
})

test('contract: holdings, net worth, cashflow and insurance gaps on the personas', async () => {
  const salaried = ids.salaried_it_bengaluru
  const holdings = conforms(await call('GET', `/customers/${salaried}/assets?purpose=credit_assessment`), 'GET', '/v1/customers/{customerId}/assets')
  assert.ok(holdings.data.holdings.length >= 9)
  assert.ok(holdings.data.dataFreshness.lastUpdatedAt)

  const nw = conforms(await call('GET', `/customers/${salaried}/networth?purpose=credit_assessment`), 'GET', '/v1/customers/{customerId}/networth')
  assert.equal(nw.data.completeness.partial, false)
  assert.ok(nw.data.totals.liabilities > 4_000_000)
  assert.equal(nw.data.totals.netWorth, Math.round((nw.data.totals.assets - nw.data.totals.liabilities) * 100) / 100)
  assert.ok(nw.data.completeness.reasons.includes('INCLUDES_SELF_DECLARED_VALUES'), 'the flat is self-declared')

  const cf = conforms(await call('GET', `/customers/${salaried}/cashflow?purpose=credit_assessment`), 'GET', '/v1/customers/{customerId}/cashflow')
  assert.ok(cf.data.period.fullMonths >= 10)
  assert.ok(cf.data.summary.averageMonthlyIncome > 130_000 && cf.data.summary.averageMonthlyIncome < 155_000, String(cf.data.summary.averageMonthlyIncome))
  assert.ok(cf.data.summary.incomeVariability < 0.1)
  const emi = cf.data.recurring.obligations.find((r: any) => r.category === 'emi')
  assert.equal(emi.typicalAmount, 38450)
  assert.equal(emi.frequency, 'monthly')
  assert.ok(cf.data.recurring.income.some((r: any) => r.category === 'salary'))

  // Over-indebted: obligations eat most of the income, three EMIs are detected
  const debt = (await call('GET', `/customers/${ids.heavily_indebted_mumbai}/cashflow?purpose=credit_assessment`)).json().data
  assert.ok(debt.summary.averageMonthlyObligations / debt.summary.averageMonthlyIncome > 0.6)
  assert.equal(debt.recurring.obligations.filter((r: any) => r.category === 'emi').length, 3)
  assert.ok(debt.categories.some((c: any) => c.category === 'fees_charges'), 'bounce charges')

  // Thin file: few months, so variability is not computed
  const thin = (await call('GET', `/customers/${ids.thin_file_gig_worker_delhi}/cashflow?purpose=credit_assessment`)).json().data
  assert.ok(thin.period.months <= 5)
  assert.equal(thin.recurring.obligations.filter((r: any) => r.category === 'emi').length, 0)

  // Forgotten assets: ended policy flagged as a possible unclaimed amount, nominee gaps counted
  const gaps = conforms(await call('GET', `/customers/${ids.unclaimed_assets_kolkata}/insurance-gaps?purpose=estate_planning`), 'GET', '/v1/customers/{customerId}/insurance-gaps')
  assert.ok(gaps.data.policies.some((p: any) => p.status === 'ended' && p.possiblyUnclaimedAmount === 418000))
  assert.ok(gaps.data.nomineeGaps.notRegistered >= 4)
  assert.ok(gaps.data.reasonCodes.includes('NO_HEALTH_COVER'))
  const it = (await call('GET', `/customers/${salaried}/insurance-gaps?purpose=insurance_advisory`)).json().data
  assert.ok(['adequate', 'gap'].includes(it.coverage.life.status))
  assert.equal(it.coverage.life.basis.incomeMultiple, 10)

  conforms(await call('GET', '/sandbox/personas'), 'GET', '/v1/sandbox/personas')
  conforms(await call('POST', '/sandbox/reset', {}), 'POST', '/v1/sandbox/reset')
})

test('cursor pagination walks every item exactly once, and rejects foreign or broken cursors', async () => {
  const seen: string[] = []
  let cursor: string | null = null
  let pages = 0
  do {
    const r: Res = await call('GET', `/customers?limit=4${cursor ? `&cursor=${cursor}` : ''}`)
    const body = conforms(r, 'GET', '/v1/customers')
    seen.push(...body.data.map((c: any) => c.id))
    cursor = body.pagination.nextCursor
    pages++
  } while (cursor && pages < 20)
  assert.equal(new Set(seen).size, seen.length, 'no duplicates')
  assert.equal(seen.length, 18, '17 sandbox customers + 1 created above')

  const hni = ids.hni_gurugram
  const all = (await call('GET', `/customers/${hni}/assets?purpose=wealth_advisory&limit=200`)).json().data.holdings.map((h: any) => h.id)
  const walked: string[] = []
  let c: string | null = null
  do {
    const body: any = (await call('GET', `/customers/${hni}/assets?purpose=wealth_advisory&limit=3${c ? `&cursor=${c}` : ''}`)).json()
    walked.push(...body.data.holdings.map((h: any) => h.id))
    c = body.pagination.nextCursor
  } while (c)
  assert.deepEqual(walked, all)

  const holdingsCursor = (await call('GET', `/customers/${hni}/assets?purpose=wealth_advisory&limit=1`)).json().pagination.nextCursor
  for (const bad of [holdingsCursor, 'not-a-cursor', Buffer.from('{"v":1,"l":"customers","k":["x"]}').toString('base64url')]) {
    const r = await call('GET', `/customers?cursor=${encodeURIComponent(bad)}`)
    conforms(r, 'GET', '/v1/customers')
    assert.equal(r.json().error.code, 'INVALID_CURSOR')
  }
  const tooMany = await call('GET', '/customers?limit=500')
  assert.equal(tooMany.statusCode, 400)
})

test('error responses follow the error envelope in the spec', async () => {
  const missing = await app.inject({ method: 'GET', url: '/v1/usage' })
  conforms(missing, 'GET', '/v1/usage')
  conforms(await call('GET', '/customers/00000000-0000-4000-8000-000000000000'), 'GET', '/v1/customers/{customerId}')
  conforms(await call('GET', `/customers/${ids.demo_consent_expired}/networth?purpose=credit_assessment`), 'GET', '/v1/customers/{customerId}/networth')
  conforms(await call('GET', `/customers/${ids.demo_no_consent}/assets?purpose=credit_assessment`), 'GET', '/v1/customers/{customerId}/assets')
  conforms(await call('GET', `/customers/${ids.salaried_it_bengaluru}/networth`), 'GET', '/v1/customers/{customerId}/networth')
})

test('responses never carry internal hashes or raw identifiers', async () => {
  for (const url of [`/customers/${ids.salaried_it_bengaluru}/assets?purpose=credit_assessment`, `/customers/${ids.salaried_it_bengaluru}/cashflow?purpose=credit_assessment`,
    `/customers/${ids.salaried_it_bengaluru}/networth?purpose=credit_assessment`, `/customers/${ids.salaried_it_bengaluru}/insurance-gaps?purpose=credit_assessment`]) {
    const body = (await call('GET', url)).body
    for (const forbidden of ['account_ref_hash', 'counterparty_hash', 'fingerprint', 'external_ref_hash', 'org_id', 'NIMBUS', 'SALARY ']) {
      assert.ok(!body.includes(forbidden), `${url} contains ${forbidden}`)
    }
    assert.ok(!/\d{9,}/.test(body.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|"ref":"[0-9a-f]{16}"/g, '')), `${url} contains a long digit run`)
  }
})

test('contract: lending, estate and wealth packs', async () => {
  const drain = async () => { while (await runNextJob('contract', { info: () => {}, warn: () => {}, error: () => {} })) { /* run every ready job */ } }
  const salaried = ids.salaried_it_bengaluru
  const req = conforms(await call('POST', `/customers/${salaried}/assessments`, { loan: { amount: 800000, tenureMonths: 48 } }), 'POST', '/v1/customers/{customerId}/assessments')
  conforms(await call('GET', `/assessments/${req.data.id}`), 'GET', '/v1/assessments/{assessmentId}')
  await drain()
  const done = conforms(await call('GET', `/assessments/${req.data.id}`), 'GET', '/v1/assessments/{assessmentId}')
  assert.equal(done.data.status, 'completed')
  conforms(await call('GET', `/customers/${salaried}/assessments`), 'GET', '/v1/customers/{customerId}/assessments')
  conforms(await call('POST', `/assessments/${req.data.id}/feedback`, { kind: 'dispute', reasonCode: 'data_outdated' }), 'POST', '/v1/assessments/{assessmentId}/feedback')
  conforms(await call('POST', `/customers/${ids.demo_no_consent}/assessments`, {}), 'POST', '/v1/customers/{customerId}/assessments')

  const er = conforms(await call('POST', `/customers/${ids.unclaimed_assets_kolkata}/estate-reports`, {}), 'POST', '/v1/customers/{customerId}/estate-reports')
  conforms(await call('GET', `/estate-reports/${er.data.id}?format=pdf`), 'GET', '/v1/estate-reports/{reportId}')
  await drain()
  conforms(await call('GET', `/estate-reports/${er.data.id}`), 'GET', '/v1/estate-reports/{reportId}')
  conforms(await call('GET', `/estate-reports/${er.data.id}?format=pdf`), 'GET', '/v1/estate-reports/{reportId}')
  conforms(await call('POST', `/estate-reports/${er.data.id}/feedback`, { kind: 'feedback', reasonCode: 'helpful' }), 'POST', '/v1/estate-reports/{reportId}/feedback')
  conforms(await call('GET', `/customers/${ids.hni_gurugram}/wealth?purpose=wealth_advisory`), 'GET', '/v1/customers/{customerId}/wealth')
})

test('contract: webhooks, and delivered events match the webhooks section of the spec', async () => {
  const bodies: string[] = []
  setWebhookTransportForTests({ validateUrl: async () => {}, send: async (_u, _h, body) => { bodies.push(body); return { statusCode: 200, errorCode: null, durationMs: 1 } } })
  try {
    const drain = async () => { while (await runNextJob('contract', { info: () => {}, warn: () => {}, error: () => {} })) { /* run every ready job */ } }
    const ep = conforms(await call('POST', '/webhooks', { url: 'https://hooks.example/c', eventTypes: ['consent.revoked', 'data.refreshed'] }), 'POST', '/v1/webhooks').data
    conforms(await call('GET', '/webhooks'), 'GET', '/v1/webhooks')
    conforms(await call('GET', `/webhooks/${ep.id}`), 'GET', '/v1/webhooks/{webhookId}')
    conforms(await call('PATCH', `/webhooks/${ep.id}`, { description: 'contract' }), 'PATCH', '/v1/webhooks/{webhookId}')
    conforms(await call('POST', `/webhooks/${ep.id}/rotate-secret`, { overlapHours: 1 }), 'POST', '/v1/webhooks/{webhookId}/rotate-secret')
    const t = conforms(await call('POST', `/webhooks/${ep.id}/test`), 'POST', '/v1/webhooks/{webhookId}/test').data
    const cid = (await call('POST', '/customers', {})).json().data.id
    const consent = (await call('POST', `/customers/${cid}/consents`, { purpose: 'credit_assessment', dataScopes: ['accounts'], grantedAt: iso(-1), expiresAt: iso(30), collectedBy: 'institution_digital' })).json().data
    await call('POST', `/customers/${cid}/data`, { consentId: consent.id, source: 'institution_records', accounts: [{ type: 'savings', institution: 'B', accountRef: 'S-7', currentValue: 9 }] })
    await call('POST', `/consents/${consent.id}/revoke`, {})
    await drain()
    conforms(await call('GET', '/webhook-deliveries'), 'GET', '/v1/webhook-deliveries')
    conforms(await call('GET', `/webhook-deliveries/${t.deliveryId}`), 'GET', '/v1/webhook-deliveries/{deliveryId}')
    conforms(await call('POST', `/webhook-deliveries/${t.deliveryId}/replay`), 'POST', '/v1/webhook-deliveries/{deliveryId}/replay')
    await drain()
    const types = new Set<string>()
    for (const raw of bodies) {
      const body = JSON.parse(raw)
      types.add(body.type)
      const ref = `openapi#/webhooks/${ptr(body.type)}/post/requestBody/content/application~1json/schema`
      const validate = ajv.getSchema(ref) ?? ajv.compile({ $ref: ref })
      assert.ok(validate(body), `${body.type} does not match the published schema: ${JSON.stringify(validate.errors?.slice(0, 2))}`)
    }
    assert.deepEqual([...types].sort(), ['consent.revoked', 'data.refreshed', 'webhook.test'])
    conforms(await call('DELETE', `/webhooks/${ep.id}`), 'DELETE', '/v1/webhooks/{webhookId}')
  } finally {
    setWebhookTransportForTests(null)
  }
})

test('contract: erasure, certificates, audit log and retention policy', async () => {
  conforms(await call('GET', '/retention-policy'), 'GET', '/v1/retention-policy')
  const cid = (await call('POST', '/customers', {})).json().data.id
  const cert = conforms(await call('POST', `/customers/${cid}/erasure`, { reason: 'institution_request' }), 'POST', '/v1/customers/{customerId}/erasure').data
  conforms(await call('POST', `/customers/${cid}/erasure`, { reason: 'institution_request' }), 'POST', '/v1/customers/{customerId}/erasure')
  conforms(await call('GET', `/erasure-certificates/${cert.certificateId}`), 'GET', '/v1/erasure-certificates/{certificateId}')
  conforms(await call('GET', `/erasure-certificates/${cert.certificateId}?format=pdf`), 'GET', '/v1/erasure-certificates/{certificateId}')
  conforms(await call('GET', '/audit-events?limit=3'), 'GET', '/v1/audit-events')
  conforms(await call('GET', '/audit-events/export'), 'GET', '/v1/audit-events/export')
})

test('contract: billing plan and statements', async () => {
  conforms(await call('GET', '/billing/plan'), 'GET', '/v1/billing/plan')
  conforms(await call('GET', '/billing/statement'), 'GET', '/v1/billing/statement')
  conforms(await call('GET', '/billing/statement?format=csv'), 'GET', '/v1/billing/statement')
  conforms(await call('GET', '/billing/statement?format=pdf'), 'GET', '/v1/billing/statement')
  conforms(await call('GET', '/billing/statement?month=1999-99'), 'GET', '/v1/billing/statement')
})

test('contract: bank statements (multipart upload and read)', async () => {
  useClassifier()                      // the backend's classifier is not reachable from a test run
  const cid = (await call('POST', '/customers', {})).json().data.id
  await call('POST', `/customers/${cid}/consents`, { purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: iso(-1), expiresAt: iso(30), collectedBy: 'institution_digital' })
  const g = await generateStatement({ seed: 'contract', layout: 'zenith', kind: 'csv', rows: 5 })
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
  const up = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${key}`, 'content-type': contentType }, payload: body })
  const received = conforms(up, 'POST', '/v1/customers/{customerId}/statements').data
  conforms(await call('GET', `/statements/${received.statementId}`), 'GET', '/v1/statements/{statementId}')
  while (await runNextJob('contract', { info: () => {}, warn: () => {}, error: () => {} })) { /* process it */ }
  const done = conforms(await call('GET', `/statements/${received.statementId}`), 'GET', '/v1/statements/{statementId}').data
  assert.equal(done.status, 'parsed')
  const sid = received.statementId
  conforms(await call('GET', `/statements/${sid}/analysis`), 'GET', '/v1/statements/{statementId}/analysis')
  conforms(await call('GET', `/statements/${sid}/integrity`), 'GET', '/v1/statements/{statementId}/integrity')
  conforms(await call('GET', `/statements/${sid}/report`), 'GET', '/v1/statements/{statementId}/report')
  const pdf = await call('GET', `/statements/${sid}/report?format=pdf`)
  assert.equal(pdf.statusCode, 200)
  conforms(pdf, 'GET', '/v1/statements/{statementId}/report')
  conforms(await call('GET', `/statements/${sid}/transactions?limit=2`), 'GET', '/v1/statements/{statementId}/transactions')
  // a set needs two statements of the same customer
  const g2 = await generateStatement({ seed: 'contract2', layout: 'zenith', kind: 'csv', rows: 5 })
  const m2 = multipartBody({ file: { bytes: g2.bytes, filename: g2.filename, contentType: g2.contentType } })
  const up2 = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${key}`, 'content-type': m2.contentType }, payload: m2.body })
  const sid2 = up2.json().data.statementId
  while (await runNextJob('contract', { info: () => {}, warn: () => {}, error: () => {} })) { /* process it */ }
  const created = conforms(await call('POST', `/customers/${cid}/statement-sets`, { statement_ids: [sid, sid2] }), 'POST', '/v1/customers/{customerId}/statement-sets').data
  while (await runNextJob('contract', { info: () => {}, warn: () => {}, error: () => {} })) { /* process it */ }
  conforms(await call('GET', `/statement-sets/${created.statementSetId}`), 'GET', '/v1/statement-sets/{statementSetId}')
})

test('every documented operation was exercised by these contract tests', () => {
  const documented = Object.entries(spec.paths).flatMap(([path, methods]) => Object.keys(methods as object).map(m => `${m.toUpperCase()} ${path}`))
  assert.deepEqual(documented.filter(d => !covered.has(d)), [])
})

test('deprecated routes announce it: Deprecation, Sunset and Link headers, and deprecated in OpenAPI', async () => {
  const r = await call('GET', '/__test/old')
  assert.equal(r.headers.deprecation, `@${Date.parse('2026-10-01') / 1000}`)
  assert.equal(r.headers.sunset, 'Wed, 30 Jun 2027 00:00:00 GMT')
  assert.equal(r.headers.link, '<https://docs.example/migrate>; rel="deprecation"')
  const doc = buildOpenApi([{ method: 'GET', url: '/v1/old', schema: { summary: 'Old', tags: ['X'] }, config: { deprecated: { since: '2026-10-01', sunset: '2027-06-30', link: 'x' } } }]) as any
  assert.equal(doc.paths['/v1/old'].get.deprecated, true)
  assert.equal(doc.paths['/v1/old'].get['x-sunset'], '2027-06-30')
})
