// Bank statement upload and read (ADR 0014, Phase 1): the whole path through the real app, the real
// queue and the real database, as the b2b_app role with forced row-level security.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:net'
import { randomBytes, createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { testApp, TEST_JWT_SECRET } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, rawTenantQuery, type TestOrg } from '../testing/tenants.js'
import { multipartBody } from '../testing/multipart.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { signRequest } from '../auth/requestSigning.js'
import { withTenant } from '../tenancy/context.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { platformPool } from '../db/tenantPool.js'
import { resetB2BConfigForTests } from '../config/b2bConfig.js'
import { processDeletionRequest, setDeletionDispatcher } from '../consent/deletion.js'
import { runNextJob } from '../packs/jobs.js'
import { applyRetention, sweepRetention } from '../privacy/retention.js'
import { reencryptAll } from '../crypto/reencrypt.js'
import { initKeyProvider } from '../crypto/keyProviders.js'
import { generateStatement, type GeneratedStatement, type GenerateOptions } from '../sandbox/statementFiles.js'
import { setScannerForTests, ClamdScanner, type VirusScanner } from './scanner.js'
import { setStatementSettings, getBlob } from './store.js'
import { unwrapDataKey } from './crypto.js'
import { ENCRYPTED_COLUMNS } from '../crypto/encryptedColumns.js'
import { useClassifier } from '../testing/statementClassifier.js'

const app: FastifyInstance = await testApp()
useClassifier()                         // Phase 2: parsed statements are classified through the backend, which a test run cannot reach
const log = { info: () => {}, warn: () => {}, error: () => {} }
let A: TestOrg
let B: TestOrg
const keys: Record<string, string> = {}
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()
const PASSWORD = 'Sandbox-Secret-7731'

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('StmtA')
  B = await createTestOrg('StmtB')
  for (const o of [A, B]) await setRateLimitPolicy(o.orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  const sys = { type: 'system', id: 'test-suite' } as const
  keys.A = (await createApiKey(A.ctx(), { name: 'a', scopes: [...SCOPES] }, sys)).apiKey
  keys.B = (await createApiKey(B.ctx(), { name: 'b', scopes: [...SCOPES] }, sys)).apiKey
  keys.readOnly = (await createApiKey(A.ctx(), { name: 'ro', scopes: ['statements:read'] }, sys)).apiKey
  keys.noStatements = (await createApiKey(A.ctx(), { name: 'ns', scopes: ['consent:write', 'data:write'] }, sys)).apiKey
  setDeletionDispatcher(async () => {})
})
after(() => { setDeletionDispatcher(null); setScannerForTests(null) })

const json = (k: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${keys[k]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })

async function customer(k = 'A', consent: 'statements' | 'none' | 'wrong_purpose' = 'statements') {
  const cid = (await json(k, 'POST', '/customers', {})).json().data.id as string
  let consentId: string | null = null
  if (consent !== 'none') {
    const body = consent === 'statements'
      ? { purpose: 'bank_statement_analysis', dataScopes: ['statements'] }
      : { purpose: 'credit_assessment', dataScopes: ['accounts', 'transactions'] }
    const r = await json(k, 'POST', `/customers/${cid}/consents`, { ...body, grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital' })
    assert.equal(r.statusCode, 201, r.body)
    consentId = r.json().data.id
  }
  return { cid, consentId }
}

async function gen(o: Partial<GenerateOptions> & { kind: GenerateOptions['kind'] }): Promise<GeneratedStatement> {
  return generateStatement({ seed: randomBytes(3).toString('hex'), layout: 'saffron', rows: 12, ...o })
}

function upload(k: string, cid: string, g: GeneratedStatement, o: { password?: string | null; idem?: string; app?: FastifyInstance; contentType?: string; filename?: string } = {}) {
  const { body, contentType } = multipartBody({
    file: { bytes: g.bytes, filename: o.filename ?? g.filename, contentType: o.contentType ?? g.contentType },
    fields: o.password === undefined ? (g.password ? { password: g.password } : {}) : o.password === null ? {} : { password: o.password },
  })
  return (o.app ?? app).inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${keys[k]}`, 'content-type': contentType, ...(o.idem ? { 'idempotency-key': o.idem } : {}) }, payload: body })
}
async function drain() { while (await runNextJob('t', log)) { /* run every ready job */ } }
const get = (k: string, id: string, q = '') => json(k, 'GET', `/statements/${id}${q}`)
const errCode = (r: { json(): any }) => r.json().error?.code as string

async function counts(orgId: string) {
  const r = await platformPool().query(`
    SELECT (SELECT count(*) FROM b2b.statements WHERE org_id = $1)::int AS statements, (SELECT count(*) FROM b2b.statement_blobs WHERE org_id = $1)::int AS blobs,
           (SELECT count(*) FROM b2b.statement_transactions WHERE org_id = $1)::int AS txns, (SELECT count(*) FROM b2b.statement_deletions WHERE org_id = $1)::int AS deletions`, [orgId])
  return r.rows[0] as { statements: number; blobs: number; txns: number; deletions: number }
}

/** Every row of every b2b table of the org as text (bytea as hex), to prove what must not be stored is not. */
async function everythingStored(orgId: string): Promise<{ text: string; byteas: Buffer[] }> {
  const tables = (await platformPool().query(`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'b2b' AND column_name = 'org_id'`)).rows.map(r => r.table_name as string)
  let text = ''
  for (const t of tables) {
    const rows = (await platformPool().query(`SELECT row_to_json(x)::text AS j FROM b2b."${t}" x WHERE org_id = $1`, [orgId])).rows
    text += rows.map(r => r.j).join('\n')
  }
  const byteas = (await platformPool().query(`SELECT ciphertext FROM b2b.statement_blobs WHERE org_id = $1`, [orgId])).rows.map(r => r.ciphertext as Buffer)
  return { text, byteas }
}
const hex = (s: string) => Buffer.from(s, 'utf8').toString('hex')
function assertAbsent(stored: { text: string }, needles: string[], label: string) {
  const lower = stored.text.toLowerCase()
  for (const n of needles) {
    assert.ok(!stored.text.includes(n) && !lower.includes(hex(n)), `${label}: "${n.slice(0, 6)}..." is stored`)
  }
}

// ---- the happy path ------------------------------------------------------------------------------

test('upload: 202 with an id, then the queue parses it and GET shows status, period, balances, bank and quality', async () => {
  const { cid } = await customer()
  const g = await gen({ kind: 'csv', layout: 'konkan', rows: 20 })
  const res = await upload('A', cid, g)
  assert.equal(res.statusCode, 202, res.body)
  const { statementId, status } = res.json().data
  assert.equal(status, 'received')
  const early = (await get('A', statementId)).json().data
  assert.equal(early.status, 'received')
  assert.equal(early.parseConfidence, null)
  await drain()
  const s = (await get('A', statementId)).json().data
  assert.equal(s.status, 'parsed')
  assert.equal(s.bankDetected, 'konkan')
  assert.equal(s.inputKind, 'csv')
  assert.equal(s.accountMasked, 'XX2381')
  assert.equal(s.parseConfidence, 1)
  assert.deepEqual(s.period, { start: g.expected.periodStart, end: g.expected.periodEnd })
  assert.deepEqual(s.balances, { opening: g.expected.openingPaise / 100, closing: g.expected.closingPaise / 100 })
  assert.equal(s.qualityReport.rowsParsed, 20)
  assert.equal(s.qualityReport.template.verifiedAgainstRealSamples, false)
  assert.equal(s.consent.purpose, 'bank_statement_analysis')
  const days = (new Date(s.retentionUntil).getTime() - Date.now()) / 86_400_000
  assert.ok(days > 29.9 && days <= 30, `default retention is 30 days, got ${days}`)
  for (const needle of [g.expected.accountNumber, g.expected.rows[0].narration, g.filename]) assert.ok(!JSON.stringify(s).includes(needle))
  assert.ok(!/fraud|fake|forged/i.test(JSON.stringify(s)))
})

test('upload: every format (digital PDF, XLSX, scanned PDF, encrypted PDF) is accepted and processed', async () => {
  const { cid } = await customer()
  const files = [await gen({ kind: 'pdf', layout: 'deccan' }), await gen({ kind: 'xlsx', layout: 'zenith' }), await gen({ kind: 'scanned_pdf', layout: 'saffron', rows: 6 }), await gen({ kind: 'encrypted_pdf', layout: 'indus_coop' })]
  const ids: string[] = []
  for (const g of files) {
    const r = await upload('A', cid, g)
    assert.equal(r.statusCode, 202, r.body)
    ids.push(r.json().data.statementId)
  }
  await drain()
  const done = await Promise.all(ids.map(async id => (await get('A', id)).json().data))
  assert.deepEqual(done.map(d => d.inputKind), ['digital_pdf', 'xlsx', 'scanned_pdf', 'digital_pdf'])
  assert.deepEqual(done.map(d => d.passwordProtected), [false, false, false, true])
  assert.deepEqual([done[0].status, done[1].status, done[3].status], ['parsed', 'parsed', 'parsed'])
  assert.ok(['parsed', 'needs_manual_review'].includes(done[2].status))
  if (done[2].qualityReport.warnings.includes('OCR_UNAVAILABLE')) return
  assert.ok(done[2].qualityReport.warnings.includes('OCR_LOWER_ACCURACY'), 'scanned input is labelled lower accuracy')
})

test('a statement whose parse confidence is below the threshold goes to needs_manual_review, rows kept, nothing guessed', async () => {
  const { cid } = await customer()
  const g = await gen({ kind: 'csv', rows: 20, garbleRows: 9 })
  const id = (await upload('A', cid, g)).json().data.statementId
  await drain()
  const s = (await get('A', id)).json().data
  assert.equal(s.status, 'needs_manual_review')
  assert.ok(s.parseConfidence < 0.8)
  assert.equal(s.qualityReport.rowsParsed, 11)
  assert.equal(s.qualityReport.rowsUnreadable, 9)
  assert.equal(s.qualityReport.unreadableRows.length, 9)
})

test('an unreadable table (no header found) is manual review with confidence 0', async () => {
  const { cid } = await customer()
  const g: GeneratedStatement = { ...(await gen({ kind: 'csv' })), bytes: Buffer.from('a,b,c\r\n1,2,3\r\nx,y,z\r\n'), filename: 'x.csv' }
  const id = (await upload('A', cid, g)).json().data.statementId
  await drain()
  const s = (await get('A', id)).json().data
  assert.equal(s.status, 'needs_manual_review')
  assert.equal(s.parseConfidence, 0)
})

// ---- scopes, consent, tenancy --------------------------------------------------------------------

test('scopes: upload needs statements:write, read needs statements:read', async () => {
  const { cid } = await customer()
  const g = await gen({ kind: 'csv' })
  assert.equal(errCode(await upload('readOnly', cid, g)), 'INSUFFICIENT_SCOPE')
  assert.equal(errCode(await upload('noStatements', cid, g)), 'INSUFFICIENT_SCOPE')
  const id = (await upload('A', cid, g)).json().data.statementId
  assert.equal(errCode(await get('noStatements', id)), 'INSUFFICIENT_SCOPE')
  assert.equal((await get('readOnly', id)).statusCode, 200)
})

test('consent: none, the wrong purpose, and unknown customers are all refused, and nothing is stored', async () => {
  const before = await counts(A.orgId)
  const g = await gen({ kind: 'csv' })
  const none = await customer('A', 'none')
  assert.equal(errCode(await upload('A', none.cid, g)), 'CONSENT_REQUIRED')
  const wrong = await customer('A', 'wrong_purpose')
  assert.equal(errCode(await upload('A', wrong.cid, g)), 'CONSENT_REQUIRED')
  assert.equal((await upload('A', '00000000-0000-4000-8000-000000000000', g)).statusCode, 404)
  assert.deepEqual(await counts(A.orgId), before)
})

test('consent: revoked before upload is refused; revoked after upload blocks reading', async () => {
  const c1 = await customer()
  await json('A', 'POST', `/consents/${c1.consentId}/revoke`, {})
  assert.equal(errCode(await upload('A', c1.cid, await gen({ kind: 'csv' }))), 'CONSENT_REQUIRED')
  const c2 = await customer()
  const id = (await upload('A', c2.cid, await gen({ kind: 'csv' }))).json().data.statementId
  await json('A', 'POST', `/consents/${c2.consentId}/revoke`, {})
  assert.equal(errCode(await get('A', id)), 'CONSENT_REQUIRED')
})

test('consent revoked while the job is queued: the job deletes the statement and leaves a deletion record', async () => {
  const { cid, consentId } = await customer()
  const id = (await upload('A', cid, await gen({ kind: 'csv' }))).json().data.statementId
  await json('A', 'POST', `/consents/${consentId}/revoke`, {})
  await drain()
  const left = await platformPool().query(`SELECT (SELECT count(*) FROM b2b.statements WHERE id = $1)::int AS s, (SELECT count(*) FROM b2b.statement_blobs WHERE statement_id = $1)::int AS b, (SELECT count(*) FROM b2b.statement_transactions WHERE statement_id = $1)::int AS t`, [id])
  assert.deepEqual(left.rows[0], { s: 0, b: 0, t: 0 })
  const del = (await platformPool().query(`SELECT reason FROM b2b.statement_deletions WHERE statement_id = $1`, [id])).rows
  assert.equal(del.length, 1)
  assert.equal(del[0].reason, 'consent_revoked')
})

test('consent revocation deletes processed statements through the deletion request, with a deletion record', async () => {
  const { cid, consentId } = await customer()
  const id = (await upload('A', cid, await gen({ kind: 'csv' }))).json().data.statementId
  await drain()
  assert.equal((await get('A', id)).json().data.status, 'parsed')
  const rv = (await json('A', 'POST', `/consents/${consentId}/revoke`, {})).json().data
  const done = await withTenant(A.ctx(), c => processDeletionRequest(c, A.ctx(), rv.deletion.requestId))
  assert.equal((done!.counts as Record<string, number>).statements, 1)
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statements WHERE id = $1`, [id])).rows[0].n, 0)
  const del = (await platformPool().query(`SELECT reason, rows_deleted FROM b2b.statement_deletions WHERE statement_id = $1`, [id])).rows[0]
  assert.equal(del.reason, 'consent_revoked')
  assert.equal(del.rows_deleted, 12)
})

