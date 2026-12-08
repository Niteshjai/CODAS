// Phase 9: metering, plans and limits, statements, invoice drafts.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { withTenant } from '../tenancy/context.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { runNextJob } from '../packs/jobs.js'
import '../packs/results.js'
import { meter, istMonth, flushApiCallMeter } from './meter.js'
import { getEffectivePlan, setOrgPlan } from './plans.js'
import { buildStatement, statementCsv, statementPdf } from './statement.js'
import { draftGstInvoice, setBillingProfile, supplierFromEnv } from './invoice.js'

const app: FastifyInstance = await testApp()
const log = { info: () => {}, warn: () => {}, error: () => {} }
let S: TestOrg     // sandbox only
let P: TestOrg     // production enabled
let Q: TestOrg     // another production org
const keys: Record<string, string> = {}

before(async () => {
  await requireEnforcedRls()
  S = await createTestOrg('BillS')
  P = await createTestOrg('BillP', { status: 'active', production: true })
  Q = await createTestOrg('BillQ', { status: 'active', production: true })
  keys.S = (await createApiKey(S.ctx(), { name: 's', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
  keys.P = (await createApiKey(P.ctx('production'), { name: 'p', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
  keys.Q = (await createApiKey(Q.ctx('production'), { name: 'q', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
})

const call = (k: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${keys[k]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()
const settle = () => flushApiCallMeter()       // API calls are counted in memory and flushed every second
async function drain() { while (await runNextJob('t', log)) { /* run every ready job */ } }
async function customer(k: string) {
  const cid = (await call(k, 'POST', '/customers', {})).json().data.id
  const consent = (await call(k, 'POST', `/customers/${cid}/consents`, { purpose: 'credit_assessment', dataScopes: ['accounts', 'transactions'], grantedAt: iso(-1), expiresAt: iso(30), collectedBy: 'institution_digital' })).json().data
  await call(k, 'POST', `/customers/${cid}/data`, { consentId: consent.id, source: 'institution_records', accounts: [{ type: 'savings', institution: 'B', accountRef: 'S1', currentValue: 100 }] })
  return cid as string
}

test('every authenticated API call is metered by operation; errors separately; the spec itself is not', async () => {
  await call('S', 'GET', '/auth/check')
  await call('S', 'GET', '/auth/check')
  await call('S', 'GET', '/customers/00000000-0000-4000-8000-000000000000')     // 404
  await app.inject({ method: 'GET', url: '/v1/openapi.json' })
  await settle()
  const rows = (await withTenant(S.ctx(), c => c.query(`SELECT meter, dimension, quantity::int AS q FROM b2b.usage_daily WHERE meter IN ('api_calls', 'api_errors') ORDER BY meter, dimension`))).rows
  assert.deepEqual(rows, [{ meter: 'api_calls', dimension: 'checkAuth', q: 2 }, { meter: 'api_errors', dimension: 'getCustomer', q: 1 }])
})

// A burst must not queue one database write per call (the load test showed that starving requests
// of connections): calls are summed in memory and written as one upsert per flush
test('API-call metering is batched: a burst becomes one summed counter, written only on flush', async () => {
  const count = async () => Number((await withTenant(S.ctx(), c => c.query(
    `SELECT COALESCE(sum(quantity), 0) AS q FROM b2b.usage_daily WHERE meter = 'api_calls' AND dimension = 'checkAuth'`))).rows[0].q)
  await settle()
  const before = await count()
  await Promise.all(Array.from({ length: 25 }, () => call('S', 'GET', '/auth/check')))
  await settle()
  assert.equal(await count(), before + 25, 'the flush adds the whole burst (the 1 s timer may have written part of it)')
  await settle()
  assert.equal(await count(), before + 25, 'a second flush adds nothing')
  const rows = await withTenant(S.ctx(), c => c.query(`SELECT 1 FROM b2b.usage_daily WHERE meter = 'api_calls' AND dimension = 'checkAuth'`))
  assert.equal(rows.rowCount, 1, 'one counter row per org, environment, day and operation')
})

test('plans: sandbox and pilot by default; the plan sets the rate limits unless an override exists', async () => {
  assert.equal((await withTenant(S.ctx(), c => getEffectivePlan(c, S.ctx()))).code, 'sandbox')
  assert.equal((await withTenant(P.ctx('production'), c => getEffectivePlan(c, P.ctx('production')))).code, 'pilot')
  let r = await call('P', 'GET', '/auth/check')
  assert.equal(r.headers['x-ratelimit-limit'], '600', 'pilot per-key limit')
  await setOrgPlan(P.orgId, 'production', 'growth', {}, { operator: 'test-suite' })
  r = await call('P', 'GET', '/auth/check')
  assert.equal(r.headers['x-ratelimit-limit'], '1200', 'growth per-key limit, immediately')
  assert.equal(r.headers['x-quota-limit'], '500000')
  await setRateLimitPolicy(P.orgId, 'production', { perKeyPerMinute: 777 }, { operator: 'test-suite' })
  assert.equal((await call('P', 'GET', '/auth/check')).headers['x-ratelimit-limit'], '777', 'explicit override wins')
  await setRateLimitPolicy(P.orgId, 'production', {}, { operator: 'test-suite' })
  await assert.rejects(setOrgPlan(S.orgId, 'sandbox', 'growth', {}, { operator: 'test-suite' }), /always on the sandbox plan/)
  await assert.rejects(setOrgPlan(P.orgId, 'production', 'growth', { price: 1 }, { operator: 'test-suite' }), /Unknown override/)
  await settle()
  const plan = (await call('P', 'GET', '/billing/plan')).json().data
  assert.equal(plan.plan.code, 'growth')
  assert.equal(plan.monthToDate.apiCalls >= 3, true)
})

test('hard caps: assessments, monthly API calls and LLM tokens stop at the allowance with 402 / templates', async () => {
  await setOrgPlan(S.orgId, 'sandbox', 'sandbox', { monthlyAssessments: 1, monthlyLlmTokens: 0 }, { operator: 'test-suite' })
  await setRateLimitPolicy(S.orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  const cid = await customer('S')
  assert.equal((await call('S', 'POST', `/customers/${cid}/assessments`, {})).statusCode, 202)
  const second = await call('S', 'POST', `/customers/${cid}/assessments`, {})
  assert.equal(second.statusCode, 402)
  assert.equal(second.json().error.code, 'PLAN_LIMIT_REACHED')
  assert.deepEqual([second.json().error.details.limit, second.json().error.details.used], [1, 1])
  await drain()
  const a = (await call('S', 'GET', `/customers/${cid}/assessments`)).json().data[0]
  const done = (await call('S', 'GET', `/assessments/${a.id}`)).json().data
  assert.equal(done.result.narrative.source, 'template', 'LLM allowance of 0 tokens: template narrative')
  const remaining = (await call('S', 'GET', '/billing/plan')).json().data.remaining
  assert.equal(remaining.assessments, 0)

  // Monthly API-call cap on a hard-capped production plan
  await setOrgPlan(Q.orgId, 'production', 'pilot', { monthlyApiCalls: 3 }, { operator: 'test-suite' })
  const codes = []
  for (let i = 0; i < 5; i++) codes.push((await call('Q', 'GET', '/auth/check')).statusCode)
  assert.deepEqual(codes, [200, 200, 200, 402, 402])
  await setOrgPlan(Q.orgId, 'production', 'pilot', {}, { operator: 'test-suite' })
})

test('statements: included usage, overage at plan prices, vendor costs at cost, CSV and PDF', async () => {
  // Growth with small allowances so overage shows
  await setOrgPlan(P.orgId, 'production', 'growth', { monthlyApiCalls: 2, monthlyAssessments: 0 }, { operator: 'test-suite' })
  const cid = await customer('P')
  await call('P', 'POST', `/customers/${cid}/assessments`, {})
  await drain()
  await withTenant(P.ctx('production'), c => meter(c, P.ctx('production'), 'vendor_calls', 'some_vendor', 2, 1234))
  await settle()
  const s = (await call('P', 'GET', '/billing/statement')).json().data
  assert.equal(s.status, 'provisional')
  assert.equal(s.month, istMonth())
  const line = (code: string) => s.lines.find((l: any) => l.code === code)
  assert.equal(line('base_fee').amountPaise, 15_000_000)
  const calls = line('api_calls')
  assert.equal(calls.billable, calls.used - 2)
  assert.equal(calls.amountPaise, Math.round(calls.billable * 50_000 / 1000))
  assert.deepEqual([line('assessments').used, line('assessments').billable, line('assessments').amountPaise], [1, 1, 2500])
  assert.equal(line('vendor_pass_through').amountPaise, 1234)
  assert.equal(s.subtotalPaise, s.lines.reduce((t: number, l: any) => t + l.amountPaise, 0))
  assert.ok(s.usage.apiCallsByOperation.some((o: any) => o.operation === 'requestAssessment'))

  const csv = await call('P', 'GET', '/billing/statement?format=csv')
  assert.match(String(csv.headers['content-type']), /^text\/csv/)
  assert.match(csv.body, /^AssetMap usage statement,/)
  assert.match(csv.body, /base_fee,.*150000\.00/)
  const pdf = await call('P', 'GET', '/billing/statement?format=pdf')
  assert.ok(pdf.rawPayload.toString('latin1').startsWith('%PDF-1.4'))

  assert.equal((await call('P', 'GET', '/billing/statement?month=2099-01')).statusCode, 400)
  assert.equal((await call('P', 'GET', '/billing/statement?month=2026-13')).statusCode, 400)
  const sandbox = (await call('S', 'GET', '/billing/statement')).json().data
  assert.equal(sandbox.subtotalPaise, 0, 'sandbox is free')
  // Another org's statement does not include this usage
  const other = (await call('Q', 'GET', '/billing/statement')).json().data
  assert.equal(other.usage.apiCallsByOperation.some((o: any) => o.operation === 'requestAssessment'), false)
})

test('CSV cells cannot inject spreadsheet formulas', () => {
  const csv = statementCsv({
    organizationId: 'x', environment: 'production', month: '2026-11', status: 'final', plan: { code: 'p', name: '=HYPERLINK("evil")', overageRule: 'bill' },
    currency: 'INR', lines: [], subtotalPaise: 0, taxNote: 't', usage: { apiCallsByOperation: [], llmTokensByModel: [], statementsByInputKind: [], vendorCallsByVendor: [], daily: [{ day: '2026-11-01', meter: 'api_calls', dimension: '+cmd', quantity: 1, amountPaise: 0 }] },
    generatedAt: new Date().toISOString(),
  })
  assert.ok(!/(^|,)=HYPERLINK/m.test(csv) && !/(^|,)\+cmd/m.test(csv), csv)
  assert.ok(statementPdf.length > 0)
})

test('invoice draft: GST split by place of supply, missing details listed, never presented as a tax invoice', async () => {
  await assert.rejects(setBillingProfile(P.orgId, { legalName: 'BillP Ltd', stateCode: '27', gstin: 'NOT-A-GSTIN', address: null }, { operator: 'test-suite' }), /not a valid GSTIN/)
  await assert.rejects(setBillingProfile(P.orgId, { legalName: 'BillP Ltd', stateCode: '29', gstin: '27AAAAA0000A1Z5', address: null }, { operator: 'test-suite' }), /does not belong/)
  const profile = await setBillingProfile(P.orgId, { legalName: 'BillP Ltd', stateCode: '27', gstin: '27AAAAA0000A1Z5', address: 'Mumbai' }, { operator: 'test-suite' })
  const statement = await withTenant(P.ctx('production'), c => buildStatement(c, P.ctx('production'), istMonth()))
  const supplier = { legalName: 'AssetMap Pvt Ltd', gstin: '27BBBBB0000B1Z5', stateCode: '27', sacCode: 'TO-BE-CONFIRMED', gstRateBps: 1800 }
  const intra = await draftGstInvoice.generate({ statement, recipient: profile, supplier })
  assert.equal(intra.status, 'draft_for_review')
  assert.equal(intra.supplyType, 'intra_state')
  assert.deepEqual(intra.taxes.map(t => [t.type, t.rateBps]), [['CGST', 900], ['SGST', 900]])
  assert.equal(intra.taxableValuePaise, statement.subtotalPaise)
  assert.equal(intra.totalPaise, intra.taxableValuePaise + intra.taxes.reduce((s, t) => s + t.amountPaise, 0))
  assert.match(intra.disclaimer, /NOT a tax invoice/)
  const inter = await draftGstInvoice.generate({ statement, recipient: profile, supplier: { ...supplier, stateCode: '29', gstin: '29BBBBB0000B1Z5' } })
  assert.deepEqual(inter.taxes.map(t => [t.type, t.rateBps]), [['IGST', 1800]])
  const bare = await draftGstInvoice.generate({ statement, recipient: null, supplier: supplierFromEnv({}) })
  assert.equal(bare.status, 'incomplete')
  assert.equal(bare.taxes.length, 0)
  assert.ok(bare.missingFields.some(f => f.includes('B2B_GST_SAC_CODE')) && bare.missingFields.some(f => f.includes('billing profile')))
  const audit = await withTenant(P.ctx('production'), c => c.query(`SELECT metadata FROM b2b.audit_events WHERE action = 'billing_profile.updated'`))
  assert.deepEqual(audit.rows.map(r => r.metadata), [{ gstin: true }], 'the GSTIN itself is not in the audit log')
})
