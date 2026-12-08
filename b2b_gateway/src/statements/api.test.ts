// The statement report and API (ADR 0014, Phase 4): analysis, integrity, report (JSON and PDF), transactions and
// statement sets, end to end against the real app, queue and database as the b2b_app role.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, rawTenantQuery, type TestOrg } from '../testing/tenants.js'
import { multipartBody } from '../testing/multipart.js'
import { useClassifier } from '../testing/statementClassifier.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { platformPool } from '../db/tenantPool.js'
import { runNextJob } from '../packs/jobs.js'
import { resetBreakers } from '../reliability/circuitBreaker.js'
import { flushApiCallMeter } from '../billing/meter.js'
import { generateStatement } from '../sandbox/statementFiles.js'
import { salariedPersona } from '../sandbox/statementPersonas.js'
import { setStatementSettings } from './store.js'
import { sandboxedPdfExtract } from './sandbox/run.js'
import { FORBIDDEN_WORDING, STATEMENT_DISCLAIMER } from './report/disclaimer.js'
import { combineStatements, type SetMember, type SetRow } from './sets/combine.js'
import { applyRetention } from '../privacy/retention.js'
import { withTenant } from '../tenancy/context.js'
import { processDeletionRequest, setDeletionDispatcher } from '../consent/deletion.js'