test('tenant isolation (API): another organisation cannot read or upload for a statement or customer', async () => {
  const { cid } = await customer()
  const id = (await upload('A', cid, await gen({ kind: 'csv' }))).json().data.statementId
  assert.equal(errCode(await get('B', id)), 'STATEMENT_NOT_FOUND')
  assert.equal(errCode(await upload('B', cid, await gen({ kind: 'csv' }))), 'CUSTOMER_NOT_FOUND')
})

test('tenant isolation (API): sandbox and production are separate worlds', async () => {
  const P = await createTestOrg('StmtProd', { status: 'active', production: true })
  const sys = { type: 'system', id: 'test-suite' } as const
  for (const env of ['sandbox', 'production'] as const) {
    await setRateLimitPolicy(P.orgId, env, { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  }
  const sb = (await createApiKey(P.ctx('sandbox'), { name: 's', scopes: [...SCOPES] }, sys)).apiKey
  const pr = (await createApiKey(P.ctx('production'), { name: 'p', scopes: [...SCOPES] }, sys)).apiKey
  const call = (key: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
    app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })
  const cid = (await call(sb, 'POST', '/customers', {})).json().data.id
  await call(sb, 'POST', `/customers/${cid}/consents`, { purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital' })
  const g = await gen({ kind: 'csv' })
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
  const up = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${sb}`, 'content-type': contentType }, payload: body })
  assert.equal(up.statusCode, 202, up.body)
  const id = up.json().data.statementId
  assert.equal((await call(sb, 'GET', `/statements/${id}`)).statusCode, 200)
  assert.equal((await call(pr, 'GET', `/statements/${id}`)).json().error.code, 'STATEMENT_NOT_FOUND')
  const prod = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${pr}`, 'content-type': contentType }, payload: body })
  assert.equal(prod.json().error.code, 'CUSTOMER_NOT_FOUND')
})

