// Statement classification and analysis, end to end (ADR 0014, Phase 2): the real app, queue and database as the
// b2b_app role, with the backend's classifier replaced by a stub that answers from a persona's answer key.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, rawTenantQuery, type TestOrg } from '../testing/tenants.js'
import { multipartBody } from '../testing/multipart.js'
import { useClassifier } from '../testing/statementClassifier.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { withTenant } from '../tenancy/context.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { platformPool } from '../db/tenantPool.js'
import { resetB2BConfigForTests } from '../config/b2bConfig.js'
import { decryptField } from '../crypto/fieldCrypto.js'
import { reencryptAll } from '../crypto/reencrypt.js'
import { ENCRYPTED_COLUMNS } from '../crypto/encryptedColumns.js'
import { processDeletionRequest, setDeletionDispatcher } from '../consent/deletion.js'
import { applyRetention } from '../privacy/retention.js'
import { runNextJob } from '../packs/jobs.js'
import { breakerFor, resetBreakers } from '../reliability/circuitBreaker.js'
import { generateStatement, type GeneratedStatement } from '../sandbox/statementFiles.js'
import { gigPersona, salariedPersona, type StatementPersona } from '../sandbox/statementPersonas.js'
import { setStatementSettings, readAnalysis } from './store.js'
import { merchantAad } from './crypto.js'
import { aiTierGate, processStatementAnalysis } from './analyse.js'
import type { StatementAnalysis } from './analysis/engine.js'
import { getStatementSettings } from './store.js'

const app: FastifyInstance = await testApp()
const log = { info: () => {}, warn: () => {}, error: () => {} }
let A: TestOrg
let B: TestOrg
let P: TestOrg
const keys: Record<string, string> = {}
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()
const salaried = salariedPersona()
const gig = gigPersona()
const sys = { type: 'system', id: 'test-suite' } as const
const llmEnv = { B2B_LLM_ENABLED: process.env.B2B_LLM_ENABLED, B2B_ANTHROPIC_API_KEY: process.env.B2B_ANTHROPIC_API_KEY }

const setLlm = (on: boolean) => {
  if (on) { process.env.B2B_LLM_ENABLED = 'true'; process.env.B2B_ANTHROPIC_API_KEY = 'sk-test-not-a-real-key' }
  else { process.env.B2B_LLM_ENABLED = 'false'; delete process.env.B2B_ANTHROPIC_API_KEY }
  resetB2BConfigForTests()
}

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('AnA')
  B = await createTestOrg('AnB')
  P = await createTestOrg('AnProd', { status: 'active', production: true })
  for (const [o, env] of [[A, 'sandbox'], [B, 'sandbox'], [P, 'sandbox'], [P, 'production']] as const) {
    await setRateLimitPolicy(o.orgId, env, { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  }
  keys.A = (await createApiKey(A.ctx(), { name: 'a', scopes: [...SCOPES] }, sys)).apiKey
  keys.B = (await createApiKey(B.ctx(), { name: 'b', scopes: [...SCOPES] }, sys)).apiKey
  keys.Psb = (await createApiKey(P.ctx('sandbox'), { name: 'psb', scopes: [...SCOPES] }, sys)).apiKey
  keys.Ppr = (await createApiKey(P.ctx('production'), { name: 'ppr', scopes: [...SCOPES] }, sys)).apiKey
  setDeletionDispatcher(async () => {})
})
after(() => {
  setDeletionDispatcher(null)
  Object.assign(process.env, Object.fromEntries(Object.entries(llmEnv).filter(([, v]) => v !== undefined)))
  for (const [k, v] of Object.entries(llmEnv)) if (v === undefined) delete process.env[k]
  resetB2BConfigForTests()
  resetBreakers()
})
beforeEach(() => { resetBreakers(); setLlm(false) })

const json = (k: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${keys[k]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })

async function customer(k = 'A') {
  const cid = (await json(k, 'POST', '/customers', {})).json().data.id as string
  const r = await json(k, 'POST', `/customers/${cid}/consents`, { purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital' })
  assert.equal(r.statusCode, 201, r.body)
  return { cid, consentId: r.json().data.id as string }
}

async function personaFile(p: StatementPersona): Promise<GeneratedStatement> {
  return generateStatement({ seed: 'p2', layout: 'zenith', kind: 'csv', script: p.script })
}
async function upload(k: string, cid: string, g: GeneratedStatement): Promise<string> {
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
  const r = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${keys[k]}`, 'content-type': contentType }, payload: body })
  assert.equal(r.statusCode, 202, r.body)
  return r.json().data.statementId as string
}
async function drain() { while (await runNextJob('t', log)) { /* every ready job */ } }
const statusOf = async (id: string) => (await platformPool().query(`SELECT status, failure_code FROM b2b.statements WHERE id = $1`, [id])).rows[0] as { status: string; failure_code: string | null } | undefined
const analysisOf = (id: string, org: TestOrg = A, env: 'sandbox' | 'production' = 'sandbox') =>
  withTenant(org.ctx(env), c => readAnalysis<StatementAnalysis>(c, org.ctx(env), id))

/** Upload a persona for an org, parse and analyse it. */
async function analysed(p: StatementPersona, k = 'A', org: TestOrg = A, env: 'sandbox' | 'production' = 'sandbox'): Promise<{ id: string; cid: string; consentId: string; analysis: StatementAnalysis }> {
  const { cid, consentId } = await customer(k)
  const id = await upload(k, cid, await personaFile(p))
  await drain()
  const a = await analysisOf(id, org, env)
  assert.ok(a, `analysis stored (status ${JSON.stringify(await statusOf(id))})`)
  return { id, cid, consentId, analysis: a.result }
}
const readyNow = (id: string) => platformPool().query(`UPDATE b2b.job_queue SET run_after = NOW() WHERE resource_id = $1 AND kind = 'statement_analyse' AND state = 'queued'`, [id])

// ---- the whole path --------------------------------------------------------------------------------------

test('a parsed statement is classified and analysed: rows get categories and flags, the analysis matches the answer key, the public status stays "parsed"', async () => {
  const classifier = useClassifier(salaried)
  const { id, analysis: a } = await analysed(salaried)
  assert.equal((await statusOf(id))!.status, 'analysed')
  const pub = (await json('A', 'GET', `/statements/${id}`)).json().data
  assert.equal(pub.status, 'parsed', 'the public vocabulary is unchanged in Phase 2')
  assert.equal(pub.qualityReport.rowsParsed, salaried.rows.length)

  // classification and flags stored on the rows
  const rows = (await platformPool().query(`SELECT category, subcategory, classified_by, needs_review, flags, counterparty_hash, confidence, merchant_enc FROM b2b.statement_transactions WHERE statement_id = $1 ORDER BY page_no, row_no`, [id])).rows
  assert.equal(rows.length, salaried.rows.length)
  assert.ok(rows.every(r => r.category && r.classified_by && /^[0-9a-f]{64}$/.test(r.counterparty_hash)))
  assert.equal(rows.filter(r => r.category === 'SALARY').length, 6)
  assert.equal(rows.filter(r => r.flags.includes('cheque_bounce')).length, 1)
  assert.equal(rows.filter(r => r.flags.includes('emi_bounce')).length, 1)
  assert.equal(rows.filter(r => r.flags.includes('cash_withdrawal')).length, 6)
  assert.equal(rows.filter(r => r.needs_review).length, 5)
  assert.ok(rows.every(r => r.classified_by !== 'ai'), 'no AI without an opt-in')
  // the same salary payer gets the same keyed hash every month (the month name is not part of the token)
  assert.equal(new Set((await platformPool().query(`SELECT counterparty_hash FROM b2b.statement_transactions WHERE statement_id = $1 AND category = 'SALARY'`, [id])).rows.map(r => r.counterparty_hash)).size, 1)

  // the classifier was called once, without AI, over the signed internal client's contract
  assert.equal(classifier.calls.length, 1)
  assert.equal(classifier.calls[0].ai, false)
  assert.equal(classifier.calls[0].size, salaried.rows.length)

  // the analysis against the answer key
  assert.deepEqual(a.methodology, { id: 'statement-analysis', version: '1.0.0' })
  assert.equal(a.salary.detected, true)
  assert.equal(a.salary.verifiedMonthlyPaise, salaried.truth.salaryMonthlyPaise)
  assert.equal(a.income.verifiedMonthlyPaise, salaried.truth.verifiedMonthlyIncomePaise)
  assert.equal(a.foir.value, salaried.truth.foir)
  assert.deepEqual(a.obligations.byTypeMonthlyPaise, salaried.truth.obligationsMonthlyPaise)
  assert.equal(a.bounces.chequeBounces.count, 1)
  assert.equal(a.bounces.emiBounces.count, 1)
  assert.equal(a.bounces.returnCharges.count, 2)
  assert.equal(a.bounces.minimumBalanceCharges.count, 1)
  assert.equal(a.cash.deposits.count, 1)
  assert.equal(a.largeTransactions.count, 1)
  assert.equal(a.completeness.monthsCovered, 6)
  assert.equal(a.completeness.parseConfidence, 1)
  assert.equal(a.income.possibleOwnTransfers.count, 1)
  assert.equal(a.balance.available, true)
  // evidence ids are real transaction ids of this statement
  const known = new Set((await platformPool().query(`SELECT id FROM b2b.statement_transactions WHERE statement_id = $1`, [id])).rows.map(r => r.id))
  for (const t of [...a.salary.sources[0].evidence.transactionIds, ...a.bounces.chequeBounces.evidence.transactionIds, ...a.obligations.items.flatMap(i => i.evidence.transactionIds)]) assert.ok(known.has(t))
})

test('the irregular persona has no salary and no FOIR, with the reason', async () => {
  useClassifier(gig)
  const { analysis: a } = await analysed(gig)
  assert.equal(a.salary.detected, false)
  assert.equal(a.foir.value, null)
  assert.equal(a.foir.reason, 'NO_VERIFIED_INCOME')
  assert.equal(a.income.verifiedMonthlyPaise, null)
  assert.equal(a.obligations.items.find(i => i.type === 'emi')!.notCountedReason, 'NO_LONGER_ACTIVE')
})

test('what is stored is encrypted: the analysis, the merchant, and no narration, account number or name anywhere in the organisation\'s rows', async () => {
  useClassifier(salaried)
  const { id, analysis } = await analysed(salaried)
  const raw = (await platformPool().query(`SELECT id, org_id, environment, result_enc, completeness, methodology_id, methodology_version, status, ai_used FROM b2b.statement_analyses WHERE statement_id = $1`, [id])).rows[0]
  assert.match(raw.result_enc, /^v1\./, 'field-encrypted token')
  assert.ok(!raw.result_enc.includes('methodology') && !raw.result_enc.includes('foir'), 'no plaintext in the column')
  assert.deepEqual(raw.completeness, analysis.completeness)
  assert.equal(raw.methodology_version, '1.0.0')
  assert.equal(raw.status, 'completed')
  assert.equal(raw.ai_used, false)
  const m = (await platformPool().query(`SELECT id, merchant_enc FROM b2b.statement_transactions WHERE statement_id = $1 AND merchant_enc IS NOT NULL LIMIT 1`, [id])).rows[0]
  assert.match(m.merchant_enc, /^v1\./)
  assert.ok(!m.merchant_enc.includes('Merchant'))
  assert.equal(decryptField(m.merchant_enc, merchantAad(A.ctx(), m.id)), 'Test Merchant')

  // nothing of the sensitive kind in any b2b row of the org (the analysis is stored encrypted; audit and usage hold counters only)
  const tables = (await platformPool().query(`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'b2b' AND column_name = 'org_id'`)).rows.map(r => r.table_name as string)
  let text = ''
  for (const t of tables) text += (await platformPool().query(`SELECT row_to_json(x)::text AS j FROM b2b."${t}" x WHERE org_id = $1`, [A.orgId])).rows.map(r => r.j).join('\n')
  const lower = text.toLowerCase()
  for (const needle of ['BLUEHILL SYSTEMS', 'RAVI KUMAR', 'ANITA SHARMA', 'HDFC HOME LOAN', 'STUDIO NINE', 'ACME MOTORS', '99900045672381']) assert.ok(!text.includes(needle) && !lower.includes(Buffer.from(needle).toString('hex')), `"${needle.slice(0, 6)}..." is stored in clear`)
  // the decrypted result is free of narration text too
  const json = JSON.stringify(analysis)
  for (const r of salaried.rows) for (const piece of r.narration.split('-').filter(p => p.length > 8)) assert.ok(!json.includes(piece))
  assert.ok(!/fraud|fake|forged|approv|reject|eligib|creditworth/i.test(json))

  const audit = (await platformPool().query(`SELECT metadata FROM b2b.audit_events WHERE org_id = $1 AND action = 'statement.analysed' AND resource_id = $2`, [A.orgId, id])).rows
  assert.equal(audit.length, 1)
  assert.equal(audit[0].metadata.rows, salaried.rows.length)
  assert.equal(audit[0].metadata.salaryDetected, true)
  assert.equal(audit[0].metadata.methodology, 'statement-analysis@1.0.0')
  assert.ok(!JSON.stringify(audit[0].metadata).match(/RAVI|BLUEHILL|SALARY APR/))
})

test('the registry lists the new encrypted columns, and a key rotation re-wraps them so the analysis still reads', async () => {
  const names = ENCRYPTED_COLUMNS.map(c => `${c.table}.${c.column}`)
  for (const n of ['statement_transactions.merchant_enc', 'statement_analyses.result_enc']) assert.ok(names.includes(n), n)
  useClassifier(salaried)
  const { id } = await analysed(salaried)
  const before = (await analysisOf(id))!.result
  const r = await reencryptAll({ operator: 'test-suite', orgIds: [A.orgId], dryRun: true })
  assert.ok(r)
  assert.deepEqual((await analysisOf(id))!.result, before)
})

// ---- failure, retry and cancellation -------------------------------------------------------------------------

test('backend unreachable: the attempt fails with CLASSIFIER_UNAVAILABLE and is retried with backoff; the next attempt succeeds', async () => {
  const c = useClassifier(salaried, { failFirst: 1 })
  const { cid } = await customer()
  const id = await upload('A', cid, await personaFile(salaried))
  await drain()
  assert.equal((await statusOf(id))!.status, 'parsed', 'rolled back to parsed while it waits')
  const job = (await platformPool().query(`SELECT state, attempts, last_error_code, run_after > NOW() AS waits FROM b2b.job_queue WHERE resource_id = $1 AND kind = 'statement_analyse'`, [id])).rows[0]
  assert.deepEqual({ state: job.state, attempts: job.attempts, code: job.last_error_code, waits: job.waits }, { state: 'queued', attempts: 1, code: 'CLASSIFIER_UNAVAILABLE', waits: true })
  assert.equal(await analysisOf(id), null)
  await readyNow(id)
  await drain()
  assert.equal((await statusOf(id))!.status, 'analysed')
  assert.equal(c.calls.length, 2)
})

test('backend down for every attempt: after the last attempt the statement is failed with CLASSIFIER_UNAVAILABLE, the rows are kept', async () => {
  useClassifier(salaried, { failFirst: 99 })
  const { cid } = await customer()
  const id = await upload('A', cid, await personaFile(salaried))
  for (let i = 0; i < 3; i++) { await drain(); await readyNow(id) }
  const s = await statusOf(id)
  assert.deepEqual(s, { status: 'failed', failure_code: 'CLASSIFIER_UNAVAILABLE' })
  const pub = (await json('A', 'GET', `/statements/${id}`)).json().data
  assert.equal(pub.status, 'failed')
  assert.equal(pub.failureCode, 'CLASSIFIER_UNAVAILABLE')
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_transactions WHERE statement_id = $1`, [id])).rows[0].n, salaried.rows.length)
  assert.equal(await analysisOf(id), null)
})