const app: FastifyInstance = await testApp()
const log = { info: () => {}, warn: () => {}, error: () => {} }
let A: TestOrg
let B: TestOrg
let P: TestOrg
const keys: Record<string, string> = {}
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()
const salaried = salariedPersona()
const sys = { type: 'system', id: 'test-suite' } as const

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('ApiA')
  B = await createTestOrg('ApiB')
  P = await createTestOrg('ApiProd', { status: 'active', production: true })
  for (const [o, env] of [[A, 'sandbox'], [B, 'sandbox'], [P, 'sandbox'], [P, 'production']] as const) {
    await setRateLimitPolicy(o.orgId, env, { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  }
  keys.A = (await createApiKey(A.ctx(), { name: 'a', scopes: [...SCOPES] }, sys)).apiKey
  keys.Awrite = (await createApiKey(A.ctx(), { name: 'aw', scopes: ['statements:write', 'consent:write'] }, sys)).apiKey
  keys.B = (await createApiKey(B.ctx(), { name: 'b', scopes: [...SCOPES] }, sys)).apiKey
  keys.Psb = (await createApiKey(P.ctx('sandbox'), { name: 'psb', scopes: [...SCOPES] }, sys)).apiKey
  keys.Ppr = (await createApiKey(P.ctx('production'), { name: 'ppr', scopes: [...SCOPES] }, sys)).apiKey
  useClassifier(salaried)
  setDeletionDispatcher(async () => {})
})
after(() => { setDeletionDispatcher(null); resetBreakers() })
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
async function upload(k: string, cid: string, fields: Record<string, string> = {}, seed = 'p4'): Promise<{ id: string; status: number; body: any }> {
  const g = await generateStatement({ seed, layout: 'zenith', kind: 'csv', script: salaried.script })
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType }, fields })
  const r = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${keys[k]}`, 'content-type': contentType }, payload: body })
  return { id: r.statusCode === 202 ? r.json().data.statementId : '', status: r.statusCode, body: r.json() }
}
async function analysed(k = 'A', fields: Record<string, string> = {}) {
  const { cid, consentId } = await customer(k)
  const up = await upload(k, cid, fields)
  assert.equal(up.status, 202, JSON.stringify(up.body))
  await drain()
  return { id: up.id, cid, consentId }
}

// ---- reads -----------------------------------------------------------------------------------------------

test('analysis, integrity and report: happy path, every report section, links on the statement, audit written', async () => {
  const { id, consentId } = await analysed()
  const st = (await json('A', 'GET', `/statements/${id}`)).json().data
  assert.equal(st.analysis.status, 'completed')
  assert.equal(st.integrity.status, 'completed')
  assert.ok(st.links && st.analysis && st.integrity, 'the statement view links to its results')

  const an = await json('A', 'GET', `/statements/${id}/analysis`)
  assert.equal(an.statusCode, 200, an.body)
  assert.equal(an.json().data.statementId, id)
  assert.ok(an.json().data.freshness.methodology)

  const ig = await json('A', 'GET', `/statements/${id}/integrity`)
  assert.equal(ig.statusCode, 200, ig.body)
  const igd = ig.json().data
  assert.ok(igd.integrity_summary.overall_level)
  assert.ok(Array.isArray(igd.signals))
  assert.ok(igd.disclaimer)

  const rp = await json('A', 'GET', `/statements/${id}/report`)
  assert.equal(rp.statusCode, 200, rp.body)
  const rd = rp.json().data
  for (const section of ['summary', 'income', 'obligations', 'cashFlow', 'integrity', 'parsingQuality', 'assumptions', 'disclaimer', 'freshness', 'methodology']) assert.ok(rd[section] !== undefined, `report has ${section}`)
  assert.equal(rd.disclaimer, STATEMENT_DISCLAIMER)
  assert.match(rd.disclaimer, /decision\s+support/i)

  const audit = (await platformPool().query(`SELECT metadata->>'endpoint' AS e FROM b2b.audit_events WHERE org_id = $1 AND consent_id = $2 AND action = 'data.accessed'`, [A.orgId, consentId])).rows.map(r => r.e as string)
  for (const e of ['GET /v1/statements/{id}/analysis', 'GET /v1/statements/{id}/integrity']) assert.ok(audit.includes(e), `audited ${e}`)
  assert.ok(audit.some(e => e.startsWith('GET /v1/statements/{id}/report')))
})

test('the PDF report starts with %PDF and carries the disclaimer; report JSON, PDF text and API responses never use the forbidden wording', async () => {
  const { id } = await analysed()
  const pdf = await json('A', 'GET', `/statements/${id}/report?format=pdf`)
  assert.equal(pdf.statusCode, 200)
  assert.equal(pdf.headers['content-type'], 'application/pdf')
  const bytes = pdf.rawPayload
  assert.equal(bytes.subarray(0, 4).toString('latin1'), '%PDF')
  const x = await sandboxedPdfExtract({ bytes, password: null, render: false })
  assert.ok('extract' in x, 'the report PDF is readable')
  const text = x.extract.pages.flatMap(p => p.items.map(i => i.s)).join(' ')
  assert.match(text, /decision\s+support/i, 'the disclaimer is on the page')
  assert.doesNotMatch(text, FORBIDDEN_WORDING, 'PDF text')

  const bodies: string[] = []
  for (const path of ['', '/analysis', '/integrity', '/report', '/transactions?limit=200']) bodies.push((await json('A', 'GET', `/statements/${id}${path}`)).body)
  for (const b of bodies) assert.doesNotMatch(b, FORBIDDEN_WORDING)
})

test('a statement that is not analysed yet answers 409 STATEMENT_NOT_ANALYSED on every result endpoint', async () => {
  const { cid } = await customer()
  const up = await upload('A', cid)
  for (const path of ['analysis', 'integrity', 'report']) {
    const r = await json('A', 'GET', `/statements/${up.id}/${path}`)
    assert.equal(r.statusCode, 409, `${path}: ${r.body}`)
    assert.equal(r.json().error.code, 'STATEMENT_NOT_ANALYSED')
  }
  assert.equal((await json('A', 'GET', `/statements/${up.id}/transactions`)).statusCode, 200, 'rows are readable once parsed, with null classification, so before the analysis there is nothing to list')
  await drain()
})

test('another organisation and another environment get 404, not 403, on every statement endpoint', async () => {
  const { id } = await analysed()
  for (const path of ['', '/analysis', '/integrity', '/report', '/transactions']) {
    assert.equal((await json('B', 'GET', `/statements/${id}${path}`)).statusCode, 404, `org B ${path}`)
  }
  const prod = await analysed('Psb')
  for (const path of ['/analysis', '/integrity', '/report', '/transactions']) {
    assert.equal((await json('Ppr', 'GET', `/statements/${prod.id}${path}`)).statusCode, 404, `production ${path}`)
  }
  assert.equal((await json('A', 'GET', `/statements/00000000-0000-4000-8000-000000000000/analysis`)).statusCode, 404)
})

test('consent: a revoked consent stops reads (and deletes the statement); a key without statements:read gets 403', async () => {
  const a = await analysed()
  assert.equal((await json('Awrite', 'GET', `/statements/${a.id}/analysis`)).statusCode, 403, 'wrong scope')
  assert.equal((await json('Awrite', 'GET', `/statements/${a.id}/transactions`)).statusCode, 403)
  assert.equal((await json('A', 'POST', `/consents/${a.consentId}/revoke`, {})).statusCode, 200)
  await drain()
  for (const path of ['analysis', 'integrity', 'report', 'transactions']) {
    const r = await json('A', 'GET', `/statements/${a.id}/${path}`)
    assert.ok(r.statusCode === 404 || r.statusCode === 403, `${path} after revocation: ${r.statusCode}`)
  }
})

test('transactions: narration hidden by default and shown when the org allows it; merchant present; pagination and filters', async () => {
  const { id } = await analysed()
  const first = await json('A', 'GET', `/statements/${id}/transactions?limit=5`)
  assert.equal(first.statusCode, 200, first.body)
  const page = first.json()
  assert.equal(page.data.length, 5)
  assert.ok(page.pagination.nextCursor, 'more rows follow')
  for (const t of page.data) assert.equal(t.narration, undefined, 'narration hidden')
  assert.ok(page.data.every((t: any) => t.merchant !== undefined))
  const seen = new Set<string>(page.data.map((t: any) => t.id))
  let cursor: string | null = page.pagination.nextCursor
  let total = 5
  while (cursor) {
    const r = (await json('A', 'GET', `/statements/${id}/transactions?limit=50&cursor=${encodeURIComponent(cursor)}`)).json()
    for (const t of r.data) { assert.ok(!seen.has(t.id), 'no row twice'); seen.add(t.id) }
    total += r.data.length
    cursor = r.pagination.nextCursor
  }
  assert.equal(total, salaried.rows.length, 'every row is listed exactly once')

  const credits = (await json('A', 'GET', `/statements/${id}/transactions?direction=credit&limit=200`)).json().data
  assert.ok(credits.length > 0 && credits.every((t: any) => t.creditPaise !== null))
  const big = (await json('A', 'GET', `/statements/${id}/transactions?min_amount_paise=5000000&limit=200`)).json().data
  assert.ok(big.every((t: any) => Math.max(t.creditPaise ?? 0, t.debitPaise ?? 0) >= 5_000_000))
  const ranged = (await json('A', 'GET', `/statements/${id}/transactions?from=2026-05-01&to=2026-05-31&limit=200`)).json().data
  assert.ok(ranged.length > 0 && ranged.every((t: any) => t.date >= '2026-05-01' && t.date <= '2026-05-31'))
  assert.equal((await json('A', 'GET', `/statements/${id}/transactions?from=2026-06-01&to=2026-05-01`)).statusCode, 400)
  const cat = salaried.rows.find(r => r.kind === 'salary') && (first.json().data[0].category as string | null)
  if (cat) assert.ok((await json('A', 'GET', `/statements/${id}/transactions?category=${cat}&limit=200`)).json().data.every((t: any) => t.category === cat))
  assert.equal((await json('A', 'GET', `/statements/${id}/transactions?cursor=garbage`)).statusCode, 400)

  await setStatementSettings(A.orgId, 'sandbox', { allowRawNarration: true }, { operator: 'test-suite' })
  try {
    const shown = (await json('A', 'GET', `/statements/${id}/transactions?limit=5`)).json().data
    assert.ok(shown.every((t: any) => typeof t.narration === 'string' && t.narration.length > 0), 'narration shown')
  } finally {
    await setStatementSettings(A.orgId, 'sandbox', { allowRawNarration: false }, { operator: 'test-suite' })
  }
})

// ---- application_date ------------------------------------------------------------------------------------

test('application_date: stored, validated, used as the integrity reference and shown on the statement', async () => {
  const { id } = await analysed('A', { application_date: '2026-10-01' })
  const st = (await json('A', 'GET', `/statements/${id}`)).json().data
  assert.equal(st.applicationDate, '2026-10-01')
  const ig = (await json('A', 'GET', `/statements/${id}/integrity`)).json().data
  assert.equal(ig.reference.kind, 'application_date')
  assert.match(String(ig.reference.time), /^2026-10-01/)

  const none = await analysed('A')
  const ig2 = (await json('A', 'GET', `/statements/${none.id}/integrity`)).json().data
  assert.equal(ig2.reference.kind, 'upload_time')
  assert.equal((await json('A', 'GET', `/statements/${none.id}`)).json().data.applicationDate, null)

  const { cid } = await customer()
  for (const bad of ['not-a-date', '1999-01-01', '2999-01-01', '2026-13-40']) {
    const r = await upload('A', cid, { application_date: bad })
    assert.equal(r.status, 400, `${bad}: ${JSON.stringify(r.body)}`)
  }
})

// ---- meters and webhooks ---------------------------------------------------------------------------------

test('meters: an upload records statements and statement_pages; the usage endpoint and monthly statement show them', async () => {
  const before = (await platformPool().query(`SELECT meter, COALESCE(SUM(quantity), 0)::int AS q FROM b2b.usage_daily WHERE org_id = $1 AND meter IN ('statements', 'statement_pages', 'statement_ocr_pages') GROUP BY meter`, [A.orgId])).rows
  const get = (rows: typeof before, m: string) => rows.find(r => r.meter === m)?.q ?? 0
  await analysed()
  await flushApiCallMeter()
  const after = (await platformPool().query(`SELECT meter, COALESCE(SUM(quantity), 0)::int AS q FROM b2b.usage_daily WHERE org_id = $1 AND meter IN ('statements', 'statement_pages', 'statement_ocr_pages') GROUP BY meter`, [A.orgId])).rows
  assert.equal(get(after, 'statements') - get(before, 'statements'), 1)
  assert.equal(get(after, 'statement_pages') - get(before, 'statement_pages'), 0, 'a CSV has no pages')
  const { cid } = await customer()
  const g = await generateStatement({ seed: 'p4pdf', layout: 'zenith', kind: 'pdf', script: salaried.script })
  const mp = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
  assert.equal((await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${keys.A}`, 'content-type': mp.contentType }, payload: mp.body })).statusCode, 202)
  await drain()
  await flushApiCallMeter()
  const afterPdf = (await platformPool().query(`SELECT meter, COALESCE(SUM(quantity), 0)::int AS q FROM b2b.usage_daily WHERE org_id = $1 AND meter IN ('statements', 'statement_pages') GROUP BY meter`, [A.orgId])).rows
  assert.equal(get(afterPdf, 'statements') - get(after, 'statements'), 1)
  assert.ok(get(afterPdf, 'statement_pages') - get(after, 'statement_pages') >= 1, 'a PDF records its pages')
  assert.equal(get(after, 'statement_ocr_pages') - get(before, 'statement_ocr_pages'), 0, 'a CSV needs no OCR')

  const plan = await json('A', 'GET', '/billing/plan')
  assert.equal(plan.statusCode, 200, plan.body)
  const pj = plan.json().data
  assert.ok(JSON.stringify(pj).includes('statement'), 'the plan summary lists statement allowances and usage')
  const st = await json('A', 'GET', `/billing/statements/${new Date().toISOString().slice(0, 7)}`)
  assert.ok(st.statusCode === 200 || st.statusCode === 404, st.body)
  if (st.statusCode === 200) assert.ok(JSON.stringify(st.json().data).includes('statementsByInputKind'))
})