test('tenant isolation (database): every new table is invisible to another tenant, to no tenant, and to the wrong environment', async () => {
  const { cid } = await customer()
  await upload('A', cid, await gen({ kind: 'csv' }))
  await drain()
  const tables = ['statements', 'statement_blobs', 'statement_transactions', 'statement_settings', 'statement_deletions']
  await setStatementSettings(A.orgId, 'sandbox', { retentionDays: 30 }, { operator: 'test-suite' })
  await platformPool().query(`INSERT INTO b2b.statement_deletions (org_id, environment, statement_id, customer_id, reason, rows_deleted, blobs_deleted, bytes_deleted) VALUES ($1, 'sandbox', gen_random_uuid(), gen_random_uuid(), 'retention', 1, 1, 1)`, [A.orgId])
  for (const t of tables) {
    const own = await rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.${t}`)
    assert.ok(own.rows[0].n > 0, `${t}: the owner sees its rows`)
    assert.equal((await rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.${t} WHERE org_id = $1`, [A.orgId])).rows[0].n, 0, `${t}: other org`)
    assert.equal((await rawTenantQuery({ orgId: A.orgId, environment: 'production' }, `SELECT count(*)::int AS n FROM b2b.${t}`)).rows[0].n, 0, `${t}: other environment`)
    assert.equal((await rawTenantQuery({}, `SELECT count(*)::int AS n FROM b2b.${t}`)).rows[0].n, 0, `${t}: no tenant set fails closed`)
  }
  await assert.rejects(rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' }, `INSERT INTO b2b.statement_deletions (org_id, environment, statement_id, customer_id, reason, rows_deleted, blobs_deleted, bytes_deleted) VALUES ($1, 'sandbox', gen_random_uuid(), gen_random_uuid(), 'retention', 1, 1, 1)`, [A.orgId]), /row-level security/)
  assert.equal((await rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' }, `UPDATE b2b.statements SET status = 'failed' WHERE org_id = $1`, [A.orgId])).rowCount, 0)
  assert.equal((await rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' }, `DELETE FROM b2b.statement_blobs WHERE org_id = $1`, [A.orgId])).rowCount, 0)
})

test('the tenant role cannot alter what is not meant to change: settings are operator-only, deletion records are insert-only', async () => {
  await assert.rejects(rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `UPDATE b2b.statement_settings SET retention_days = 365`), /permission denied/)
  await assert.rejects(rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `UPDATE b2b.statement_deletions SET reason = 'retention'`), /permission denied/)
  await assert.rejects(rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `DELETE FROM b2b.statement_deletions`), /permission denied/)
  await assert.rejects(rawTenantQuery({ orgId: A.orgId, environment: 'sandbox' }, `UPDATE b2b.statements SET dek_enc = 'x'`), /permission denied/)
})

// ---- refused uploads store nothing -----------------------------------------------------------------

