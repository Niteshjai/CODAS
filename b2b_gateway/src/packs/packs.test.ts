// Phase 6 against the database: the fair job queue, the assessment / estate-report lifecycle on
// the sandbox personas, consent withdrawal, tenant isolation, and the LLM layer's guard rails.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { withTenant, type TenantContext } from '../tenancy/context.js'
import { setOrgStatus, setRateLimitPolicy } from '../tenancy/platformOps.js'
import { tenantPool, platformPool } from '../db/tenantPool.js'
import { resetB2BConfigForTests } from '../config/b2bConfig.js'
import { ApiError } from '../http/errors.js'
import { processDeletionRequest, setDeletionDispatcher } from '../consent/deletion.js'
import { generateNarrative, mockLlmProvider, setLlmProviderForTests, type LlmProvider } from '../ai/llm.js'
import { resetBreakers } from '../reliability/circuitBreaker.js'
import { runNextJob, swapProcessorForTests } from './jobs.js'
import './results.js'

const app: FastifyInstance = await testApp()
const log = { info: () => {}, warn: () => {}, error: () => {} }
let S: TestOrg     // seeded sandbox
let O: TestOrg     // another org
let P: TestOrg     // production enabled
const keys: Record<string, string> = {}
const ids: Record<string, string> = {}
const deletions: string[] = []

