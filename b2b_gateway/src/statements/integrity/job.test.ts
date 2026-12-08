// Integrity signals inside the statement_analyse job (ADR 0014, Phase 3): the real app, queue and database as the
// b2b_app role, the backend's classifier replaced by the synthetic set's answer key.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../../testing/harness.js'
import { createTestOrg, requireEnforcedRls, rawTenantQuery, type TestOrg } from '../../testing/tenants.js'
import { multipartBody } from '../../testing/multipart.js'
import { useClassifier } from '../../testing/statementClassifier.js'
import { createApiKey } from '../../auth/apiKeys.js'
import { SCOPES } from '../../auth/apiKeyFormat.js'
import { withTenant } from '../../tenancy/context.js'
import { setRateLimitPolicy } from '../../tenancy/platformOps.js'
import { platformPool } from '../../db/tenantPool.js'
import { resetB2BConfigForTests } from '../../config/b2bConfig.js'
import { decryptField } from '../../crypto/fieldCrypto.js'
import { reencryptAll } from '../../crypto/reencrypt.js'
import { ENCRYPTED_COLUMNS } from '../../crypto/encryptedColumns.js'
import { processDeletionRequest, setDeletionDispatcher } from '../../consent/deletion.js'
import { applyRetention } from '../../privacy/retention.js'
import { runNextJob } from '../../packs/jobs.js'
import { resetBreakers } from '../../reliability/circuitBreaker.js'
import { generateStatement, type GeneratedStatement } from '../../sandbox/statementFiles.js'
import { buildIntegritySet, kindOracle, type IntegrityCase } from '../../sandbox/statementIntegritySet.js'
import type { StatementPersona } from '../../sandbox/statementPersonas.js'
import { salariedPersona } from '../../sandbox/statementPersonas.js'
import { readIntegrity } from '../store.js'
import { integrityAad } from '../crypto.js'
import { processStatementAnalysis } from '../analyse.js'
import { DETECTORS } from './registry.js'
import type { Detector, IntegrityResult } from './types.js'

const app: FastifyInstance = await testApp()
const log = { info: () => {}, warn: () => {}, error: () => {} }
let A: TestOrg
let B: TestOrg
const keys: Record<string, string> = {}
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()
const sys = { type: 'system', id: 'test-suite' } as const
const SET = buildIntegritySet()
const caseById = (id: string): IntegrityCase => SET.find(c => c.id === id)!

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('IntA')
  B = await createTestOrg('IntB')
  for (const o of [A, B]) await setRateLimitPolicy(o.orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  keys.A = (await createApiKey(A.ctx(), { name: 'a', scopes: [...SCOPES] }, sys)).apiKey
  keys.B = (await createApiKey(B.ctx(), { name: 'b', scopes: [...SCOPES] }, sys)).apiKey
  setDeletionDispatcher(async () => {})
})
after(() => { setDeletionDispatcher(null); resetB2BConfigForTests(); resetBreakers() })
beforeEach(() => { resetBreakers() })

const json = (k: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${keys[k]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })

async function customer(k = 'A') {
  const cid = (await json(k, 'POST', '/customers', {})).json().data.id as string
  const r = await json(k, 'POST', `/customers/${cid}/consents`, { purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital' })
  assert.equal(r.statusCode, 201, r.body)
  return { cid, consentId: r.json().data.id as string }
}
const fileOf = (c: IntegrityCase, o: { kind?: 'encrypted_pdf' } = {}): Promise<GeneratedStatement> =>
  generateStatement({ seed: c.seed, layout: c.layout, kind: o.kind ?? c.fileKind, script: { openingPaise: c.openingPaise, rows: c.rows }, ...(c.pdf ? { pdf: c.pdf } : {}) })
async function upload(k: string, cid: string, g: GeneratedStatement): Promise<string> {
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType }, fields: g.password ? { password: g.password } : {} })
  const r = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${keys[k]}`, 'content-type': contentType }, payload: body })
  assert.equal(r.statusCode, 202, r.body)
  return r.json().data.statementId as string
}
async function drain() { while (await runNextJob('t', log)) { /* every ready job */ } }
const statusOf = async (id: string) => (await platformPool().query(`SELECT status, failure_code FROM b2b.statements WHERE id = $1`, [id])).rows[0] as { status: string; failure_code: string | null } | undefined
const integrityOf = (id: string, org: TestOrg = A) => withTenant(org.ctx(), c => readIntegrity(c, org.ctx(), id))
const standIn = (c: IntegrityCase) => ({ kindOf: kindOracle(c.rows) }) as unknown as StatementPersona

async function analysedCase(c: IntegrityCase, o: { kind?: 'encrypted_pdf'; k?: string } = {}) {
  useClassifier(standIn(c))
  const { cid, consentId } = await customer(o.k ?? 'A')
  const id = await upload(o.k ?? 'A', cid, await fileOf(c, o))
  await drain()
  const stored = await integrityOf(id, o.k === 'B' ? B : A)
  assert.ok(stored, `integrity stored (status ${JSON.stringify(await statusOf(id))})`)
  return { id, cid, consentId, stored: stored!, result: stored!.result }
}
const codesOf = (r: IntegrityResult) => [...new Set(r.signals.map(s => s.signal_code))]

// ---- the whole path ---------------------------------------------------------------------------------------------

test('a CSV with an edited amount: the job stores an encrypted integrity result, the clear columns match it, the analysis and status are unaffected', async () => {
  const c = caseById('edited_amount')
  const { id, stored, result } = await analysedCase(c)
  assert.equal((await statusOf(id))!.status, 'analysed')
  assert.ok(codesOf(result).includes('BALANCE_CONTINUITY_BREAK') && codesOf(result).includes('TOTALS_MISMATCH'))
  assert.equal(result.integrity_summary.overall_level, 'review_strongly_suggested')
  assert.deepEqual(result.methodology, { id: 'statement-integrity', version: '1.1.0' })
  const raw = (await platformPool().query(`SELECT * FROM b2b.statement_integrity WHERE statement_id = $1`, [id])).rows[0]
  assert.match(raw.result_enc, /^v1\./, 'field-encrypted')
  assert.ok(!raw.result_enc.includes('BALANCE') && !raw.result_enc.includes('overall_level'), 'no plaintext in the column')
  assert.equal(raw.overall_level, result.integrity_summary.overall_level)
  assert.deepEqual(raw.signal_counts, result.integrity_summary.counts_by_severity)
  assert.equal(raw.methodology_version, '1.1.0')
  assert.equal(raw.detectors_evaluated, result.integrity_summary.detectors_evaluated)
  assert.equal(stored.overallLevel, raw.overall_level)
  assert.equal(decryptField(raw.result_enc, integrityAad(A.ctx(), raw.id)).length > 100, true)
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_analyses WHERE statement_id = $1`, [id])).rows[0].n, 1)
  // evidence names real stored row ids, nothing else
  const ids = new Set((await platformPool().query(`SELECT id FROM b2b.statement_transactions WHERE statement_id = $1`, [id])).rows.map(r => r.id as string))
  const brk = result.signals.find(s => s.signal_code === 'BALANCE_CONTINUITY_BREAK')!
  assert.ok(ids.has((brk.evidence.first_break as { row_id: string }).row_id))
  // the audit event carries the level and counters, no value
  const audit = (await platformPool().query(`SELECT metadata FROM b2b.audit_events WHERE org_id = $1 AND action = 'statement.analysed' AND resource_id = $2`, [A.orgId, id])).rows
  assert.equal(audit[0].metadata.integrityLevel, 'review_strongly_suggested')
  assert.equal(audit[0].metadata.integrityMethodology, 'statement-integrity@1.1.0')
  assert.ok(!JSON.stringify(audit[0].metadata).match(/BLUEHILL|RAVI|UPI-/))
})

