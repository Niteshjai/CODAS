// The reviewer workflow (ADR 0014, Phase 5): signal outcomes, overrides with recalculation, consent and tenant
// enforcement, the console routes and their roles, the wording rule, row positions and page images.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../../testing/harness.js'
import { createTestOrg, requireEnforcedRls, rawTenantQuery, type TestOrg } from '../../testing/tenants.js'
import { multipartBody } from '../../testing/multipart.js'
import { useClassifier } from '../../testing/statementClassifier.js'
import { createApiKey } from '../../auth/apiKeys.js'
import { SCOPES } from '../../auth/apiKeyFormat.js'
import { withPlatformTenant, tenantContext } from '../../tenancy/context.js'
import { inviteMember, listMembers, type OrgRole } from '../../tenancy/organizations.js'
import { setRateLimitPolicy } from '../../tenancy/platformOps.js'
import { platformPool } from '../../db/tenantPool.js'
import { redis } from '../../db/redis.js'
import { runNextJob } from '../../packs/jobs.js'
import { resetBreakers } from '../../reliability/circuitBreaker.js'
import { generateStatement } from '../../sandbox/statementFiles.js'
import { gigPersona, salariedPersona, type StatementPersona } from '../../sandbox/statementPersonas.js'
import { issueInvite } from '../../console/accounts.js'
import { totpAt } from '../../console/totp.js'
import { MemoryMailer, setMailerForTests } from '../../console/mailer.js'
import { SESSION_COOKIE } from '../../console/sessions.js'
import { ENCRYPTED_COLUMNS } from '../../crypto/encryptedColumns.js'
import { deleteStatements } from '../store.js'
import { setOrgMemoryRecorderForTests } from '../classify.js'
import { withTenant } from '../../tenancy/context.js'
import { activeOverrides, applyOverrides, type OverrideRecord } from './overrides.js'
import { baseSignalKey, signalKeys } from './signalKey.js'
import { applyStatementOverride, detectorReviewStats, recordSignalReview } from './service.js'

const app: FastifyInstance = await testApp()
const mail = new MemoryMailer()
setMailerForTests(mail)
after(() => { setMailerForTests(null); setOrgMemoryRecorderForTests(null) })
const log = { info: () => {}, warn: () => {}, error: () => {} }
const PASSWORD = 'correct horse battery staple'
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()
const sys = { type: 'system', id: 'test-suite' } as const
const gig = gigPersona()
const salaried = salariedPersona()

let A: TestOrg, B: TestOrg
const keys: Record<string, string> = {}
interface Member { orgId: string; memberId: string; role: OrgRole; secret: string; cookie: string; csrf: string }
const mem: Record<string, Member> = {}
const memberActor = (m: Member) => ({ apiKeyId: null, memberId: m.memberId, requestId: 'r', sourceIp: null })

type Opts = { as?: Member; body?: unknown; env?: 'sandbox' | 'production'; raw?: Buffer; contentType?: string }
function call(method: string, url: string, o: Opts = {}) {
  const headers: Record<string, string> = {}
  if (method !== 'GET') headers['x-console-request'] = '1'
  if (o.as) { headers.cookie = `${SESSION_COOKIE}=${o.as.cookie}`; if (method !== 'GET') headers['x-csrf-token'] = o.as.csrf }
  if (o.env) headers['x-console-environment'] = o.env
  let payload: string | Buffer | undefined
  if (o.raw) { payload = o.raw; headers['content-type'] = o.contentType! } else if (o.body !== undefined) { payload = JSON.stringify(o.body); headers['content-type'] = 'application/json' }
  return app.inject({ method: method as 'GET', url: `/console${url}`, headers, payload })
}
async function enrol(orgId: string, memberId: string, role: OrgRole): Promise<Member> {
  const inv = await withPlatformTenant(tenantContext(orgId, 'sandbox'), c => issueInvite(c, orgId, memberId, null, { actorType: 'platform_operator', actorId: 'test-suite' }))
  const token = inv.url.split('#')[1]
  const setup = (await call('POST', '/invites/totp-setup', { body: { token } })).json().data
  const r = await call('POST', '/invites/accept', { body: { token, password: PASSWORD, code: totpAt(setup.secret, Date.now() / 1000) } })
  assert.equal(r.statusCode, 200, r.body)
  return { orgId, memberId, role, secret: setup.secret, cookie: r.cookies.find(x => x.name === SESSION_COOKIE)!.value, csrf: r.json().data.csrfToken }
}
async function addMember(org: TestOrg, role: OrgRole): Promise<Member> {
  const id = await inviteMember(org.orgId, { email: `${role}-${randomBytes(4).toString('hex')}@example.test`, role }, { type: 'system', id: 'test-suite' })
  return enrol(org.orgId, id, role)
}
async function stepUp(m: Member) {
  await withPlatformTenant(tenantContext(m.orgId, 'sandbox'), c => c.query(`UPDATE b2b.org_members SET totp_last_step = NULL WHERE id = $1`, [m.memberId]))
  const r = await call('POST', '/session/step-up', { as: m, body: { code: totpAt(m.secret, Date.now() / 1000) } })
  assert.equal(r.statusCode, 200, r.body)
}