test('upload checks: type by content, declared type mismatch, empty, wrong field, JSON body, and nothing stored', async () => {
  const { cid } = await customer()
  const before = await counts(A.orgId)
  const pdf = await gen({ kind: 'pdf' })
  const csv = await gen({ kind: 'csv' })
  assert.equal(errCode(await upload('A', cid, { ...csv, bytes: randomBytes(2000), filename: 'x.csv' })), 'UNSUPPORTED_FILE_TYPE')
  assert.equal(errCode(await upload('A', cid, { ...csv, bytes: Buffer.from('MZ\x90\x00 not a statement'), filename: 'x.pdf', contentType: 'application/pdf' })), 'UNSUPPORTED_FILE_TYPE')
  assert.equal(errCode(await upload('A', cid, { ...pdf, filename: 'statement.csv', contentType: 'text/csv' })), 'FILE_TYPE_MISMATCH')
  assert.equal(errCode(await upload('A', cid, { ...csv, filename: 'statement.pdf', contentType: 'application/pdf' })), 'FILE_TYPE_MISMATCH')
  assert.equal(errCode(await upload('A', cid, { ...csv, bytes: Buffer.alloc(0) })), 'INVALID_MULTIPART')
  const noFile = multipartBody({ fields: { password: 'x' } })
  assert.equal(errCode(await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${keys.A}`, 'content-type': noFile.contentType }, payload: noFile.body })), 'INVALID_MULTIPART')
  const asJson = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${keys.A}`, 'content-type': 'application/json' }, payload: '{"file":"x"}' })
  assert.equal(errCode(asJson), 'UNSUPPORTED_MEDIA_TYPE')
  assert.deepEqual(await counts(A.orgId), before)
})

test('multipart is accepted only where a route asks for it: JSON routes refuse it with 415', async () => {
  const m = multipartBody({ fields: { externalRef: 'x' } })
  const r = await app.inject({ method: 'POST', url: '/v1/customers', headers: { authorization: `Bearer ${keys.A}`, 'content-type': m.contentType }, payload: m.body })
  assert.equal(r.statusCode, 415)
  assert.equal(errCode(r), 'UNSUPPORTED_MEDIA_TYPE')
  const anon = await app.inject({ method: 'POST', url: `/v1/customers/${(await customer()).cid}/statements`, headers: { 'content-type': m.contentType }, payload: m.body })
  assert.equal(errCode(anon), 'MISSING_CREDENTIALS')
})

test('size limit: a file over the limit is refused with 413 and nothing is stored', async () => {
  const { cid } = await customer()
  const before = await counts(A.orgId)
  const big = await gen({ kind: 'csv', rows: 400 })
  assert.ok(big.bytes.length > 20_000)
  process.env.STATEMENT_MAX_FILE_MB = '0.01'
  resetB2BConfigForTests()
  try {
    const r = await upload('A', cid, big)
    assert.equal(r.statusCode, 413)
    assert.equal(errCode(r), 'FILE_TOO_LARGE')
  } finally {
    delete process.env.STATEMENT_MAX_FILE_MB
    resetB2BConfigForTests()
  }
  assert.deepEqual(await counts(A.orgId), before)
})

test('page limit: a PDF with too many pages is refused with 422 TOO_MANY_PAGES and nothing is stored', async () => {
  const { cid } = await customer()
  const before = await counts(A.orgId)
  const g = await gen({ kind: 'pdf', rows: 40, rowsPerPage: 5 })
  process.env.STATEMENT_MAX_PAGES = '3'
  resetB2BConfigForTests()
  try {
    const r = await upload('A', cid, g)
    assert.equal(r.statusCode, 422)
    assert.equal(errCode(r), 'TOO_MANY_PAGES')
  } finally {
    delete process.env.STATEMENT_MAX_PAGES
    resetB2BConfigForTests()
  }
  assert.deepEqual(await counts(A.orgId), before)
})

test('virus scan: a flagged file is refused and nothing is stored; an unreachable scanner fails closed', async () => {
  const { cid } = await customer()
  const before = await counts(A.orgId)
  const marker = 'SCANNER-TEST-MARKER-not-a-virus'
  const markerScanner: VirusScanner = { name: 'marker', scan: async d => ({ clean: !d.includes(marker) }) }
  setScannerForTests(markerScanner)
  try {
    const tainted = { ...(await gen({ kind: 'csv' })) }
    tainted.bytes = Buffer.concat([tainted.bytes, Buffer.from(`\r\n# ${marker}\r\n`)])
    const r = await upload('A', cid, tainted)
    assert.equal(r.statusCode, 422)
    assert.equal(errCode(r), 'FILE_REJECTED_BY_SCANNER')
    assert.equal((await upload('A', cid, await gen({ kind: 'csv' }))).statusCode, 202, 'a clean file passes the same scanner')
    setScannerForTests({ name: 'down', scan: async () => { throw new Error('connection refused') } })
    const down = await upload('A', cid, await gen({ kind: 'csv' }))
    assert.equal(down.statusCode, 503)
    assert.equal(errCode(down), 'VIRUS_SCANNER_UNAVAILABLE')
  } finally {
    setScannerForTests(null)
  }
  assert.equal((await counts(A.orgId)).statements, before.statements + 1, 'only the clean upload was stored')
})