test('webhook events carry ids only: statement.analysis_completed and statement_set.analysis_completed', async () => {
  const mark = new Date()
  const { id, cid } = await analysed()
  const other = await upload('A', cid, {}, 'p4b')
  await drain()
  const set = await json('A', 'POST', `/customers/${cid}/statement-sets`, { statement_ids: [id, other.id] })
  assert.equal(set.statusCode, 202, set.body)
  await drain()
  const ev = (await platformPool().query(`SELECT type, payload FROM b2b.webhook_events WHERE org_id = $1 AND created_at >= $2 AND type IN ('statement.analysis_completed', 'statement_set.analysis_completed')`, [A.orgId, mark])).rows
  assert.ok(ev.some(e => e.type === 'statement.analysis_completed'))
  assert.ok(ev.some(e => e.type === 'statement_set.analysis_completed'))
  for (const e of ev) {
    const data = JSON.stringify(e.payload)
    assert.doesNotMatch(data, /narration|account|amount|name|pan|XX\d{4}/i, `payload: ${data}`)
    assert.doesNotMatch(data, FORBIDDEN_WORDING)
  }
})

// ---- sets ------------------------------------------------------------------------------------------------

test('a statement set: dedupe of an overlapping pair, combined analysis, read endpoint, deleted with a member', async () => {
  const { id, cid } = await analysed()
  const second = await upload('A', cid, {}, 'p4-second')
  await drain()
  const created = await json('A', 'POST', `/customers/${cid}/statement-sets`, { statement_ids: [id, second.id] })
  assert.equal(created.statusCode, 202, created.body)
  const setId = created.json().data.statementSetId as string
  assert.equal(created.json().data.status, 'queued')
  await drain()
  const r = await json('A', 'GET', `/statement-sets/${setId}`)
  assert.equal(r.statusCode, 200, r.body)
  const d = r.json().data
  assert.equal(d.status, 'completed')
  assert.equal(d.members.length, 2)
  assert.equal(d.dedupe.duplicatesRemoved, salaried.rows.length, 'the same statement twice: every row of the later copy is a duplicate')
  assert.equal(d.dedupe.rowsAfter, salaried.rows.length)
  assert.ok(d.analysis && d.integrity && d.dataCompleteness)
  assert.doesNotMatch(r.body, FORBIDDEN_WORDING)

  // validation
  assert.equal((await json('A', 'POST', `/customers/${cid}/statement-sets`, { statement_ids: [id] })).statusCode, 400, 'a set needs two statements')
  assert.equal((await json('A', 'POST', `/customers/${cid}/statement-sets`, { statement_ids: [id, id] })).statusCode, 400, 'duplicate ids')
  assert.equal((await json('A', 'POST', `/customers/${cid}/statement-sets`, { statement_ids: [id, '00000000-0000-4000-8000-000000000000'] })).statusCode, 404)
  assert.equal((await json('B', 'GET', `/statement-sets/${setId}`)).statusCode, 404, 'another org')
  assert.equal((await json('B', 'POST', `/customers/${cid}/statement-sets`, { statement_ids: [id, second.id] })).statusCode, 404)
  assert.equal((await json('Awrite', 'GET', `/statement-sets/${setId}`)).statusCode, 403, 'wrong scope')

  // the set goes with a member
  await platformPool().query(`UPDATE b2b.statements SET retention_until = NOW() - INTERVAL '1 day' WHERE id = $1`, [id])
  await withTenant(A.ctx(), c => applyRetention(c, A.ctx()))
  assert.equal((await json('A', 'GET', `/statement-sets/${setId}`)).statusCode, 404, 'the set is deleted with its member')
  const del = (await platformPool().query(`SELECT sets_deleted FROM b2b.statement_deletions WHERE statement_id = $1`, [id])).rows[0]
  assert.equal(del?.sets_deleted, 1)
})