before(async () => {
  await requireEnforcedRls()
  const stale = await redis.keys('b2b:console:login:*')
  if (stale.length) await redis.del(...stale)
  A = await createTestOrg('RevA', { status: 'active', production: true })
  B = await createTestOrg('RevB')
  for (const [o, env] of [[A, 'sandbox'], [A, 'production'], [B, 'sandbox']] as const) {
    await setRateLimitPolicy(o.orgId, env, { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  }
  keys.A = (await createApiKey(A.ctx(), { name: 'a', scopes: [...SCOPES] }, sys)).apiKey
  keys.Apr = (await createApiKey(A.ctx('production'), { name: 'apr', scopes: [...SCOPES] }, sys)).apiKey
  keys.B = (await createApiKey(B.ctx(), { name: 'b', scopes: [...SCOPES] }, sys)).apiKey
  const owner = (await listMembers(A.orgId)).find(x => x.role === 'owner')!
  mem.owner = await enrol(A.orgId, owner.id, 'owner')
  for (const role of ['analyst', 'developer', 'auditor'] as const) mem[role] = await addMember(A, role)
  const ownerB = (await listMembers(B.orgId)).find(x => x.role === 'owner')!
  mem.ownerB = await enrol(B.orgId, ownerB.id, 'owner')
})
beforeEach(() => { resetBreakers() })

const json = (k: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${keys[k]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })
async function customer(k = 'A') {
  const cid = (await json(k, 'POST', '/customers', {})).json().data.id as string
  const r = await json(k, 'POST', `/customers/${cid}/consents`, { purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital' })
  assert.equal(r.statusCode, 201, r.body)
  return { cid, consentId: r.json().data.id as string }
}
async function drain() { while (await runNextJob('t', log)) { /* every ready job */ } }
async function analysed(p: StatementPersona, k = 'A', kind: 'csv' | 'pdf' = 'csv'): Promise<{ id: string; cid: string; consentId: string }> {
  useClassifier(p)
  const { cid, consentId } = await customer(k)
  const g = await generateStatement({ seed: 'p5', layout: 'zenith', kind, script: p.script })
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
  const r = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${keys[k]}`, 'content-type': contentType }, payload: body })
  assert.equal(r.statusCode, 202, r.body)
  const id = r.json().data.statementId as string
  await drain()
  assert.equal((await platformPool().query(`SELECT status FROM b2b.statements WHERE id = $1`, [id])).rows[0].status, 'analysed')
  return { id, cid, consentId }
}
const analysisOf = async (k: string, id: string) => (await json(k, 'GET', `/statements/${id}/analysis`)).json().data
const rowsOf = async (id: string) => (await platformPool().query(`SELECT id, category, classified_by, needs_review, credit_paise, flags, y_top, y_bottom, page_no FROM b2b.statement_transactions WHERE statement_id = $1 ORDER BY page_no, row_no`, [id])).rows

// ---- pure pieces ---------------------------------------------------------------------------------------

test('signal keys are stable, depend on detector, code and evidence row ids, and stay unique', () => {
  const id1 = '11111111-1111-4111-8111-111111111111', id2 = '22222222-2222-4222-8222-222222222222'
  const s = { detector: 'date_order', signal_code: 'DATE_ORDER_VIOLATION', evidence: { out_of_order_rows: 2, row_ids: [id2, id1] } }
  assert.equal(baseSignalKey(s), baseSignalKey({ ...s, evidence: { out_of_order_rows: 9, row_ids: [id1, id2] } }), 'row ids decide, in any order, not counts')
  assert.notEqual(baseSignalKey(s), baseSignalKey({ ...s, signal_code: 'OTHER_CODE' }))
  assert.notEqual(baseSignalKey(s), baseSignalKey({ ...s, evidence: { row_ids: [id1] } }))
  const pdfLevel = { detector: 'pdf_dates', signal_code: 'PDF_MODIFIED_AFTER_CREATION', evidence: { gap_days: 3 } }
  assert.equal(baseSignalKey(pdfLevel), baseSignalKey({ ...pdfLevel }), 'document-level signals hash their evidence')
  const twice = signalKeys([s, s])
  assert.equal(new Set(twice).size, 2)
  assert.ok(twice.every(k => /^[0-9a-f]{32}$/.test(k)))
})

test('overrides apply as inputs: the latest wins, a revert removes it, the original rows are not changed', () => {
  const row = { id: 'a', date: '2026-01-01', debitPaise: null, creditPaise: 5000, balancePaise: null, mode: 'UPI', pageNo: 1, rowNo: 1, category: 'OTHER_INCOME', subcategory: 'Other', categoryGroup: 'revenue' as const, confidence: 20, classifiedBy: 'ai' as const, needsReview: true, flags: ['interest_credit'], counterpartyHash: null }
  const o = (id: string, kind: OverrideRecord['kind'], extra: Partial<OverrideRecord> = {}): OverrideRecord => ({ id, transactionId: 'a', kind, category: null, subcategory: null, categoryGroup: null, createdAt: id, ...extra })
  const history = [o('1', 'non_income'), o('2', 'confirm_income', { category: 'SALARY', subcategory: 'Salary', categoryGroup: 'revenue' })]
  const out = applyOverrides([row], activeOverrides(history))[0]
  assert.equal(out.category, 'SALARY'); assert.equal(out.classifiedBy, 'reviewer'); assert.equal(out.needsReview, false)
  assert.equal(row.classifiedBy, 'ai', 'the input row is untouched')
  const non = applyOverrides([row], activeOverrides([o('3', 'non_income')]))[0]
  assert.equal(non.categoryGroup, 'ignore'); assert.ok(!non.flags.includes('interest_credit'))
  assert.equal(applyOverrides([row], activeOverrides([o('4', 'own_transfer')]))[0].flags.includes('own_transfer'), true)
  assert.equal(activeOverrides([...history, o('5', 'revert')]).size, 0)
  assert.deepEqual(applyOverrides([row], activeOverrides([...history, o('5', 'revert')])), [row])
})

test('reviewer notes are in the encrypted-column registry', () => {
  for (const t of ['statement_signal_reviews', 'statement_overrides']) assert.ok(ENCRYPTED_COLUMNS.some(c => c.table === t && c.column === 'note_enc'), t)
})

// ---- overrides and recalculation -------------------------------------------------------------------------

test('a reclassification recalculates the analysis (revision, override count), is audited without the note, and a revert restores the first numbers; the stored classification never changes', async () => {
  const { id } = await analysed(gig)
  const before = await analysisOf('A', id)
  assert.equal(before.revision, 1); assert.equal(before.overrideCount, 0)
  const original = await rowsOf(id)
  const target = original.find(r => r.credit_paise && r.category === 'TRANSFERS')
  assert.ok(target, 'a gig credit the classifier called a transfer')

  const note = 'Customer says this is rent from Mr Sharma at 12 Park Road'
  const r1 = await applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: target.id, kind: 'reclassify', category: 'BUSINESS_INCOME', note }, log)
  assert.equal(r1.revision, 2); assert.equal(r1.overrideCount, 1)
  const after = await analysisOf('A', id)
  assert.equal(after.revision, 2); assert.equal(after.overrideCount, 1)
  assert.ok((after.analysis.income.verifiedMonthlyPaise ?? 0) > (before.analysis.income.verifiedMonthlyPaise ?? 0), 'the reclassified credit now counts as verified income')
  assert.deepEqual((await rowsOf(id)).map(r => [r.category, r.classified_by, r.needs_review]), original.map(r => [r.category, r.classified_by, r.needs_review]), 'the original classification is kept')

  // /v1 transactions show the override, additively
  const txns = (await json('A', 'GET', `/statements/${id}/transactions?limit=200`)).json().data
  const ov = (txns.items ?? txns).find((t: { id: string }) => t.id === target.id)
  assert.equal(ov.override.kind, 'reclassify')
  assert.equal((txns.items ?? txns).filter((t: { override: unknown }) => t.override).length, 1)

  // audit: ids, kind and category only; the encrypted note is not in clear anywhere
  const audit = (await platformPool().query(`SELECT metadata FROM b2b.audit_events WHERE org_id = $1 AND action = 'statement.override_applied' AND resource_id = $2`, [A.orgId, id])).rows
  assert.equal(audit.length, 1)
  assert.equal(audit[0].metadata.kind, 'reclassify'); assert.equal(audit[0].metadata.noteGiven, true)
  assert.ok(!JSON.stringify(audit).includes('Sharma'))
  const stored = (await platformPool().query(`SELECT note_enc FROM b2b.statement_overrides WHERE statement_id = $1`, [id])).rows[0].note_enc as string
  assert.ok(stored && !stored.includes('Sharma'))

  const r2 = await applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: target.id, kind: 'revert' }, log)
  assert.equal(r2.revision, 3); assert.equal(r2.overrideCount, 0)
  const reverted = await analysisOf('A', id)
  assert.deepEqual(reverted.analysis.income, before.analysis.income)
  await assert.rejects(applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: target.id, kind: 'revert' }, log), /no override to revert/i)
})

test('non_income, own_transfer and reclassify change the measurements; invalid combinations are refused', async () => {
  const { id } = await analysed(salaried)
  const rows = await rowsOf(id)
  const sal = rows.find(r => r.category === 'SALARY')!
  const before = await analysisOf('A', id)
  await applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: sal.id, kind: 'non_income' }, log)
  const a1 = await analysisOf('A', id)
  assert.ok((a1.analysis.income.verifiedMonthlyPaise ?? 0) <= (before.analysis.income.verifiedMonthlyPaise ?? 0))
  const debit = rows.find(r => !r.credit_paise)!
  await assert.rejects(applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: debit.id, kind: 'non_income' }, log), /only a credit/i)
  await assert.rejects(applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: debit.id, kind: 'reclassify', category: 'SALARY' }, log), /not a debit category/i)
  await assert.rejects(applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: debit.id, kind: 'reclassify', category: 'NOPE' }, log), /category must be one/i)
  await applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: debit.id, kind: 'own_transfer' }, log)
  assert.equal((await analysisOf('A', id)).overrideCount, 2)
  // confirm_income: a credit the rules left unsettled is confirmed as income by a reviewer
  const unsettled = rows.find(r => r.credit_paise && r.needs_review)
  if (unsettled) {
    const pre = (await analysisOf('A', id)).analysis.income.unverifiedCandidates.count
    await applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: unsettled.id, kind: 'confirm_income', category: 'OTHER_INCOME' }, log)
    assert.ok((await analysisOf('A', id)).analysis.income.unverifiedCandidates.count <= pre)
  }
  await assert.rejects(applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: debit.id, kind: 'confirm_income', category: 'SALARY' }, log), /only a credit/i)
})

test('a reclassification teaches the organisation merchant memory; a failing backend does not fail the override', async () => {
  const { id } = await analysed(salaried)
  const debit = (await rowsOf(id)).find(r => !r.credit_paise)!
  const seen: unknown[] = []
  setOrgMemoryRecorderForTests({ recordOrgMerchantMemory: async (scope, input) => { seen.push({ scope, category: input.category, type: input.type }); return { recorded: true } } })
  const r = await applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: debit.id, kind: 'reclassify', category: 'SHOPPING' }, log)
  assert.equal(r.orgMemory, 'recorded')
  assert.deepEqual(seen, [{ scope: { orgId: A.orgId, environment: 'sandbox' }, category: 'SHOPPING', type: 'debit' }])
  setOrgMemoryRecorderForTests({ recordOrgMerchantMemory: async () => { throw new Error('down') } })
  const r2 = await applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: debit.id, kind: 'reclassify', category: 'FOOD' }, log)
  assert.equal(r2.orgMemory, 'not_recorded'); assert.equal(r2.revision, 3)
  setOrgMemoryRecorderForTests(null)
})

test('sets that include the statement are re-queued so they are not stale', async () => {
  const one = await analysed(salaried)
  const { cid } = await customer()
  void cid
  const two = await analysed(salaried)
  assert.notEqual(one.id, two.id)
  // a set needs one customer: reuse the first statement's customer by creating a second statement for it
  const g = await generateStatement({ seed: 'p5b', layout: 'zenith', kind: 'csv', script: salaried.script })
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
  const up = await app.inject({ method: 'POST', url: `/v1/customers/${one.cid}/statements`, headers: { authorization: `Bearer ${keys.A}`, 'content-type': contentType }, payload: body })
  const second = up.json().data.statementId as string
  await drain()
  const set = await json('A', 'POST', `/customers/${one.cid}/statement-sets`, { statement_ids: [one.id, second] })
  assert.equal(set.statusCode, 202, set.body)
  await drain()
  const setId = set.json().data.statementSetId as string
  assert.equal((await platformPool().query(`SELECT status FROM b2b.statement_sets WHERE id = $1`, [setId])).rows[0].status, 'completed')
  const debit = (await rowsOf(one.id)).find(r => !r.credit_paise)!
  const r = await applyStatementOverride(A.ctx(), one.id, memberActor(mem.owner), { transactionId: debit.id, kind: 'own_transfer' }, log)
  assert.equal(r.setsRequeued, 1)
  assert.equal((await platformPool().query(`SELECT status FROM b2b.statement_sets WHERE id = $1`, [setId])).rows[0].status, 'queued')
  await drain()
  assert.equal((await platformPool().query(`SELECT status FROM b2b.statement_sets WHERE id = $1`, [setId])).rows[0].status, 'completed')
})

// ---- signal reviews and stats --------------------------------------------------------------------------

test('signal outcomes are append-only, the latest wins, notes are encrypted, and the stats count observed outcomes', async () => {
  const { id } = await analysed(salaried)
  const key = 'a'.repeat(32), key2 = 'b'.repeat(32)
  for (const k of [key, key2]) {
    await platformPool().query(`INSERT INTO b2b.statement_signals (org_id, environment, statement_id, signal_key, detector, signal_code, severity) VALUES ($1, 'sandbox', $2, $3, 'date_order', 'DATE_ORDER_VIOLATION', 'low')`, [A.orgId, id, k])
  }
  await assert.rejects(recordSignalReview(A.ctx(), id, memberActor(mem.owner), { signalKey: 'c'.repeat(32), outcome: 'escalated' }), /no such signal/i)
  await assert.rejects(recordSignalReview(A.ctx(), id, memberActor(mem.owner), { signalKey: key, outcome: 'approved' }), /outcome must be/i)
  const note = 'Salary slip checked with Priya on 4 May'
  await recordSignalReview(A.ctx(), id, memberActor(mem.owner), { signalKey: key, outcome: 'reviewed_concern', note })
  await recordSignalReview(A.ctx(), id, memberActor(mem.owner), { signalKey: key, outcome: 'reviewed_benign' })
  const hist = (await platformPool().query(`SELECT outcome, note_enc FROM b2b.statement_signal_reviews WHERE statement_id = $1 ORDER BY created_at`, [id])).rows
  assert.deepEqual(hist.map(h => h.outcome), ['reviewed_concern', 'reviewed_benign'])
  assert.ok(hist[0].note_enc && !hist[0].note_enc.includes('Priya'))
  const audit = JSON.stringify((await platformPool().query(`SELECT metadata FROM b2b.audit_events WHERE org_id = $1 AND action = 'statement.signal_reviewed'`, [A.orgId])).rows)
  assert.ok(!audit.includes('Priya') && !audit.includes('Salary slip'))
  // append-only for the application role
  await assert.rejects(rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `UPDATE b2b.statement_signal_reviews SET outcome = 'escalated'`), /permission denied/i)
  await assert.rejects(rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `DELETE FROM b2b.statement_overrides`), /permission denied/i)

  const stats = await detectorReviewStats(A.ctx(), memberActor(mem.owner), {})
  const row = stats.items.find(i => i.detector === 'date_order' && i.signalCode === 'DATE_ORDER_VIOLATION')!
  assert.equal(row.reviewedBenign, 1); assert.equal(row.unreviewed, 1); assert.equal(row.reviewedConcern, 0)
  assert.equal(row.benignShare, 1)
  assert.match(stats.note, /not detector accuracy/)
  assert.ok(!(await detectorReviewStats(B.ctx(), memberActor(mem.ownerB), {})).items.some(i => i.detector === 'date_order' && i.signalCode === 'DATE_ORDER_VIOLATION'), 'another organisation sees none of it')
})

// ---- isolation, consent, deletion ----------------------------------------------------------------------

test('another organisation, another environment and a revoked consent get nothing; reviews and overrides go with the statement', async () => {
  const { id, consentId } = await analysed(salaried)
  const t = (await rowsOf(id)).find(r => !r.credit_paise)!
  await platformPool().query(`INSERT INTO b2b.statement_signals (org_id, environment, statement_id, signal_key, detector, signal_code, severity) VALUES ($1, 'sandbox', $2, $3, 'date_order', 'DATE_ORDER_VIOLATION', 'low')`, [A.orgId, id, 'd'.repeat(32)])
  await recordSignalReview(A.ctx(), id, memberActor(mem.owner), { signalKey: 'd'.repeat(32), outcome: 'escalated' })
  await applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: t.id, kind: 'own_transfer' }, log)

  await assert.rejects(applyStatementOverride(B.ctx(), id, memberActor(mem.ownerB), { transactionId: t.id, kind: 'own_transfer' }, log), /statement not found/i)
  await assert.rejects(applyStatementOverride(A.ctx('production'), id, memberActor(mem.owner), { transactionId: t.id, kind: 'own_transfer' }, log), /statement not found/i)
  for (const table of ['statement_signals', 'statement_signal_reviews', 'statement_overrides']) {
    assert.equal((await rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' }, `SELECT 1 FROM b2b.${table}`)).rowCount, 0, `${table}: other org`)
    assert.equal((await rawTenantQuery({ orgId: A.orgId, environment: 'production' }, `SELECT 1 FROM b2b.${table}`)).rowCount, 0, `${table}: other environment`)
    assert.equal((await rawTenantQuery({}, `SELECT 1 FROM b2b.${table}`)).rowCount, 0, `${table}: no tenant`)
  }
  assert.ok((await rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `SELECT 1 FROM b2b.statement_overrides`)).rowCount! >= 1)

  const cons = await platformPool().query(`UPDATE b2b.consent_records SET revoked_at = NOW(), revocation_reason = 'other' WHERE id = $1 RETURNING id`, [consentId])
  assert.equal(cons.rowCount, 1)
  await assert.rejects(applyStatementOverride(A.ctx(), id, memberActor(mem.owner), { transactionId: t.id, kind: 'revert' }, log), /consent/i)
  await assert.rejects(recordSignalReview(A.ctx(), id, memberActor(mem.owner), { signalKey: 'd'.repeat(32), outcome: 'reviewed_benign' }), /consent/i)

  await withTenant(A.ctx(), c => deleteStatements(c, A.ctx(), { statementIds: [id] }, 'org_request'))
  for (const table of ['statement_signals', 'statement_signal_reviews', 'statement_overrides']) {
    assert.equal((await platformPool().query(`SELECT 1 FROM b2b.${table} WHERE statement_id = $1`, [id])).rowCount, 0, `${table} deleted with the statement`)
  }
})

// ---- the console API -----------------------------------------------------------------------------------

test('console: roles, detail with signals and page image rules, rows, upload, step-up for overrides in production', async () => {
  const { id, cid } = await analysed(salaried, 'A', 'pdf')
  // roles: auditor sees no statements; developer may view and upload but not review; analyst (a read-only role) views but does not review
  assert.equal((await call('GET', '/statements', { as: mem.auditor, env: 'sandbox' })).statusCode, 403)
  assert.equal((await call('GET', '/statements', { as: mem.developer, env: 'sandbox' })).statusCode, 200)
  assert.equal((await call('GET', `/statements/${id}/pages/1/image`, { as: mem.developer, env: 'sandbox' })).statusCode, 403)
  assert.equal((await call('POST', `/statements/${id}/overrides`, { as: mem.developer, env: 'sandbox', body: { transactionId: '11111111-1111-4111-8111-111111111111', kind: 'revert' } })).statusCode, 403)

  const list = (await call('GET', `/statements?customerId=${cid}`, { as: mem.analyst, env: 'sandbox' })).json()
  assert.equal(list.data.length, 1); assert.equal(list.data[0].statementId, id); assert.equal(list.data[0].status, 'analysed')
  assert.equal((await call('GET', '/statements', { as: mem.ownerB, env: 'sandbox' })).json().data.length, 0, 'another organisation lists nothing')
  assert.equal((await call('GET', `/statements/${id}`, { as: mem.ownerB, env: 'sandbox' })).statusCode, 404)

  const detail = (await call('GET', `/statements/${id}`, { as: mem.analyst, env: 'sandbox' })).json().data
  assert.equal(detail.analysis.revision, 1)
  assert.ok(detail.pages.length >= 1 && detail.pages.every((p: { hasImage: boolean }) => p.hasImage), 'digital PDF pages are rendered at upload')
  assert.match(detail.disclaimer, /human review/i)

  // rows: merchant and category, no narration unless the setting allows it; positions for a digital PDF
  const rows = (await call('GET', `/statements/${id}/rows?pageNo=1`, { as: mem.analyst, env: 'sandbox' })).json().data
  assert.equal(rows.rawNarrationAllowed, false)
  assert.ok(rows.items.length > 0 && rows.items.every((r: Record<string, unknown>) => !('narration' in r) && typeof r.yTop === 'number' && typeof r.yBottom === 'number' && (r.yBottom as number) > (r.yTop as number)))

  // the page image: a real PNG, audited as data.accessed with the page number
  assert.equal((await call('GET', `/statements/${id}/pages/1/image`, { as: mem.analyst, env: 'sandbox' })).statusCode, 403, 'the read-only analyst role cannot open page images')
  assert.equal((await call('POST', `/statements/${id}/overrides`, { as: mem.analyst, env: 'sandbox', body: { transactionId: '11111111-1111-4111-8111-111111111111', kind: 'revert' } })).statusCode, 403, 'nor record overrides')
  const img = await call('GET', `/statements/${id}/pages/1/image`, { as: mem.owner, env: 'sandbox' })
  assert.equal(img.statusCode, 200); assert.equal(img.headers['content-type'], 'image/png')
  assert.equal(img.rawPayload.subarray(1, 4).toString(), 'PNG')
  assert.ok((await platformPool().query(`SELECT 1 FROM b2b.audit_events WHERE org_id = $1 AND action = 'data.accessed' AND metadata->>'endpoint' = 'console.pageImage:1'`, [A.orgId])).rowCount! >= 1)
  assert.equal((await call('GET', `/statements/${id}/pages/99/image`, { as: mem.owner, env: 'sandbox' })).statusCode, 404)

  // wording: nothing in the console responses says fraud, fake, forged, verdict, approve or reject
  assert.ok(!/fraud|fake|forg(e|ed|ery)|verdict|approv|reject/i.test(JSON.stringify(detail) + JSON.stringify(rows) + JSON.stringify(list)))

  // overrides in production need a fresh authenticator code
  const prod = await analysed(salaried, 'Apr', 'csv')
  const row = (await platformPool().query(`SELECT id FROM b2b.statement_transactions WHERE statement_id = $1 AND debit_paise IS NOT NULL LIMIT 1`, [prod.id])).rows[0]
  const body = { transactionId: row.id, kind: 'own_transfer' }
  const denied = await call('POST', `/statements/${prod.id}/overrides`, { as: mem.owner, env: 'production', body })
  assert.equal(denied.statusCode, 403); assert.equal(denied.json().error.code, 'STEP_UP_REQUIRED')
  await stepUp(mem.owner)
  const ok = await call('POST', `/statements/${prod.id}/overrides`, { as: mem.owner, env: 'production', body })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(ok.json().data.revision, 2)
})

test('console upload: multipart with a password reaches the upload service, needs statements:upload, and never echoes or stores the password', async () => {
  const { cid } = await customer()
  useClassifier(salaried)
  const g = await generateStatement({ seed: 'p5up', layout: 'zenith', kind: 'csv', script: salaried.script })
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType }, fields: { password: 'Sup3r-secret-pw', application_date: new Date().toISOString().slice(0, 10) } })
  const denied = await call('POST', `/customers/${cid}/statements`, { as: mem.auditor, env: 'sandbox', raw: body, contentType })
  assert.equal(denied.statusCode, 403)
  const r = await call('POST', `/customers/${cid}/statements`, { as: mem.developer, env: 'sandbox', raw: body, contentType })
  assert.equal(r.statusCode, 202, r.body)
  assert.ok(!r.body.includes('Sup3r-secret-pw'))
  await drain()
  const stored = JSON.stringify((await platformPool().query(`SELECT * FROM b2b.statements WHERE id = $1`, [r.json().data.statementId])).rows) + JSON.stringify((await platformPool().query(`SELECT metadata FROM b2b.audit_events WHERE org_id = $1`, [A.orgId])).rows)
  assert.ok(!stored.includes('Sup3r-secret-pw'))
  // a multipart body on a JSON route is refused
  const wrong = await call('POST', `/statements/${r.json().data.statementId}/overrides`, { as: mem.owner, env: 'sandbox', raw: body, contentType })
  assert.equal(wrong.statusCode, 415)
})

test('CSV rows have no position (parsed table only); a digital PDF stores positions and page renders', async () => {
  const csv = await analysed(salaried)
  assert.ok((await rowsOf(csv.id)).every(r => r.y_top === null))
  assert.equal((await platformPool().query(`SELECT 1 FROM b2b.statement_blobs WHERE statement_id = $1 AND kind = 'page_render'`, [csv.id])).rowCount, 0)
  const pdf = await analysed(salaried, 'A', 'pdf')
  const rows = await rowsOf(pdf.id)
  assert.ok(rows.every(r => r.y_top !== null && Number(r.y_bottom) > Number(r.y_top)))
  assert.ok((await platformPool().query(`SELECT 1 FROM b2b.statement_blobs WHERE statement_id = $1 AND kind = 'page_render'`, [pdf.id])).rowCount! > 0)
  assert.equal((await json('A', 'GET', `/statements/${pdf.id}`)).json().data.inputKind, 'digital_pdf')
})

test('wording rule: the console statement pages, the console routes, the review module and the stored outcomes never use decision words', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { dirname, resolve } = await import('node:path')
  const here = dirname(fileURLToPath(import.meta.url))
  const banned = /fraud|fake|forg(e|ed|ery)|verdict|approv|reject/i
  const pagesDir = resolve(here, '../../../../assetmap/frontend/src/console/pages')
  const pageFiles = readdirSync(pagesDir).filter(f => /^[Ss]tatement.*\.tsx$/.test(f)).map(f => resolve(pagesDir, f))
  assert.ok(pageFiles.length >= 4, 'the statement pages and their shared module are scanned')
  const reviewFiles = readdirSync(here).filter(f => f.endsWith('.ts') && f !== 'review.test.ts').map(f => resolve(here, f))
  const files = [...pageFiles, ...reviewFiles, resolve(here, '../../console/routes/statements.ts')]
  for (const f of files) assert.ok(!banned.test(readFileSync(f, 'utf8')), `${f} uses a decision word`)
  // stored outcomes: the vocabulary and the labels, and the migration's check constraint
  const { REVIEW_OUTCOMES, OUTCOME_LABELS } = await import('./read.js')
  assert.deepEqual([...REVIEW_OUTCOMES].sort(), ['escalated', 'reviewed_benign', 'reviewed_concern'])
  assert.ok(!banned.test(JSON.stringify([REVIEW_OUTCOMES, OUTCOME_LABELS])))
  assert.deepEqual(Object.values(OUTCOME_LABELS).sort(), ['Escalated', 'Reviewed: benign', 'Reviewed: concern'])
  const mig = readFileSync(resolve(here, '../../../../assetmap/backend/src/db/migrations/066_b2b_statement_review.sql'), 'utf8').replace(/--.*$/gm, '')
  assert.ok(!banned.test(mig))
})