test('a clean statement: level clear; the PDF detectors are listed as not evaluated for a CSV, with a reason', async () => {
  const { result } = await analysedCase(caseById('clean_csv_zenith'))
  assert.equal(result.integrity_summary.overall_level, 'clear')
  assert.equal(result.signals.length, 0)
  const pdf = result.detector_runs.filter(r => r.group === 'pdf')
  assert.equal(pdf.length, 8)
  assert.ok(pdf.every(r => r.status === 'not_evaluated' && r.reason === 'NOT_A_PDF'))
  assert.equal(result.detector_runs.length, DETECTORS.length)
})

test('a PDF: the structure counts come from the stored encrypted original, the metadata and fonts from the extract (appended revision, producer, images)', async () => {
  const inc = await analysedCase(caseById('pdf_incremental'))
  assert.deepEqual(codesOf(inc.result), ['PDF_INCREMENTAL_UPDATE'])
  assert.equal((inc.result.signals[0].evidence as { appended_revisions: number }).appended_revisions, 1)
  const clean = await analysedCase(caseById('clean_pdf_deccan'))
  assert.deepEqual(codesOf(clean.result), [])
  assert.ok(clean.result.detector_runs.filter(r => r.group === 'pdf').every(r => r.status === 'evaluated'), JSON.stringify(clean.result.detector_runs.filter(r => r.group === 'pdf' && r.status !== 'evaluated')))
  const img = await analysedCase(caseById('pdf_page_image'))
  assert.deepEqual(codesOf(img.result), ['PDF_PAGE_IMAGES_DIFFER'], 'the sandbox extraction reports images per page')
  const ed = await analysedCase(caseById('pdf_consumer_editor'))
  assert.ok(codesOf(ed.result).includes('PDF_PRODUCER_CONSUMER_EDITOR'))
})

test('a password-protected PDF: the structure markers are plaintext, so the stored encrypted original is scanned like any other', async () => {
  const c = caseById('clean_pdf_saffron')
  const { result } = await analysedCase({ ...c, id: 'enc' }, { kind: 'encrypted_pdf' })
  assert.deepEqual(codesOf(result), [])
  const run = result.detector_runs.find(r => r.detector === 'pdf_incremental_save')!
  assert.equal(run.status, 'evaluated')
})

test('the Phase 2 persona goes through unchanged and its round trip is noticed', async () => {
  const p = salariedPersona()
  useClassifier(p)
  const { cid } = await customer()
  const g = await generateStatement({ seed: 'p3', layout: 'zenith', kind: 'csv', script: p.script })
  const id = await upload('A', cid, g)
  await drain()
  assert.equal((await statusOf(id))!.status, 'analysed')
  const r = (await integrityOf(id))!.result
  assert.ok(codesOf(r).includes('ROUND_TRIP_PAIR'), codesOf(r).join(','))
})

test('a failing detector never fails the job: it is recorded as not evaluated with a code only', async () => {
  const boom: Detector = { id: 'boom_for_test', version: '1.0.0', group: 'data', summary: 's', requires: 'r', signals: {}, run() { throw new Error('UPI-RAVI KUMAR 99900045672381') } }
  DETECTORS.push(boom)
  try {
    const { id, result } = await analysedCase(caseById('clean_csv_saffron'))
    assert.equal((await statusOf(id))!.status, 'analysed')
    assert.deepEqual(result.detector_runs.find(r => r.detector === 'boom_for_test'), { detector: 'boom_for_test', version: '1.0.0', group: 'data', status: 'not_evaluated', reason: 'DETECTOR_ERROR' })
    assert.ok(!JSON.stringify(result).includes('RAVI'))
  } finally { DETECTORS.pop() }
})