test('virus scan: the ClamAV (clamd INSTREAM) client speaks the protocol against a fake daemon', async () => {
  const seen: Buffer[] = []
  const serve = (reply: string): Promise<{ server: Server; port: number }> => new Promise(resolve => {
    const server = createServer(sock => {
      let buf = Buffer.alloc(0)
      sock.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d])
        if (buf.subarray(-4).equals(Buffer.alloc(4)) && buf.includes('zINSTREAM\0')) { seen.push(buf); sock.end(reply + '\0') }
      })
    }).listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }))
  })
  const data = Buffer.from('hello statement bytes')
  for (const [reply, expected] of [['stream: OK', true], ['stream: Test.Signature FOUND', false]] as const) {
    const { server, port } = await serve(reply)
    try { assert.equal((await new ClamdScanner('127.0.0.1', port, 5000).scan(data)).clean, expected) } finally { server.close() }
  }
  const first = seen[0]
  assert.ok(first.subarray(0, 10).equals(Buffer.from('zINSTREAM\0')), 'command')
  assert.equal(first.readUInt32BE(10), data.length, 'chunk length is big-endian')
  assert.ok(first.subarray(14, 14 + data.length).equals(data))
  const { server, port } = await serve('stream: ERROR')
  try { await assert.rejects(new ClamdScanner('127.0.0.1', port, 5000).scan(data)) } finally { server.close() }
  await assert.rejects(new ClamdScanner('127.0.0.1', 1, 1000).scan(data), 'nothing listening: unavailable')
})

// ---- passwords -----------------------------------------------------------------------------------

test('password PDF: correct password accepted; wrong or missing refused with 422; nothing stored on refusal', async () => {
  const { cid } = await customer()
  const g = await gen({ kind: 'encrypted_pdf', password: PASSWORD, layout: 'zenith' })
  const before = await counts(A.orgId)
  const missing = await upload('A', cid, g, { password: null })
  assert.equal(missing.statusCode, 422)
  assert.equal(errCode(missing), 'PASSWORD_REQUIRED')
  const wrong = await upload('A', cid, g, { password: 'Wrong-Password-1' })
  assert.equal(wrong.statusCode, 422)
  assert.equal(errCode(wrong), 'PASSWORD_INCORRECT')
  assert.deepEqual(await counts(A.orgId), before)
  const ok = await upload('A', cid, g)
  assert.equal(ok.statusCode, 202, ok.body)
  await drain()
  const s = (await get('A', ok.json().data.statementId)).json().data
  assert.equal(s.passwordProtected, true)
  assert.equal(s.status, 'parsed')
  assert.equal(s.qualityReport.rowsParsed, 12)
})

test('password: never in the database, the audit log, error bodies, responses or the logs', async () => {
  const lines: string[] = []
  const { buildApp } = await import('../app.js')
  const logged = await buildApp({ jwtSecret: TEST_JWT_SECRET, logStream: { write: m => { lines.push(m) } } })
  try {
    const { cid } = await customer()
    const g = await gen({ kind: 'encrypted_pdf', password: PASSWORD, layout: 'saffron' })
    const bodies: string[] = []
    for (const pw of [PASSWORD, 'Wrong-Password-1', null]) {
      const r = await upload('A', cid, g, { password: pw, app: logged })
      bodies.push(r.body)
    }
    await drain()
    for (const b of bodies) assert.ok(!b.includes(PASSWORD), 'responses and errors never echo the password')
    const stored = await everythingStored(A.orgId)
    assertAbsent(stored, [PASSWORD, g.expected.accountNumber], 'database')
    assert.ok(!lines.join('').includes(PASSWORD), 'logs')
    assert.ok(!lines.join('').includes(g.expected.accountNumber), 'logs')
    assert.ok(lines.length > 0, 'the log capture works')
    assert.ok(!stored.byteas.some(b => b.includes(Buffer.from(PASSWORD))), 'blobs')
  } finally {
    await logged.close()
  }
})

// ---- encryption at rest and what is (not) stored ---------------------------------------------------

test('nothing sensitive is stored in the clear: no narration, account number, file name or file bytes', async () => {
  const { cid } = await customer()
  const g = await gen({ kind: 'csv', layout: 'deccan', rows: 15 })
  const pdf = await gen({ kind: 'pdf', layout: 'konkan', rows: 15 })
  for (const f of [g, pdf]) assert.equal((await upload('A', cid, f)).statusCode, 202)
  await drain()
  const stored = await everythingStored(A.orgId)
  const needles = [...g.expected.rows.slice(0, 8).map(r => r.narration), ...pdf.expected.rows.slice(0, 8).map(r => r.narration), g.expected.accountNumber, g.filename, pdf.filename, 'Test Customer']
  assertAbsent(stored, needles, 'database')
  for (const f of [g, pdf]) {
    const probe = f.bytes.subarray(40, 120)
    assert.ok(!stored.byteas.some(b => b.includes(probe)), `${f.filename}: no plaintext in blobs`)
  }
  const row = (await platformPool().query(`SELECT narration_enc FROM b2b.statement_transactions WHERE org_id = $1 LIMIT 1`, [A.orgId])).rows[0]
  assert.match(row.narration_enc, /^v1\./)
  const h = (await platformPool().query(`SELECT file_hash, account_ref_hash FROM b2b.statements WHERE org_id = $1 AND source_format = 'csv' ORDER BY created_at DESC LIMIT 1`, [A.orgId])).rows[0]
  assert.notEqual(h.file_hash, createHash('sha256').update(g.bytes).digest('hex'))
  assert.ok(!String(h.account_ref_hash).includes(g.expected.accountNumber))
})