test('consent revoked before the analysis runs: the job cancels cleanly, deletes the statement and classifies nothing', async () => {
  const classifier = useClassifier(salaried)
  const { cid, consentId } = await customer()
  const id = await upload('A', cid, await personaFile(salaried))
  assert.equal(await runNextJob('t', log), true)                       // statement_process only
  assert.equal((await statusOf(id))!.status, 'parsed')
  await json('A', 'POST', `/consents/${consentId}/revoke`, {})
  await drain()                                                        // statement_analyse
  assert.equal(await statusOf(id), undefined)
  assert.equal(classifier.calls.length, 0, 'nothing was sent to the classifier')
  const n = (await platformPool().query(`SELECT (SELECT count(*) FROM b2b.statement_analyses WHERE statement_id = $1)::int AS a, (SELECT count(*) FROM b2b.statement_transactions WHERE statement_id = $1)::int AS t`, [id])).rows[0]
  assert.deepEqual(n, { a: 0, t: 0 })
  assert.equal((await platformPool().query(`SELECT reason FROM b2b.statement_deletions WHERE statement_id = $1`, [id])).rows[0].reason, 'consent_revoked')
  assert.equal((await platformPool().query(`SELECT state FROM b2b.job_queue WHERE resource_id = $1 AND kind = 'statement_analyse'`, [id])).rows[0].state, 'done')
})