test('a statement set of another customer is refused with 422 STATEMENT_SET_MIXED_CUSTOMERS; an unanalysed member with 409', async () => {
  const a = await analysed()
  const b = await analysed()
  const mixed = await json('A', 'POST', `/customers/${a.cid}/statement-sets`, { statement_ids: [a.id, b.id] })
  assert.equal(mixed.statusCode, 422, mixed.body)
  assert.equal(mixed.json().error.code, 'STATEMENT_SET_MIXED_CUSTOMERS')
  const pending = await upload('A', a.cid, {}, 'p4-pending')
  const r = await json('A', 'POST', `/customers/${a.cid}/statement-sets`, { statement_ids: [a.id, pending.id] })
  assert.equal(r.statusCode, 409, r.body)
  assert.equal(r.json().error.code, 'STATEMENT_NOT_ANALYSED')
  await drain()
})

test('combineStatements: the same account de-duplicates an overlap; different accounts pair a debit and a credit as own transfers; unrelated rows stay', () => {
  const row = (id: string, date: string, o: Partial<SetRow>): SetRow => ({ id, date, debitPaise: null, creditPaise: null, balancePaise: null, mode: 'NEFT', pageNo: 1, rowNo: 1, category: null, subcategory: null, categoryGroup: null, confidence: 90, classifiedBy: 'rules', needsReview: false, flags: [], counterpartyHash: null, referenceHash: null, ...o } as SetRow)
  const member = (statementId: string, accountHash: string, rows: SetRow[], periodStart: string, periodEnd: string): SetMember =>
    ({ statementId, accountHash, accountMasked: 'XX1234', bankDetected: null, periodStart, periodEnd, openingBalancePaise: null, closingBalancePaise: null, parseConfidence: 0.95, rows })

  const m1 = member('s1', 'acc1', [row('a1', '2026-04-05', { debitPaise: 500_000, balancePaise: 1_000_000 }), row('a2', '2026-04-20', { creditPaise: 200_000, balancePaise: 1_200_000 })], '2026-04-01', '2026-04-30')
  const m2 = member('s2', 'acc1', [row('b1', '2026-04-20', { creditPaise: 200_000, balancePaise: 1_200_000 }), row('b2', '2026-05-03', { debitPaise: 1_000, balancePaise: 1_199_000 })], '2026-04-15', '2026-05-15')
  const same = combineStatements([m1, m2])
  assert.equal(same.dedupe.duplicatesRemoved, 1)
  assert.equal(same.rows.length, 3)
  assert.equal(same.ownTransfers.pairs, 0)

  // a similar row of the same account with another payment reference is NOT a duplicate
  const r1 = member('s1', 'acc1', [row('a1', '2026-04-20', { creditPaise: 200_000, balancePaise: 1, referenceHash: 'h1' })], '2026-04-01', '2026-04-30')
  const r2 = member('s2', 'acc1', [row('b1', '2026-04-20', { creditPaise: 200_000, balancePaise: 1, referenceHash: 'h2' })], '2026-04-15', '2026-05-15')
  assert.equal(combineStatements([r1, r2]).dedupe.duplicatesRemoved, 0)

  // two accounts: a debit in one and the credit in the other, a day apart, are the two legs of one transfer
  const x = member('s1', 'acc1', [row('d1', '2026-04-10', { debitPaise: 750_000 }), row('d2', '2026-04-11', { debitPaise: 12_300 })], '2026-04-01', '2026-04-30')
  const y = member('s2', 'acc2', [row('c1', '2026-04-11', { creditPaise: 750_000 }), row('c2', '2026-04-25', { creditPaise: 12_300 })], '2026-04-01', '2026-04-30')
  const cross = combineStatements([x, y])
  assert.equal(cross.dedupe.duplicatesRemoved, 0, 'different accounts are never de-duplicated against each other')
  assert.equal(cross.ownTransfers.pairs, 1, 'only the pair inside the window')
  const flagged = cross.rows.filter(r => r.flags.includes('own_transfer')).map(r => r.id).sort()
  assert.deepEqual(flagged, ['c1', 'd1'])
})