test('audit: uploads, processing and reads are audited with counters only', async () => {
  const { cid } = await customer()
  const g = await gen({ kind: 'csv' })
  const id = (await upload('A', cid, g)).json().data.statementId
  await drain()
  await get('A', id)
  const rows = (await platformPool().query(`SELECT action, metadata::text AS m FROM b2b.audit_events WHERE org_id = $1 AND resource_id = $2 ORDER BY seq`, [A.orgId, id])).rows
  const actions = rows.map(r => r.action)
  for (const a of ['statement.received', 'statement.processed']) assert.ok(actions.includes(a), a)
  for (const r of rows) {
    assert.ok(!r.m.includes(g.expected.accountNumber) && !r.m.includes(g.filename) && !r.m.includes(g.expected.rows[0].narration))
  }
})

test('key rotation: the per-statement data key moves to the new field key and the statement is still readable', async () => {
  const { cid } = await customer()
  const id = (await upload('A', cid, await gen({ kind: 'csv' }))).json().data.statementId
  await drain()
  const original = { ...process.env }
  const k2 = randomBytes(32).toString('hex')
  try {
    process.env.B2B_DATA_KEYS = `${original.B2B_DATA_KEYS},k2:${k2}`
    process.env.B2B_DATA_ACTIVE_KEY = 'k2'
    resetB2BConfigForTests()
    await initKeyProvider()
    const r = await reencryptAll({ operator: 'test-suite', orgIds: [A.orgId, B.orgId] })
    assert.equal(r.target, 'k2')
    const row = (await platformPool().query(`SELECT dek_enc FROM b2b.statements WHERE id = $1`, [id])).rows[0]
    assert.match(row.dek_enc, /^v1\.k2\./, 're-wrapped under the new key')
    const bytes = await withTenant(A.ctx(), async c => getBlob(c, A.ctx(), id, unwrapDataKey(row.dek_enc, A.ctx(), id), 'original', 0))
    assert.ok(bytes && bytes.length > 100, 'the original decrypts after the rotation')
    assert.equal((await get('A', id)).statusCode, 200)
  } finally {
    process.env.B2B_DATA_KEYS = original.B2B_DATA_KEYS
    process.env.B2B_DATA_ACTIVE_KEY = original.B2B_DATA_ACTIVE_KEY
    resetB2BConfigForTests()
    await initKeyProvider()
  }
})

test('the encrypted-column registry covers every new encrypted column', () => {
  const names = ENCRYPTED_COLUMNS.map(c => `${c.table}.${c.column}`)
  for (const n of ['statements.dek_enc', 'statement_transactions.narration_enc', 'statement_transactions.reference_enc']) assert.ok(names.includes(n), n)
})

// ---- retention, erasure, idempotency, signing ------------------------------------------------------

test('retention: an expired statement is deleted with its blobs and rows, leaving a deletion record; unexpired ones stay', async () => {
  const { cid } = await customer()
  const old = (await upload('A', cid, await gen({ kind: 'csv' }))).json().data.statementId
  const fresh = (await upload('A', cid, await gen({ kind: 'csv' }))).json().data.statementId
  await drain()
  await platformPool().query(`UPDATE b2b.statements SET retention_until = NOW() - interval '1 hour' WHERE id = $1`, [old])
  const r = await withTenant(A.ctx(), c => applyRetention(c, A.ctx()))
  assert.equal(r.statementsDeleted, 1)
  assert.equal(errCode(await get('A', old)), 'STATEMENT_NOT_FOUND')
  assert.equal((await get('A', fresh)).statusCode, 200)
  const left = (await platformPool().query(`SELECT (SELECT count(*) FROM b2b.statement_blobs WHERE statement_id = $1)::int AS b, (SELECT count(*) FROM b2b.statement_transactions WHERE statement_id = $1)::int AS t`, [old])).rows[0]
  assert.deepEqual(left, { b: 0, t: 0 })
  const del = (await platformPool().query(`SELECT reason, rows_deleted, blobs_deleted FROM b2b.statement_deletions WHERE statement_id = $1`, [old])).rows
  assert.equal(del.length, 1)
  assert.equal(del[0].reason, 'retention')
  assert.equal(del[0].rows_deleted, 12)
  assert.ok(del[0].blobs_deleted >= 1)
  assert.ok((await platformPool().query(`SELECT 1 FROM b2b.audit_events WHERE org_id = $1 AND action = 'statement.deleted' AND resource_id = $2`, [A.orgId, old])).rowCount)
  await platformPool().query(`UPDATE b2b.statements SET retention_until = NOW() - interval '1 minute' WHERE id = $1`, [fresh])
  assert.ok((await sweepRetention()).statementsDeleted >= 1)
  assert.equal(errCode(await get('A', fresh)), 'STATEMENT_NOT_FOUND')
})