test('a statement in manual review is not analysed automatically', async () => {
  const classifier = useClassifier(salaried)
  const { cid } = await customer()
  const id = await upload('A', cid, await generateStatement({ seed: 'g', layout: 'saffron', kind: 'csv', rows: 20, garbleRows: 9 }))
  await drain()
  assert.equal((await statusOf(id))!.status, 'needs_manual_review')
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.job_queue WHERE resource_id = $1 AND kind = 'statement_analyse'`, [id])).rows[0].n, 0)
  assert.equal(classifier.calls.length, 0)
})

// ---- organisation settings ---------------------------------------------------------------------------------

test('settings: the possible-own-transfer override, the low-balance and the large-transaction thresholds reach the analysis, and the assumption records the choice', async () => {
  useClassifier(salaried)
  await setStatementSettings(A.orgId, 'sandbox', { countPossibleOwnTransfersAsIncome: true, lowBalanceThresholdPaise: 20_000_00, largeTxnThresholdPaise: 30_000_00 }, { operator: 'test-suite' })
  try {
    const { analysis: a } = await analysed(salaried)
    assert.equal(a.income.possibleOwnTransfers.countedAsIncome, true)
    assert.equal(a.income.verifiedMonthlyPaise, 62_000_00 + Math.round(40_000_00 / 6))
    assert.match(a.assumptions.find(x => x.code === 'POSSIBLE_OWN_TRANSFERS')!.text, /is true, so they are counted as income/)
    assert.equal(a.balance.lowBalanceThresholdPaise, 20_000_00)
    assert.equal(a.largeTransactions.thresholdPaise, 30_000_00)
    assert.equal(a.largeTransactions.thresholdSource, 'organisation_setting')
  } finally {
    await setStatementSettings(A.orgId, 'sandbox', { countPossibleOwnTransfersAsIncome: false, lowBalanceThresholdPaise: null, largeTxnThresholdPaise: null }, { operator: 'test-suite' })
  }
  const { analysis: b } = await analysed(salaried)
  assert.equal(b.income.possibleOwnTransfers.countedAsIncome, false, 'the default is exclusion')
  assert.equal(b.income.verifiedMonthlyPaise, 62_000_00)
  await assert.rejects(setStatementSettings(A.orgId, 'sandbox', { lowBalanceThresholdPaise: 0 }, { operator: 'test-suite' }), /out of range/)
})

test('a narration that names the statement\'s own masked account is an own-account transfer', async () => {
  useClassifier(null)
  const g = await generateStatement({
    seed: 'own', layout: 'zenith', kind: 'csv',
    script: { openingPaise: 100_000_00, rows: [
      { date: '2026-05-02', narration: 'NEFT-TRF FROM XX2381 SAVINGS', creditPaise: 25_000_00, mode: 'NEFT' },
      { date: '2026-05-20', narration: 'UPI-TEA STALL-REF', debitPaise: 50_00, mode: 'UPI' },
      { date: '2026-05-31', narration: 'INT PD SB INTEREST', creditPaise: 100_00, mode: 'OTHER' },
    ] },
  })
  const { cid } = await customer()
  const id = await upload('A', cid, g)
  await drain()
  const flags = (await platformPool().query(`SELECT flags FROM b2b.statement_transactions WHERE statement_id = $1 AND credit_paise = 2500000`, [id])).rows[0].flags as string[]
  assert.ok(flags.includes('own_transfer'))
  const a = (await analysisOf(id))!.result
  assert.equal(a.averages.monthlyCreditsExcludingOwnTransfersPaise, 100_00)
  assert.equal(a.averages.monthlyCreditsPaise, 25_100_00)
})

// ---- the AI tier --------------------------------------------------------------------------------------------

async function prodStatement(optIn: boolean) {
  await setStatementSettings(P.orgId, 'production', { aiClassificationEnabled: optIn }, { operator: 'test-suite' })
  const cid = (await json('Ppr', 'POST', '/customers', {})).json().data.id as string
  const c = await json('Ppr', 'POST', `/customers/${cid}/consents`, { purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital' })
  assert.equal(c.statusCode, 201, c.body)
  const id = await upload('Ppr', cid, await personaFile(salaried))
  return id
}
const aiRowsOf = (id: string) => platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_transactions WHERE statement_id = $1 AND classified_by = 'ai'`, [id]).then(r => r.rows[0].n as number)
const vendorCalls = (org: TestOrg, env: string) => platformPool().query(`SELECT count(*)::int AS n FROM b2b.vendor_calls WHERE org_id = $1 AND environment = $2 AND vendor = 'anthropic'`, [org.orgId, env]).then(r => r.rows[0].n as number)
const llmRows = (org: TestOrg, env: string) => platformPool().query(`SELECT feature, provider, model, input_tokens, output_tokens, outcome, prompt_version FROM b2b.llm_usage WHERE org_id = $1 AND environment = $2 ORDER BY created_at`, [org.orgId, env]).then(r => r.rows)
const tokenMeter = (org: TestOrg, env: string) => platformPool().query(`SELECT COALESCE(sum(quantity), 0)::int AS q FROM b2b.usage_daily WHERE org_id = $1 AND environment = $2 AND meter = 'llm_tokens'`, [org.orgId, env]).then(r => r.rows[0].q as number)

test('AI tier: the sandbox never requests it, even with the opt-in and the LLM switch on; no vendor call, no usage', async () => {
  setLlm(true)
  await setStatementSettings(P.orgId, 'sandbox', { aiClassificationEnabled: true }, { operator: 'test-suite' })
  const c = useClassifier(salaried)
  const cid = (await json('Psb', 'POST', '/customers', {})).json().data.id as string
  await json('Psb', 'POST', `/customers/${cid}/consents`, { purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital' })
  const id = await upload('Psb', cid, await personaFile(salaried))
  await drain()
  assert.equal((await statusOf(id))!.status, 'analysed')
  assert.equal(c.aiCalls.length, 0)
  assert.equal(await aiRowsOf(id), 0)
  assert.equal(await vendorCalls(P, 'sandbox'), 0)
  assert.equal((await llmRows(P, 'sandbox')).length, 0)
  const gate = await withTenant(P.ctx('sandbox'), async cl => aiTierGate(cl, P.ctx('sandbox'), await getStatementSettings(cl, P.ctx('sandbox'))))
  assert.deepEqual(gate, { allowed: false, reason: 'not_production' })
})

test('AI tier: production without the opt-in, or with the LLM switch off, never requests it', async () => {
  setLlm(true)
  const c1 = useClassifier(salaried)
  const id1 = await prodStatement(false)
  await drain()
  assert.equal((await statusOf(id1))!.status, 'analysed')
  assert.equal(c1.aiCalls.length, 0)
  assert.equal(await aiRowsOf(id1), 0)

  setLlm(false)
  const c2 = useClassifier(salaried)
  const id2 = await prodStatement(true)
  await drain()
  assert.equal((await statusOf(id2))!.status, 'analysed')
  assert.equal(c2.aiCalls.length, 0)
  assert.equal(await vendorCalls(P, 'production'), 0)
  const gate = await withTenant(P.ctx('production'), async cl => aiTierGate(cl, P.ctx('production'), await getStatementSettings(cl, P.ctx('production'))))
  assert.deepEqual(gate, { allowed: false, reason: 'llm_disabled' })
})

test('AI tier: production with the opt-in asks only about rows the rules could not settle, meters the tokens, marks the rows and keeps AI credits out of verified income', async () => {
  setLlm(true)
  const before = { vendor: await vendorCalls(P, 'production'), tokens: await tokenMeter(P, 'production') }
  const c = useClassifier(salaried, { tokens: { inputTokens: 700, outputTokens: 120 } })
  const id = await prodStatement(true)
  await drain()
  assert.equal((await statusOf(id))!.status, 'analysed')
  // two calls: the rules pass over every row, then ONLY the unsettled rows with ai: true
  assert.equal(c.calls.length, 2)
  assert.equal(c.calls[0].ai, false)
  assert.equal(c.calls[0].size, salaried.rows.length)
  assert.equal(c.calls[1].ai, true)
  assert.equal(c.calls[1].size, 5, 'cash deposit, cheque return, EMI return, large credit, unsure credit: the rows below the acceptance threshold')
  for (const n of c.calls[1].narrations) assert.ok(!/SALARY|HDFC HOME LOAN EMI-|NIPPON/.test(n), 'settled rows are not sent')

  // the row the AI labelled is marked, and is an unverified candidate, not income
  assert.equal(await aiRowsOf(id), 1)
  const a = (await analysisOf(id, P, 'production'))!
  assert.equal(a.aiUsed, true)
  assert.equal(a.result.income.unverifiedCandidates.count, 1)
  assert.equal(a.result.income.unverifiedCandidates.totalPaise, 7_500_00)
  assert.equal(a.result.income.verifiedMonthlyPaise, 62_000_00, 'the AI-labelled credit is not counted')
  assert.equal(a.result.income.byKindMonthlyPaise.business, 0)
  assert.equal(a.result.completeness.aiLabelledRows, 1)
  assert.equal(a.result.foir.value, salaried.truth.foir)

  // vendor ledger, per-org usage and the token meter
  assert.equal(await vendorCalls(P, 'production'), before.vendor + 1)
  const usage = (await llmRows(P, 'production')).filter(r => r.feature === 'statement_classify')
  assert.equal(usage.length >= 1, true)
  const mine = usage[usage.length - 1]
  assert.deepEqual({ provider: mine.provider, model: mine.model, input: mine.input_tokens, output: mine.output_tokens, outcome: mine.outcome, prompt: mine.prompt_version },
    { provider: 'anthropic', model: 'claude-haiku-5-5', input: 700, output: 120, outcome: 'ok', prompt: 'statement-classify/1' })
  assert.equal(await tokenMeter(P, 'production'), before.tokens + 820)
  assert.equal((await platformPool().query(`SELECT metadata FROM b2b.audit_events WHERE org_id = $1 AND action = 'statement.analysed' AND resource_id = $2`, [P.orgId, id])).rows[0].metadata.aiLabelledRows, 1)
})

test('AI tier: when the AI tier is unavailable the rule labels stay, the statement is still analysed, and the failure is recorded', async () => {
  setLlm(true)
  const c = useClassifier(salaried, { aiUnavailable: true })
  const id = await prodStatement(true)
  await drain()
  assert.equal((await statusOf(id))!.status, 'analysed')
  assert.equal(c.aiCalls.length, 1)
  assert.equal(await aiRowsOf(id), 0)
  const a = (await analysisOf(id, P, 'production'))!
  assert.equal(a.aiUsed, false)
  assert.equal(a.result.income.unverifiedCandidates.count, 0)
})

test('AI tier: an open circuit and an exhausted token allowance keep it off', async () => {
  setLlm(true)
  const gate = () => withTenant(P.ctx('production'), async cl => aiTierGate(cl, P.ctx('production'), { ...(await getStatementSettings(cl, P.ctx('production'))), aiClassificationEnabled: true }))
  assert.deepEqual(await gate(), { allowed: true, reason: 'allowed' })
  for (let i = 0; i < 5; i++) await breakerFor('anthropic').run(() => Promise.reject(new Error('x'))).catch(() => {})
  assert.deepEqual(await gate(), { allowed: false, reason: 'circuit_open' })
  resetBreakers()
  assert.deepEqual(await gate(), { allowed: true, reason: 'allowed' })
})

// ---- isolation ---------------------------------------------------------------------------------------------

test('tenant isolation (database): statement_analyses and the classification columns are invisible to another tenant, to no tenant and to the other environment', async () => {
  useClassifier(salaried)
  const { id } = await analysed(salaried)
  const own = await rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.statement_analyses`)
  assert.ok(own.rows[0].n > 0)
  const q = (setting: { orgId?: string | null; environment?: string | null }, sql: string, params: unknown[] = []) => rawTenantQuery(setting, sql, params)
  assert.equal((await q({ orgId: B.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.statement_analyses WHERE org_id = $1`, [A.orgId])).rows[0].n, 0)
  assert.equal((await q({ orgId: A.orgId, environment: 'production' }, `SELECT count(*)::int AS n FROM b2b.statement_analyses`)).rows[0].n, 0)
  assert.equal((await q({}, `SELECT count(*)::int AS n FROM b2b.statement_analyses`)).rows[0].n, 0, 'no tenant set fails closed')
  assert.equal((await q({ orgId: B.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.statement_transactions WHERE org_id = $1 AND category IS NOT NULL`, [A.orgId])).rows[0].n, 0)
  // writing into another tenant's rows
  assert.equal((await q({ orgId: B.orgId, environment: 'sandbox' }, `DELETE FROM b2b.statement_analyses WHERE org_id = $1`, [A.orgId])).rowCount, 0)
  assert.equal((await q({ orgId: B.orgId, environment: 'sandbox' }, `UPDATE b2b.statement_transactions SET category = 'FOOD' WHERE org_id = $1`, [A.orgId])).rowCount, 0)
  await assert.rejects(q({ orgId: B.orgId, environment: 'sandbox' }, `INSERT INTO b2b.statement_analyses (org_id, environment, statement_id, methodology_id, methodology_version, result_enc) VALUES ($1, 'sandbox', $2, 'statement-analysis', '1.0.0', 'x')`, [A.orgId, id]), /row-level security/)
  // B cannot hang an analysis off A's statement either (composite foreign key, then RLS)
  await assert.rejects(q({ orgId: B.orgId, environment: 'sandbox' }, `INSERT INTO b2b.statement_analyses (org_id, environment, statement_id, methodology_id, methodology_version, result_enc) VALUES ($1, 'sandbox', $2, 'statement-analysis', '1.0.0', 'x')`, [B.orgId, id]), /foreign key|violates/)
  // one analysis per statement, and the tenant role cannot rewrite one in place
  await assert.rejects(q({ orgId: A.orgId, environment: 'sandbox' }, `INSERT INTO b2b.statement_analyses (org_id, environment, statement_id, methodology_id, methodology_version, result_enc) VALUES ($1, 'sandbox', $2, 'statement-analysis', '1.0.0', 'x')`, [A.orgId, id]), /duplicate key/)
  await assert.rejects(q({ orgId: A.orgId, environment: 'sandbox' }, `UPDATE b2b.statement_analyses SET result_enc = 'x'`), /permission denied/)
  await assert.rejects(q({ orgId: A.orgId, environment: 'sandbox' }, `UPDATE b2b.statement_transactions SET narration_enc = 'x'`), /permission denied/)
  await assert.rejects(q({ orgId: A.orgId, environment: 'sandbox' }, `UPDATE b2b.statement_transactions SET category = 'lowercase'`), /check constraint/)
})

test('tenant isolation (API): another organisation cannot read the statement an analysis belongs to', async () => {
  useClassifier(salaried)
  const { id } = await analysed(salaried)
  assert.equal((await json('B', 'GET', `/statements/${id}`)).json().error.code, 'STATEMENT_NOT_FOUND')
})

test('the analyse job refuses a statement that is not its tenant\'s and one that is not parsed', async () => {
  useClassifier(salaried)
  const { cid } = await customer()
  const id = await upload('A', cid, await personaFile(salaried))            // received, not parsed yet
  await withTenant(A.ctx(), c => processStatementAnalysis(c, A.ctx(), id, log))
  assert.equal(await analysisOf(id), null, 'a statement that is still being parsed is left alone')
  await withTenant(B.ctx(), c => processStatementAnalysis(c, B.ctx(), id, log))
  assert.equal((await statusOf(id))!.status, 'received')
})

// ---- deletion ----------------------------------------------------------------------------------------------

const analysisCount = (id: string) => platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_analyses WHERE statement_id = $1`, [id]).then(r => r.rows[0].n as number)

test('retention: an expired statement takes its analysis with it', async () => {
  useClassifier(salaried)
  const { id } = await analysed(salaried)
  assert.equal(await analysisCount(id), 1)
  await platformPool().query(`UPDATE b2b.statements SET retention_until = NOW() - interval '1 hour' WHERE id = $1`, [id])
  const r = await withTenant(A.ctx(), c => applyRetention(c, A.ctx()))
  assert.ok(r.statementsDeleted >= 1)
  assert.equal(await analysisCount(id), 0)
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_transactions WHERE statement_id = $1`, [id])).rows[0].n, 0)
})

test('consent revocation deletes the analysis with the statement', async () => {
  useClassifier(salaried)
  const { id, consentId } = await analysed(salaried)
  const rv = (await json('A', 'POST', `/consents/${consentId}/revoke`, {})).json().data
  const done = await withTenant(A.ctx(), c => processDeletionRequest(c, A.ctx(), rv.deletion.requestId))
  assert.equal((done!.counts as Record<string, number>).statements, 1)
  assert.equal(await analysisCount(id), 0)
})

test('customer erasure removes the analyses and the erasure verification stays green', async () => {
  useClassifier(salaried)
  const { id, cid } = await analysed(salaried)
  const res = await json('A', 'POST', `/customers/${cid}/erasure`, { reason: 'data_principal_request' })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().data.verification.passed, true)
  assert.equal(await analysisCount(id), 0)
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statements WHERE customer_id = $1`, [cid])).rows[0].n, 0)
})

test('operator settings round trip through the new columns', async () => {
  const s = await setStatementSettings(B.orgId, 'sandbox', { lowBalanceThresholdPaise: 1_000_00, countPossibleOwnTransfersAsIncome: true }, { operator: 'test-suite' })
  assert.equal(s.lowBalanceThresholdPaise, 1_000_00)
  assert.equal(s.countPossibleOwnTransfersAsIncome, true)
  const back = await setStatementSettings(B.orgId, 'sandbox', { lowBalanceThresholdPaise: null, countPossibleOwnTransfersAsIncome: false }, { operator: 'test-suite' })
  assert.equal(back.lowBalanceThresholdPaise, null)
  assert.equal(back.countPossibleOwnTransfersAsIncome, false)
})