// ---- isolation of the new tables -------------------------------------------------------------------------

test('statement_sets and statement_set_members are isolated by tenant (RLS forced), and fail closed without a tenant', async () => {
  const a = await analysed()
  const second = await upload('A', a.cid, {}, 'p4-iso')
  await drain()
  const created = await json('A', 'POST', `/customers/${a.cid}/statement-sets`, { statement_ids: [a.id, second.id] })
  assert.equal(created.statusCode, 202)
  await drain()
  for (const table of ['statement_sets', 'statement_set_members']) {
    const own = await rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.${table}`)
    assert.ok(own.rows[0].n >= 1, `${table}: own rows visible`)
    assert.equal((await rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.${table}`)).rows[0].n, 0, `${table}: other org`)
    assert.equal((await rawTenantQuery({ orgId: A.orgId, environment: 'production' }, `SELECT count(*)::int AS n FROM b2b.${table}`)).rows[0].n, 0, `${table}: other environment`)
    assert.equal((await rawTenantQuery({ orgId: null, environment: null }, `SELECT count(*)::int AS n FROM b2b.${table}`)).rows[0].n, 0, `${table}: no tenant`)
    const flags = (await platformPool().query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ('b2b.${table}')::regclass`)).rows[0]
    assert.deepEqual(flags, { relrowsecurity: true, relforcerowsecurity: true })
  }
  await assert.rejects(() => rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' }, `INSERT INTO b2b.statement_sets (org_id, environment, customer_id, consent_id, status, member_count) SELECT org_id, environment, customer_id, consent_id, 'queued', 2 FROM b2b.statement_sets LIMIT 1`).then(r => { if (r.rowCount === 0) throw new Error('nothing inserted'); return r }))
})

// ---- deletion of sets --------------------------------------------------------------------------------------

async function aSet() {
  const a = await analysed()
  const second = await upload('A', a.cid, {}, 'p4-del')
  await drain()
  const created = await json('A', 'POST', `/customers/${a.cid}/statement-sets`, { statement_ids: [a.id, second.id] })
  assert.equal(created.statusCode, 202, created.body)
  await drain()
  return { ...a, setId: created.json().data.statementSetId as string }
}
const setCount = (setId: string) => platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_sets WHERE id = $1`, [setId]).then(r => r.rows[0].n as number)

test('consent revocation deletes the sets built from the customer\'s statements', async () => {
  const s = await aSet()
  assert.equal(await setCount(s.setId), 1)
  const rv = await json('A', 'POST', `/consents/${s.consentId}/revoke`, {})
  assert.equal(rv.statusCode, 200)
  const result = await withTenant(A.ctx(), c => processDeletionRequest(c, A.ctx(), rv.json().data.deletion.requestId))
  assert.equal((result!.counts as Record<string, number>).statementSets, 1)
  assert.equal(await setCount(s.setId), 0)
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_set_members WHERE set_id = $1`, [s.setId])).rows[0].n, 0)
})

test('customer erasure deletes the sets, counts them and verifies none remain', async () => {
  const s = await aSet()
  const res = await json('A', 'POST', `/customers/${s.cid}/erasure`, { reason: 'data_principal_request' })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(await setCount(s.setId), 0)
  assert.match(res.body, /statement_sets/, 'the verification lists the statement_sets check')
  assert.doesNotMatch(res.body, FORBIDDEN_WORDING)
})