test('retention: the organisation setting (operator-set) controls how long a statement is kept', async () => {
  await setStatementSettings(B.orgId, 'sandbox', { retentionDays: 7 }, { operator: 'test-suite' })
  const { cid } = await customer('B')
  const id = (await upload('B', cid, await gen({ kind: 'csv' }))).json().data.statementId
  const days = (new Date((await get('B', id)).json().data.retentionUntil).getTime() - Date.now()) / 86_400_000
  assert.ok(days > 6.9 && days <= 7, `7 days, got ${days}`)
  await assert.rejects(setStatementSettings(B.orgId, 'sandbox', { retentionDays: 0 }, { operator: 'test-suite' }))
  await assert.rejects(setStatementSettings(B.orgId, 'sandbox', { retentionDays: 7 }, { operator: '' }), /Operator/i)
  await setStatementSettings(B.orgId, 'sandbox', { retentionDays: 30 }, { operator: 'test-suite' })
})

test('customer erasure: statements, blobs and rows go, the erasure verification passes, a deletion record remains', async () => {
  const { cid } = await customer()
  const ids: string[] = []
  for (const k of ['csv', 'xlsx'] as const) ids.push((await upload('A', cid, await gen({ kind: k }))).json().data.statementId)
  await drain()
  const res = await json('A', 'POST', `/customers/${cid}/erasure`, { reason: 'data_principal_request' })
  assert.equal(res.statusCode, 200, res.body)
  const cert = res.json().data
  assert.equal(cert.verification.passed, true)
  assert.equal(cert.actions.statementsDeleted, 2)
  assert.ok(cert.verification.checks.some((c: { check: string; remaining: number }) => c.check === 'statements' && c.remaining === 0))
  for (const id of ids) {
    const r = (await platformPool().query(`SELECT (SELECT count(*) FROM b2b.statements WHERE id = $1)::int AS s, (SELECT count(*) FROM b2b.statement_blobs WHERE statement_id = $1)::int AS b, (SELECT count(*) FROM b2b.statement_transactions WHERE statement_id = $1)::int AS t, (SELECT reason FROM b2b.statement_deletions WHERE statement_id = $1) AS reason`, [id])).rows[0]
    assert.deepEqual(r, { s: 0, b: 0, t: 0, reason: 'customer_erasure' })
  }
})

test('idempotency: a retried upload with the same key replays the same statement; the same key with another file is refused', async () => {
  const { cid } = await customer()
  const g = await gen({ kind: 'csv' })
  const key = `stmt-${randomBytes(6).toString('hex')}`
  const before = await counts(A.orgId)
  const first = await upload('A', cid, g, { idem: key })
  assert.equal(first.statusCode, 202)
  const again = await upload('A', cid, g, { idem: key })
  assert.equal(again.statusCode, 202)
  assert.equal(again.headers['idempotent-replayed'], 'true')
  assert.equal(again.json().data.statementId, first.json().data.statementId)
  assert.equal((await counts(A.orgId)).statements, before.statements + 1, 'exactly one statement')
  const other = await upload('A', cid, await gen({ kind: 'csv', layout: 'zenith' }), { idem: key })
  assert.equal(errCode(other), 'IDEMPOTENCY_KEY_REUSED')
})

test('request signing works with multipart bodies: the signature covers the exact bytes', async () => {
  const sys = { type: 'system', id: 'test-suite' } as const
  const k = await createApiKey(A.ctx(), { name: 'signed', scopes: [...SCOPES], signingRequired: true }, sys)
  const { cid } = await customer()
  const g = await gen({ kind: 'csv' })
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
  const path = `/v1/customers/${cid}/statements`
  const sign = (b: Buffer) => {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const nonce = randomBytes(12).toString('hex')
    return { 'x-assetmap-timestamp': timestamp, 'x-assetmap-nonce': nonce, 'x-assetmap-signature': signRequest(k.signingSecret!, { timestamp, nonce, method: 'POST', pathWithQuery: path, body: b }) }
  }
  const send = (payload: Buffer, headers: Record<string, string>) => app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${k.apiKey}`, 'content-type': contentType, ...headers }, payload })
  assert.equal(errCode(await send(body, {})), 'SIGNATURE_REQUIRED')
  assert.equal((await send(body, sign(body))).statusCode, 202)
  const tampered = Buffer.concat([body.subarray(0, body.length - 40), Buffer.from('X'), body.subarray(body.length - 39)])
  assert.equal(errCode(await send(tampered, sign(body))), 'SIGNATURE_INVALID')
})

test('statement endpoints are in the OpenAPI document as multipart (upload) and JSON (read)', async () => {
  const doc = (await app.inject({ method: 'GET', url: '/v1/openapi.json' })).json()
  const up = doc.paths['/customers/{customerId}/statements']?.post ?? doc.paths['/v1/customers/{customerId}/statements']?.post
  assert.ok(up, 'upload operation documented')
  assert.equal(up.operationId, 'uploadStatement')
  assert.ok(up.requestBody.content['multipart/form-data'].schema.properties.file)
  assert.ok(up.responses['202'])
  const rd = doc.paths['/statements/{statementId}']?.get ?? doc.paths['/v1/statements/{statementId}']?.get
  assert.equal(rd.operationId, 'getStatement')
})