before(async () => {
  await requireEnforcedRls()
  S = await createTestOrg('Packs', { seedSandbox: true })
  O = await createTestOrg('PacksOther', { seedSandbox: true })
  P = await createTestOrg('PacksProd', { status: 'active', production: true })
  for (const org of [S, O]) await setRateLimitPolicy(org.orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  keys.S = (await createApiKey(S.ctx(), { name: 's', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
  keys.O = (await createApiKey(O.ctx(), { name: 'o', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
  const personas = (await call('S', 'GET', '/sandbox/personas')).json().data as { id: string; customerId: string }[]
  for (const p of personas) ids[p.id] = p.customerId
  setDeletionDispatcher(async (_ctx, id) => { deletions.push(id) })
  await drain()
})
after(() => { setDeletionDispatcher(null); setLlmProviderForTests(null); resetBreakers() })

const call = (k: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${keys[k]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })
async function drain(max = 100): Promise<number> {
  let n = 0
  while (n < max && await runNextJob('test-worker', log)) n++
  return n
}
const DECISION = /\b(approv\w*|reject\w*|declin\w*|sanction\w*|eligib\w*)\b/i

// ---- the fair queue -----------------------------------------------------------------------------

test('the job queue is fair across organisations and caps each organisation\'s running jobs', async () => {
  const enqueue = (ctx: TenantContext, n: number) => withTenant(ctx, async c => {
    for (let i = 0; i < n; i++) await c.query(`INSERT INTO b2b.job_queue (org_id, environment, kind, resource_id) VALUES ($1, $2, 'assessment', $3)`, [ctx.orgId, ctx.environment, randomUUID()])
  })
  await enqueue(S.ctx(), 6)          // a burst from one org first...
  await enqueue(O.ctx(), 2)          // ...then a small request from another
  const claim = async () => (await tenantPool().query(`SELECT * FROM b2b.claim_next_job('t', 2)`)).rows[0] as { id: string; org_id: string } | undefined
  const order: string[] = []
  const claimed: string[] = []
  for (let i = 0; i < 6; i++) { const j = await claim(); if (j) { order.push(j.org_id === S.orgId ? 'S' : 'O'); claimed.push(j.id) } }
  assert.deepEqual(order, ['S', 'O', 'S', 'O'], 'alternates between orgs, then stops at 2 running per org')

  // Lost workers: jobs running past the stale timeout go back to the queue
  const requeued = await tenantPool().query(`SELECT * FROM b2b.claim_next_job('t', 10, 0)`)
  assert.equal(requeued.rows.length, 1)
  const stale = await platformPool().query(`SELECT count(*)::int AS n FROM b2b.job_queue WHERE last_error_code = 'WORKER_LOST' AND org_id = ANY($1::uuid[])`, [[S.orgId, O.orgId]])
  assert.ok(stale.rows[0].n >= 4)
  // The tenant cannot read the scheduler's cursor, nor other orgs' queue
  await assert.rejects(withTenant(S.ctx(), c => c.query(`SELECT * FROM b2b.job_org_cursor`)), /permission denied/)
  const seen = await withTenant(S.ctx(), c => c.query(`SELECT count(*)::int AS n FROM b2b.job_queue WHERE org_id = $1`, [O.orgId]))
  assert.equal(seen.rows[0].n, 0)
  await drain()
})

test('failed jobs retry with backoff, then fail the resource; suspended orgs wait', async () => {
  const original = swapProcessorForTests('estate_report', async () => { throw new Error('boom') })
  try {
    const r = await call('S', 'POST', `/customers/${ids.retired_pensioner_chennai}/estate-reports`, {})
    assert.equal(r.statusCode, 202, r.body)
    const id = r.json().data.id
    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.equal(await drain(1), 1)
      await platformPool().query(`UPDATE b2b.job_queue SET run_after = NOW() WHERE resource_id = $1`, [id])   // skip the backoff wait
    }
    const job = (await platformPool().query(`SELECT state, attempts, last_error_code FROM b2b.job_queue WHERE resource_id = $1`, [id])).rows[0]
    assert.deepEqual(job, { state: 'failed', attempts: 3, last_error_code: 'PROCESSING_ERROR' })
    const report = (await call('S', 'GET', `/estate-reports/${id}`)).json().data
    assert.equal(report.status, 'failed')
    assert.equal(report.failureCode, 'PROCESSING_ERROR')
  } finally {
    swapProcessorForTests('estate_report', original)
  }

  const r = await call('O', 'POST', `/customers/${(await call('O', 'GET', '/sandbox/personas')).json().data[0].customerId}/assessments`, {})
  await setOrgStatus(O.orgId, 'suspended', { operator: 'test-suite', reason: 'test' })
  await drain()
  const job = (await platformPool().query(`SELECT state, last_error_code, run_after > NOW() AS deferred FROM b2b.job_queue WHERE resource_id = $1`, [r.json().data.id])).rows[0]
  assert.deepEqual(job, { state: 'queued', last_error_code: 'ORG_SUSPENDED', deferred: true })
  await setOrgStatus(O.orgId, 'active', { operator: 'test-suite' })
  await platformPool().query(`UPDATE b2b.job_queue SET run_after = NOW() WHERE resource_id = $1`, [r.json().data.id])
  await drain()
})

// ---- lending assessments -----------------------------------------------------------------------

test('assessments: decision support on the personas, never approve/reject, with model version and narrative', async () => {
  const req = await call('S', 'POST', `/customers/${ids.salaried_it_bengaluru}/assessments`, { loan: { amount: 1_000_000, tenureMonths: 60, annualRatePct: 11 } })
  assert.equal(req.statusCode, 202)
  assert.equal(req.json().data.status, 'queued')
  const pending = (await call('S', 'GET', `/assessments/${req.json().data.id}`)).json().data
  assert.equal(pending.status, 'queued')
  assert.equal(pending.result, null)
  const debt = (await call('S', 'POST', `/customers/${ids.heavily_indebted_mumbai}/assessments`, { loan: { amount: 200_000, tenureMonths: 24 } })).json().data
  const thin = (await call('S', 'POST', `/customers/${ids.thin_file_gig_worker_delhi}/assessments`, {})).json().data
  await drain()

  const good = (await call('S', 'GET', `/assessments/${req.json().data.id}`)).json().data
  assert.equal(good.status, 'completed')
  assert.ok(['A', 'B', 'C'].includes(good.result.scoreBand), good.result.scoreBand)
  assert.deepEqual(good.result.model, { id: 'lending-support', version: '1.0.0' })
  assert.equal(good.result.metrics.existingMonthlyObligations >= 38_450, true)
  assert.equal(good.result.narrative.source, 'llm')
  assert.equal(good.result.narrative.model, 'mock-llm-1', 'sandbox uses the mock LLM')
  assert.equal(good.result.narrative.promptVersion, 'lending-narrative/1')
  assert.ok(good.result.inputs.scopesUsed.includes('transactions'))
  for (const a of [good, (await call('S', 'GET', `/assessments/${debt.id}`)).json().data]) {
    assert.ok(!DECISION.test(JSON.stringify(a).replace(a.result.disclaimer, '')), 'no decision language anywhere')
  }

  const bad = (await call('S', 'GET', `/assessments/${debt.id}`)).json().data
  assert.ok(['D', 'E'].includes(bad.result.scoreBand), bad.result.scoreBand)
  assert.ok(bad.result.reasonCodes.includes('OVERDUE_ON_EXISTING_CREDIT'))
  assert.equal(bad.humanReview.required, true)
  const thinR = (await call('S', 'GET', `/assessments/${thin.id}`)).json().data
  assert.ok(thinR.result.dataQuality.flags.includes('THIN_FILE'))

  // Token usage is metered per org, without content; the vendor call is in the ledger
  const usage = await withTenant(S.ctx(), c => c.query(`SELECT feature, provider, outcome, input_tokens > 0 AS tokens FROM b2b.llm_usage WHERE resource_id = $1`, [good.id]))
  assert.deepEqual(usage.rows, [{ feature: 'lending_narrative', provider: 'mock_llm', outcome: 'ok', tokens: true }])
  const cols = (await platformPool().query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'b2b' AND table_name = 'llm_usage'`)).rows.map(r => r.column_name)
  assert.ok(!cols.some(c => /prompt$|response|text|content/.test(c)), cols.join())
  const enc = await withTenant(S.ctx(), c => c.query(`SELECT result_enc FROM b2b.assessments WHERE id = $1`, [good.id]))
  assert.match(enc.rows[0].result_enc, /^v1\./, 'results are encrypted at rest')

  const list = (await call('S', 'GET', `/customers/${ids.salaried_it_bengaluru}/assessments`)).json()
  assert.equal(list.data[0].id, good.id)
  assert.equal(list.data[0].model, 'lending-support@1.0.0')
})

test('assessments need a credit_assessment consent; a consent ending withdraws the result', async () => {
  const noConsent = await call('S', 'POST', `/customers/${ids.demo_no_consent}/assessments`, {})
  assert.equal(noConsent.statusCode, 403)
  assert.equal(noConsent.json().error.code, 'CONSENT_REQUIRED')
  assert.equal((await call('S', 'POST', `/customers/${ids.salaried_it_bengaluru}/assessments`, { loan: { amount: -5 } })).statusCode, 400)

  // A fresh customer with only an investments consent for credit: insufficient data
  const cid = (await call('S', 'POST', '/customers', {})).json().data.id
  const consent = (await call('S', 'POST', `/customers/${cid}/consents`, {
    purpose: 'credit_assessment', dataScopes: ['investments'], grantedAt: new Date(Date.now() - 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(), collectedBy: 'institution_digital',
  })).json().data
  await call('S', 'POST', `/customers/${cid}/data`, { consentId: consent.id, source: 'institution_records', accounts: [{ type: 'mutual_fund', institution: 'AMC', accountRef: 'F1', currentValue: 100000 }] })
  const a = (await call('S', 'POST', `/customers/${cid}/assessments`, {})).json().data
  const b = (await call('S', 'POST', `/customers/${cid}/assessments`, {})).json().data
  await drain()
  const done = (await call('S', 'GET', `/assessments/${a.id}`)).json().data
  assert.equal(done.result.scoreBand, 'insufficient_data')
  assert.equal(done.result.score, null)
  assert.ok(done.result.inputs.scopesNotConsented.includes('transactions'))

  const c2 = (await call('S', 'POST', `/customers/${cid}/assessments`, {})).json().data
  const rv = (await call('S', 'POST', `/consents/${consent.id}/revoke`, { reason: 'customer_request' })).json().data
  await drain()
  assert.equal((await call('S', 'GET', `/assessments/${c2.id}`)).json().data.status, 'cancelled')
  assert.equal((await call('S', 'GET', `/assessments/${c2.id}`)).json().data.failureCode, 'CONSENT_REQUIRED')
  // The completed one is withdrawn at once, and the deletion job removes it for good
  const withdrawn = (await call('S', 'GET', `/assessments/${a.id}`)).json().data
  assert.equal(withdrawn.status, 'withdrawn')
  assert.equal(withdrawn.result, null)
  const del = await withTenant(S.ctx(), cl => processDeletionRequest(cl, S.ctx(), rv.deletion.requestId))
  assert.equal(del!.counts.assessments, 2)
  const row = await withTenant(S.ctx(), cl => cl.query(`SELECT status, result_enc FROM b2b.assessments WHERE id = $1`, [a.id]))
  assert.deepEqual(row.rows[0], { status: 'withdrawn', result_enc: null })
  assert.equal((await call('S', 'GET', `/assessments/${b.id}`)).json().data.status, 'withdrawn')
})

test('disputes flag the result for human review; comments with personal data are refused', async () => {
  const a = (await call('S', 'POST', `/customers/${ids.self_employed_doctor_pune}/assessments`, {})).json().data
  await drain()
  const fb = await call('S', 'POST', `/assessments/${a.id}/feedback`, { kind: 'feedback', reasonCode: 'helpful' })
  assert.equal(fb.statusCode, 201)
  assert.equal((await call('S', 'POST', `/assessments/${a.id}/feedback`, { kind: 'dispute', reasonCode: 'helpful' })).statusCode, 400)
  const pii = await call('S', 'POST', `/assessments/${a.id}/feedback`, { kind: 'dispute', reasonCode: 'income_misread', comment: 'Customer PAN is ABCDE1234F' })
  assert.equal(pii.json().error.code, 'PERSONAL_IDENTIFIER_NOT_ALLOWED')
  assert.ok(!pii.body.includes('ABCDE1234F'))
  const d = await call('S', 'POST', `/assessments/${a.id}/feedback`, { kind: 'dispute', reasonCode: 'income_misread', comment: 'Consulting income in March was a one-off.' })
  assert.equal(d.statusCode, 201)
  const after = (await call('S', 'GET', `/assessments/${a.id}`)).json().data
  assert.deepEqual(after.humanReview, { required: true, disputed: true })
  const stored = await withTenant(S.ctx(), c => c.query(`SELECT comment_enc FROM b2b.result_feedback WHERE resource_id = $1 AND kind = 'dispute'`, [a.id]))
  assert.match(stored.rows[0].comment_enc, /^v1\./)
  const audit = await withTenant(S.ctx(), c => c.query(`SELECT count(*)::int AS n FROM b2b.audit_events WHERE action = 'result.disputed' AND resource_id = $1`, [a.id]))
  assert.equal(audit.rows[0].n, 1)
})

// ---- estate and wealth --------------------------------------------------------------------------

test('estate reports: inventory, leads with confidence and disclaimers, JSON and PDF', async () => {
  const r = (await call('S', 'POST', `/customers/${ids.unclaimed_assets_kolkata}/estate-reports`, {})).json().data
  const early = await call('S', 'GET', `/estate-reports/${r.id}?format=pdf`)
  assert.equal(early.statusCode, 409)
  await drain()
  const rep = (await call('S', 'GET', `/estate-reports/${r.id}`)).json().data
  assert.equal(rep.status, 'completed')
  const rules = rep.result.probableUnclaimed.map((l: any) => l.rule)
  for (const rule of ['DORMANT_ACCOUNT', 'POLICY_ENDED_WITH_MATURITY_AMOUNT', 'PHYSICAL_SHARES']) assert.ok(rules.includes(rule), rule)
  // The dormant, matured deposit is one lead with both reasons
  const deposit = rep.result.probableUnclaimed.filter((l: any) => l.type === 'term_deposit')
  assert.equal(deposit.length, 1)
  assert.match(deposit[0].explanation, /dormant.*matured/)
  assert.equal(new Set(rep.result.probableUnclaimed.map((l: any) => l.holdingId)).size, rep.result.probableUnclaimed.length)
  assert.ok(rep.result.probableUnclaimed.every((l: any) => /Lead, not proof/.test(l.disclaimer)))
  assert.equal(rep.humanReview.required, true)
  const pdf = await call('S', 'GET', `/estate-reports/${r.id}?format=pdf`)
  assert.equal(pdf.headers['content-type'], 'application/pdf')
  assert.ok(pdf.rawPayload.toString('latin1').startsWith('%PDF-1.4'))

  const farmer = (await call('S', 'POST', `/customers/${ids.farmer_landowner_nashik}/estate-reports`, {})).json().data
  await drain()
  const f = (await call('S', 'GET', `/estate-reports/${farmer.id}`)).json().data.result
  assert.ok(f.inventory.filter((i: any) => i.type === 'land').every((i: any) => i.verification === 'unverified'))
  assert.ok(f.disclaimers.some((d: string) => /not been verified against land records/.test(d)))
})

test('wealth summary: allocation and flags for the high-net-worth persona', async () => {
  const w = (await call('S', 'GET', `/customers/${ids.hni_gurugram}/wealth?purpose=wealth_advisory`)).json().data
  assert.equal(w.methodology.id, 'wealth-summary')
  assert.equal(w.allocation[0].assetClass, 'real_estate')
  assert.ok(w.flags.some((f: any) => f.code === 'CONCENTRATION_SINGLE_HOLDING'), JSON.stringify(w.flags))
  assert.ok(w.liquidity.monthsOfOutgoingsCovered > 0)
})

test('packs are isolated between organisations', async () => {
  const a = (await call('S', 'POST', `/customers/${ids.nri_dubai}/assessments`, {})).json().data
  const e = (await call('S', 'POST', `/customers/${ids.nri_dubai}/estate-reports`, {})).json().data
  await drain()
  assert.equal((await call('O', 'GET', `/assessments/${a.id}`)).json().error.code, 'ASSESSMENT_NOT_FOUND')
  assert.equal((await call('O', 'GET', `/estate-reports/${e.id}`)).json().error.code, 'ESTATE_REPORT_NOT_FOUND')
  assert.equal((await call('O', 'POST', `/assessments/${a.id}/feedback`, { kind: 'dispute', reasonCode: 'other' })).json().error.code, 'ASSESSMENT_NOT_FOUND')
  assert.equal((await call('O', 'POST', `/customers/${ids.nri_dubai}/assessments`, {})).json().error.code, 'CUSTOMER_NOT_FOUND')
  assert.equal((await call('O', 'GET', `/customers/${ids.nri_dubai}/wealth?purpose=wealth_advisory`)).json().error.code, 'CUSTOMER_NOT_FOUND')
})

// ---- the LLM layer --------------------------------------------------------------------------------

test('LLM guard rails: disabled, rejected output, failures, circuit breaker, identifiers, timeouts, sandbox', async () => {
  const resourceId = randomUUID()
  const facts = { headline: 'Score band B under model lending-support 1.0.0.', reasons: ['Monthly income has been steady.'] }
  const narrate = (ctx: TenantContext, f: typeof facts = facts) => withTenant(ctx, c => generateNarrative(c, ctx, {
    feature: 'lending_narrative', resourceId, promptVersion: 'test/1', system: 'x', facts: f, fallback: 'TEMPLATE TEXT', log,
  }))
  const outcomes = async (ctx: TenantContext) => (await withTenant(ctx, c => c.query(`SELECT outcome FROM b2b.llm_usage WHERE resource_id = $1 ORDER BY created_at`, [resourceId]))).rows.map(r => r.outcome)
  const prod = P.ctx('production')
  let calls = 0
  const fake = (text: string | Error, delayMs = 0): LlmProvider => ({
    vendor: 'anthropic', model: 'test-model',
    async complete() { calls++; await new Promise(r => setTimeout(r, delayMs)); if (text instanceof Error) throw text; return { text, inputTokens: 100, outputTokens: 50, complete: true } },
  })

  // Production without an enabled provider: deterministic text, metered as disabled
  assert.equal((await narrate(prod)).source, 'template')
  // A good answer is used
  setLlmProviderForTests(() => fake('The customer earns a steady salary and existing EMIs take a moderate share of it; savings give a cushion.'))
  const ok = await narrate(prod)
  assert.deepEqual([ok.source, ok.model], ['llm', 'test-model'])
  // Decision language or identifiers in the answer: rejected
  setLlmProviderForTests(() => fake('Given these figures the loan application should be approved without further review of documents.'))
  assert.equal((await narrate(prod)).text, 'TEMPLATE TEXT')
  // Identifiers in the facts: nothing is sent at all
  calls = 0
  assert.equal((await narrate(prod, { ...facts, reasons: ['Customer mobile 9876543210'] })).source, 'template')
  assert.equal(calls, 0)
  // Repeated failures open the circuit; then calls are not even attempted
  setLlmProviderForTests(() => fake(new Error('overloaded')))
  for (let i = 0; i < 5; i++) await narrate(prod)
  calls = 0
  assert.equal((await narrate(prod)).source, 'template')
  assert.equal(calls, 0, 'circuit open: no call')
  resetBreakers()
  // Timeouts fall back
  process.env.B2B_LLM_TIMEOUT_MS = '1000'
  resetB2BConfigForTests()
  try {
    setLlmProviderForTests(() => fake('A slow but fine answer that arrives far too late to be used by anyone here.', 1500))
    assert.equal((await narrate(prod)).source, 'template')
  } finally {
    delete process.env.B2B_LLM_TIMEOUT_MS
    resetB2BConfigForTests()
  }
  assert.deepEqual(await outcomes(prod), ['disabled', 'ok', 'fallback_rejected_output', 'fallback_error',
    'fallback_error', 'fallback_error', 'fallback_error', 'fallback_error', 'fallback_error', 'fallback_circuit_open', 'fallback_timeout'])

  // Sandbox: the real provider is refused by the database, even if code selects it
  setLlmProviderForTests(() => fake('x'))
  await assert.rejects(narrate(S.ctx()), (e: unknown) => e instanceof ApiError && e.code === 'SANDBOX_VENDOR_BLOCKED')
  setLlmProviderForTests(() => mockLlmProvider)
  assert.equal((await narrate(S.ctx())).model, 'mock-llm-1')
  setLlmProviderForTests(null)
})