test('a re-run replaces the result: one per statement', async () => {
  const c = caseById('broken_balance')
  const { id } = await analysedCase(c)
  await platformPool().query(`UPDATE b2b.statements SET status = 'parsed' WHERE id = $1`, [id])
  await withTenant(A.ctx(), cl => processStatementAnalysis(cl, A.ctx(), id, log))
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_integrity WHERE statement_id = $1`, [id])).rows[0].n, 1)
})

test('what is stored holds no narration, name or account number anywhere in the organisation\'s rows', async () => {
  const { id } = await analysedCase(caseById('round_tripping'))
  const tables = (await platformPool().query(`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'b2b' AND column_name = 'org_id'`)).rows.map(r => r.table_name as string)
  let text = ''
  for (const t of tables) text += (await platformPool().query(`SELECT row_to_json(x)::text AS j FROM b2b."${t}" x WHERE org_id = $1`, [A.orgId])).rows.map(r => r.j).join('\n')
  for (const needle of ['KIRAN TRADERS', 'BLUEHILL SYSTEMS', 'RAVI KUMAR', 'ANITA SHARMA', '99900045672381']) assert.ok(!text.includes(needle), needle)
  const r = (await integrityOf(id))!.result
  const j = JSON.stringify(r)
  assert.ok(!/KIRAN|BLUEHILL|RAVI|ANITA|99900045672381|45672381/.test(j))
  // No string holds an account-number-like digit run. Digits inside a hex hash or id (bounded by
  // hex letters) are random and do not count; numeric amounts are numbers, not strings.
  const strings: string[] = []
  JSON.parse(j, (_k, v) => { if (typeof v === 'string') strings.push(v); return v })
  for (const s of strings) assert.ok(!/(^|[^0-9a-f-])\d{9,18}([^0-9a-f-]|$)/i.test(s), 'digit run in a string value')
  assert.ok(!/fraud|fake|forg(e|ed|ery)|verdict|approv|reject/i.test(j))
})

test('the registry lists the integrity column, and a key rotation re-wraps it so the result still reads', async () => {
  assert.ok(ENCRYPTED_COLUMNS.some(c => c.table === 'statement_integrity' && c.column === 'result_enc'))
  const { id } = await analysedCase(caseById('salary_inflated'))
  const before = (await integrityOf(id))!.result
  assert.ok(await reencryptAll({ operator: 'test-suite', orgIds: [A.orgId], dryRun: true }))
  assert.deepEqual((await integrityOf(id))!.result, before)
})

// ---- isolation --------------------------------------------------------------------------------------------------

test('tenant isolation (database): statement_integrity is invisible to another tenant, to no tenant and to the other environment, and cannot be written across them', async () => {
  const { id } = await analysedCase(caseById('cash_surge'))
  const q = (setting: { orgId?: string | null; environment?: string | null }, sql: string, params: unknown[] = []) => rawTenantQuery(setting, sql, params)
  assert.ok((await q({ orgId: A.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.statement_integrity`)).rows[0].n > 0)
  assert.equal((await q({ orgId: B.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.statement_integrity WHERE org_id = $1`, [A.orgId])).rows[0].n, 0, 'another organisation')
  assert.equal((await q({ orgId: A.orgId, environment: 'production' }, `SELECT count(*)::int AS n FROM b2b.statement_integrity`)).rows[0].n, 0, 'the other environment of the same organisation')
  assert.equal((await q({}, `SELECT count(*)::int AS n FROM b2b.statement_integrity`)).rows[0].n, 0, 'no tenant set fails closed')
  assert.equal((await q({ orgId: B.orgId, environment: 'sandbox' }, `DELETE FROM b2b.statement_integrity WHERE org_id = $1`, [A.orgId])).rowCount, 0)
  const ins = (org: string, env: string, stmt: string, tenant: { orgId: string; environment: string }) =>
    q(tenant, `INSERT INTO b2b.statement_integrity (org_id, environment, statement_id, methodology_id, methodology_version, overall_level, detectors_evaluated, detectors_not_evaluated, result_enc) VALUES ($1, $2, $3, 'statement-integrity', '1.0.0', 'clear', 1, 1, 'x')`, [org, env, stmt])
  await assert.rejects(ins(A.orgId, 'sandbox', id, { orgId: B.orgId, environment: 'sandbox' }), /row-level security|violates/, 'B cannot write A\'s rows')
  await assert.rejects(ins(B.orgId, 'sandbox', id, { orgId: B.orgId, environment: 'sandbox' }), /foreign key|violates/, 'B cannot hang a result off A\'s statement')
  await assert.rejects(ins(A.orgId, 'production', id, { orgId: A.orgId, environment: 'production' }), /foreign key|violates/, 'nor can the other environment')
  await assert.rejects(ins(A.orgId, 'sandbox', id, { orgId: A.orgId, environment: 'sandbox' }), /duplicate key|unique/, 'one result per statement')
  await assert.rejects(q({ orgId: A.orgId, environment: 'sandbox' }, `UPDATE b2b.statement_integrity SET result_enc = 'x'`), /permission denied/, 'a result is replaced, never edited')
  await assert.rejects(q({ orgId: A.orgId, environment: 'sandbox' }, `UPDATE b2b.statement_integrity SET overall_level = 'clear'`), /permission denied/)
  const flags = (await platformPool().query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'b2b.statement_integrity'::regclass`)).rows[0]
  assert.deepEqual(flags, { relrowsecurity: true, relforcerowsecurity: true })
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'b2b' AND tablename = 'statement_integrity' AND policyname = 'tenant_isolation'`)).rows[0].n, 1)
  // the level vocabulary is closed
  await assert.rejects(platformPool().query(`UPDATE b2b.statement_integrity SET overall_level = 'rejected' WHERE statement_id = $1`, [id]), /check constraint/)
})

test('tenant isolation (API): another organisation cannot read the statement a result belongs to', async () => {
  const { id } = await analysedCase(caseById('window_dressing'))
  assert.equal((await json('B', 'GET', `/statements/${id}`)).json().error.code, 'STATEMENT_NOT_FOUND')
  assert.equal(await integrityOf(id, B), null)
})

// ---- deletion ---------------------------------------------------------------------------------------------------

const integrityCount = (id: string) => platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_integrity WHERE statement_id = $1`, [id]).then(r => r.rows[0].n as number)

test('retention: an expired statement takes its integrity result with it', async () => {
  const { id } = await analysedCase(caseById('date_disorder'))
  assert.equal(await integrityCount(id), 1)
  await platformPool().query(`UPDATE b2b.statements SET retention_until = NOW() - interval '1 hour' WHERE id = $1`, [id])
  const r = await withTenant(A.ctx(), c => applyRetention(c, A.ctx()))
  assert.ok(r.statementsDeleted >= 1)
  assert.equal(await integrityCount(id), 0)
})

test('consent revocation deletes the integrity result with the statement', async () => {
  const { id, consentId } = await analysedCase(caseById('sunday_cheque'))
  const rv = (await json('A', 'POST', `/consents/${consentId}/revoke`, {})).json().data
  const done = await withTenant(A.ctx(), c => processDeletionRequest(c, A.ctx(), rv.deletion.requestId))
  assert.equal((done!.counts as Record<string, number>).statements, 1)
  assert.equal(await integrityCount(id), 0)
})

test('customer erasure removes the integrity result and the erasure verification stays green', async () => {
  const { id, cid } = await analysedCase(caseById('templated_amounts'))
  const res = await json('A', 'POST', `/customers/${cid}/erasure`, { reason: 'data_principal_request' })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().data.verification.passed, true)
  assert.equal(await integrityCount(id), 0)
})

test('a statement in manual review is not analysed, so it has no integrity result', async () => {
  useClassifier(null)
  const { cid } = await customer()
  const g = await generateStatement({ seed: 'garble', layout: 'zenith', kind: 'csv', rows: 12, garbleRows: 12 })
  const id = await upload('A', cid, g)
  await drain()
  assert.equal((await statusOf(id))!.status, 'needs_manual_review')
  assert.equal(await integrityOf(id), null)
})
