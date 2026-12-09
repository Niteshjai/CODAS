// The statement access matrix (ADR 0014, Phase 6): EVERY statement endpoint, /v1 and console, against the same set of
// attacks: no credentials, another organisation (404, not 403), another environment (404), no consent, a revoked and an
// expired consent, the wrong API scope or console permission; and, for retention, that a deleted statement leaves nothing
// behind in ANY table that references it (discovered from the schema, so a table added later is covered or the test fails).
// The documented-operation contract test (src/v1/contract.test.ts) is unchanged; this file adds the access checks.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { multipartBody } from '../testing/multipart.js'
import { useClassifier } from '../testing/statementClassifier.js'
import { createApiKey } from '../auth/apiKeys.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { withPlatformTenant, tenantContext, withTenant } from '../tenancy/context.js'
import { inviteMember, listMembers, type OrgRole } from '../tenancy/organizations.js'
import { platformPool } from '../db/tenantPool.js'
import { redis } from '../db/redis.js'
import { runNextJob } from '../packs/jobs.js'
import { resetBreakers } from '../reliability/circuitBreaker.js'
import { generateStatement } from '../sandbox/statementFiles.js'
import { salariedPersona } from '../sandbox/statementPersonas.js'
import { issueInvite } from '../console/accounts.js'
import { totpAt } from '../console/totp.js'
import { MemoryMailer, setMailerForTests } from '../console/mailer.js'
import { SESSION_COOKIE } from '../console/sessions.js'
import { setDeletionDispatcher } from '../consent/deletion.js'
import { applyRetention } from '../privacy/retention.js'
import { recordSignalReview, applyStatementOverride } from './review/service.js'

const app: FastifyInstance = await testApp()
const mail = new MemoryMailer()
setMailerForTests(mail)
after(() => { setMailerForTests(null); setDeletionDispatcher(null); resetBreakers() })
const log = { info: () => {}, warn: () => {}, error: () => {} }
const PASSWORD = 'correct horse battery staple'
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()
const sys = { type: 'system', id: 'test-suite' } as const
const salaried = salariedPersona()
const UNKNOWN = '00000000-0000-4000-8000-000000000000'

let A: TestOrg, B: TestOrg
const keys: Record<string, string> = {}
interface Member { orgId: string; memberId: string; role: OrgRole; secret: string; cookie: string; csrf: string }
const mem: Record<string, Member> = {}

type CallOpts = { as?: Member; body?: unknown; env?: 'sandbox' | 'production'; raw?: Buffer; contentType?: string }
function cons(method: string, url: string, o: CallOpts = {}) {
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
  const setup = (await cons('POST', '/invites/totp-setup', { body: { token } })).json().data
  const r = await cons('POST', '/invites/accept', { body: { token, password: PASSWORD, code: totpAt(setup.secret, Date.now() / 1000) } })
  assert.equal(r.statusCode, 200, r.body)
  return { orgId, memberId, role, secret: setup.secret, cookie: r.cookies.find(x => x.name === SESSION_COOKIE)!.value, csrf: r.json().data.csrfToken }
}
const addMember = async (org: TestOrg, role: OrgRole) => enrol(org.orgId, await inviteMember(org.orgId, { email: `${role}-${randomBytes(4).toString('hex')}@example.test`, role }, sys), role)


/** Simulate the passage of time as the table owner (consent records are immutable to the application and its guard trigger). */
async function expireConsent(orgId: string, consentId: string): Promise<void> {
  const client = await platformPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('app.org_id', $1, true), set_config('app.environment', 'sandbox', true)`, [orgId])
    await client.query(`ALTER TABLE b2b.consent_records DISABLE TRIGGER consent_records_guard`)
    await client.query(`UPDATE b2b.consent_records SET granted_at = NOW() - interval '10 days', expires_at = NOW() - interval '1 day' WHERE id = $1`, [consentId])
    await client.query(`ALTER TABLE b2b.consent_records ENABLE TRIGGER consent_records_guard`)
    await client.query('COMMIT')
  } catch (err) { await client.query('ROLLBACK'); throw err } finally { client.release() }
}
async function stepUp(m: Member) {
  await withPlatformTenant(tenantContext(m.orgId, 'sandbox'), c => c.query(`UPDATE b2b.org_members SET totp_last_step = NULL WHERE id = $1`, [m.memberId]))
  const r = await cons('POST', '/session/step-up', { as: m, body: { code: totpAt(m.secret, Date.now() / 1000) } })
  assert.equal(r.statusCode, 200, r.body)
}

before(async () => {
  await requireEnforcedRls()
  const stale = await redis.keys('b2b:console:login:*')
  if (stale.length) await redis.del(...stale)
  A = await createTestOrg('MatrixA', { status: 'active', production: true })
  B = await createTestOrg('MatrixB')
  for (const [o, env] of [[A, 'sandbox'], [A, 'production'], [B, 'sandbox']] as const) {
    await setRateLimitPolicy(o.orgId, env, { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  }
  const all = ['assets:read', 'cashflow:read', 'score:read', 'estate:read', 'consent:write', 'data:write', 'webhooks:manage', 'audit:read', 'statements:read', 'statements:write'] as const
  keys.A = (await createApiKey(A.ctx(), { name: 'a', scopes: [...all] }, sys)).apiKey
  keys.Aread = (await createApiKey(A.ctx(), { name: 'r', scopes: ['statements:read'] }, sys)).apiKey
  keys.Awrite = (await createApiKey(A.ctx(), { name: 'w', scopes: ['statements:write'] }, sys)).apiKey
  keys.Apr = (await createApiKey(A.ctx('production'), { name: 'p', scopes: [...all] }, sys)).apiKey
  keys.B = (await createApiKey(B.ctx(), { name: 'b', scopes: [...all] }, sys)).apiKey
  mem.owner = await enrol(A.orgId, (await listMembers(A.orgId)).find(x => x.role === 'owner')!.id, 'owner')
  for (const role of ['analyst', 'developer', 'auditor'] as const) mem[role] = await addMember(A, role)
  mem.ownerB = await enrol(B.orgId, (await listMembers(B.orgId)).find(x => x.role === 'owner')!.id, 'owner')
  setDeletionDispatcher(async () => {})
  useClassifier(salaried)
})

const v1 = (k: string | null, method: 'GET' | 'POST', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { ...(k ? { authorization: `Bearer ${keys[k]}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })
const drain = async () => { while (await runNextJob('t', log)) { /* every ready job */ } }
async function newCustomer(k = 'A', consent = true) {
  const cid = (await v1(k, 'POST', '/customers', {})).json().data.id as string
  if (!consent) return { cid, consentId: '' }
  const r = await v1(k, 'POST', `/customers/${cid}/consents`, { purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital' })
  assert.equal(r.statusCode, 201, r.body)
  return { cid, consentId: r.json().data.id as string }
}
async function uploadFor(k: string, cid: string, kind: 'csv' | 'pdf', seed: string) {
  const g = await generateStatement({ seed, layout: 'zenith', kind, script: salaried.script })
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
  return app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${keys[k]}`, 'content-type': contentType }, payload: body })
}

interface Fixture { id: string; id2: string; cid: string; consentId: string; setId: string; signalKey: string; debitRowId: string }
/** A customer with two analysed statements (the first a PDF with page images), a set, a signal, and the transaction ids to override. */
async function fixture(k = 'A', org: TestOrg = A): Promise<Fixture> {
  const { cid, consentId } = await newCustomer(k)
  const a = await uploadFor(k, cid, 'pdf', 'mx1'); assert.equal(a.statusCode, 202, a.body)
  const b = await uploadFor(k, cid, 'csv', 'mx2'); assert.equal(b.statusCode, 202, b.body)
  await drain()
  const id = a.json().data.statementId as string
  const id2 = b.json().data.statementId as string
  const set = await v1(k, 'POST', `/customers/${cid}/statement-sets`, { statement_ids: [id, id2] })
  assert.equal(set.statusCode, 202, set.body)
  await drain()
  const signalKey = randomBytes(16).toString('hex')
  await platformPool().query(`INSERT INTO b2b.statement_signals (org_id, environment, statement_id, signal_key, detector, signal_code, severity) VALUES ($1, 'sandbox', $2, $3, 'date_order', 'DATE_ORDER_VIOLATION', 'low')`, [org.orgId, id, signalKey])
  const row = (await platformPool().query(`SELECT id FROM b2b.statement_transactions WHERE statement_id = $1 AND debit_paise IS NOT NULL ORDER BY page_no, row_no LIMIT 1`, [id])).rows[0]
  return { id, id2, cid, consentId, setId: set.json().data.statementSetId as string, signalKey, debitRowId: row.id as string }
}

// ---- the /v1 matrix ----------------------------------------------------------------------------------------------

interface V1Case { op: string; scope: 'statements:read' | 'statements:write'; send: (k: string | null, f: Fixture, o?: { cid?: string }) => Promise<{ statusCode: number; json: () => any; body: string }> }
const V1: V1Case[] = [
  { op: 'uploadStatement', scope: 'statements:write', send: (k, f, o) => k ? uploadFor(k, o?.cid ?? f.cid, 'csv', 'mx-up') : app.inject({ method: 'POST', url: `/v1/customers/${f.cid}/statements` }) },
  { op: 'getStatement', scope: 'statements:read', send: (k, f) => v1(k, 'GET', `/statements/${f.id}`) },
  { op: 'getStatementAnalysis', scope: 'statements:read', send: (k, f) => v1(k, 'GET', `/statements/${f.id}/analysis`) },
  { op: 'getStatementIntegrity', scope: 'statements:read', send: (k, f) => v1(k, 'GET', `/statements/${f.id}/integrity`) },
  { op: 'getStatementReport', scope: 'statements:read', send: (k, f) => v1(k, 'GET', `/statements/${f.id}/report?format=json`) },
  { op: 'listStatementTransactions', scope: 'statements:read', send: (k, f) => v1(k, 'GET', `/statements/${f.id}/transactions`) },
  { op: 'createStatementSet', scope: 'statements:write', send: (k, f, o) => v1(k, 'POST', `/customers/${o?.cid ?? f.cid}/statement-sets`, { statement_ids: [f.id, f.id2] }) },
  { op: 'getStatementSet', scope: 'statements:read', send: (k, f) => v1(k, 'GET', `/statement-sets/${f.setId}`) },
]
const code = (r: { json: () => any }) => { try { return r.json()?.error?.code as string | undefined } catch { return undefined } }

let F: Fixture
test('inventory: the matrix lists exactly the documented statement operations of /v1', async () => {
  const spec = (await app.inject({ method: 'GET', url: '/v1/openapi.json' })).json()
  const documented: string[] = []
  for (const [path, item] of Object.entries<any>(spec.paths)) for (const op of Object.values<any>(item)) if (op?.tags?.includes('Statements') && /statement/i.test(path)) documented.push(op.operationId)
  assert.deepEqual([...documented].sort(), V1.map(c => c.op).sort(), 'a new statement operation needs a row in this matrix (and in src/v1/contract.test.ts)')
  F = await fixture()
})

test('/v1: no credentials is 401 and the wrong scope is 403 on every operation', async () => {
  for (const c of V1) {
    assert.equal((await c.send(null, F)).statusCode, 401, `${c.op}: no key`)
    const wrong = c.scope === 'statements:read' ? 'Awrite' : 'Aread'
    const r = await c.send(wrong, F)
    assert.equal(r.statusCode, 403, `${c.op}: ${wrong} -> ${r.statusCode}`)
  }
})

test('/v1: another organisation gets 404 (not 403, and nothing about the resource) on every operation', async () => {
  for (const c of V1) {
    const r = await c.send('B', F)
    assert.equal(r.statusCode, 404, `${c.op}: org B -> ${r.statusCode} ${r.body.slice(0, 120)}`)
    assert.ok(!r.body.includes(F.id), `${c.op}: the 404 does not echo the id`)
  }
})

test('/v1: the other environment of the same organisation gets 404 on every operation', async () => {
  for (const c of V1) {
    const r = await c.send('Apr', F)
    assert.equal(r.statusCode, 404, `${c.op}: production key on a sandbox resource -> ${r.statusCode}`)
  }
})

test('/v1: unknown ids are 404', async () => {
  const ghost: Fixture = { ...F, id: UNKNOWN, id2: '00000000-0000-4000-8000-000000000001', cid: UNKNOWN, setId: UNKNOWN }
  for (const c of V1) assert.equal((await c.send('A', ghost)).statusCode, 404, c.op)
})

test('/v1: a customer without a statement consent is refused (403) on upload and on sets, and nothing is stored', async () => {
  const { cid } = await newCustomer('A', false)
  const before = (await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statements WHERE customer_id = $1`, [cid])).rows[0].n
  for (const c of V1.filter(x => x.op === 'uploadStatement' || x.op === 'createStatementSet')) {
    const r = await c.send('A', F, { cid })
    assert.ok(r.statusCode === 403 || r.statusCode === 422, `${c.op}: ${r.statusCode}`)
    if (r.statusCode === 403) assert.match(code(r) ?? '', /CONSENT/, c.op)
  }
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statements WHERE customer_id = $1`, [cid])).rows[0].n, before)
  // a consent for another purpose does not count
  await v1('A', 'POST', `/customers/${cid}/consents`, { purpose: 'credit_assessment', dataScopes: ['accounts'], grantedAt: iso(-1), expiresAt: iso(30), collectedBy: 'institution_digital' })
  assert.equal((await uploadFor('A', cid, 'csv', 'mx-wrong-purpose')).statusCode, 403)
})

for (const how of ['revoked', 'expired'] as const) {
  test(`/v1: ${how === 'revoked' ? 'a revoked' : 'an expired'} consent stops every operation (403 or 404, never data)`, async () => {
    const f = await fixture()
    if (how === 'revoked') assert.equal((await v1('A', 'POST', `/consents/${f.consentId}/revoke`, {})).statusCode, 200)
    else await expireConsent(A.orgId, f.consentId)
    for (const c of V1) {
      const r = await c.send('A', f)
      assert.ok(r.statusCode === 403 || r.statusCode === 404, `${c.op} after ${how}: ${r.statusCode}`)
      assert.ok(!/"(analysis|integrity|transactions|rows)"/.test(r.body) && !r.body.includes('salary'), `${c.op}: no data in the refusal`)
    }
  })
}

// ---- the console matrix ------------------------------------------------------------------------------------------

type Role = 'owner' | 'developer' | 'analyst' | 'auditor'
interface ConCase { route: string; need: 'view' | 'upload' | 'review' | 'none'; send: (m: Member | null, f: Fixture, o?: { env?: 'sandbox' | 'production'; cid?: string }) => ReturnType<typeof cons> }
const png = (f: Fixture) => `/statements/${f.id}/pages/1/image`
const CONSOLE: ConCase[] = [
  { route: 'GET /statements', need: 'view', send: (m, f, o) => cons('GET', `/statements?customerId=${f.cid}`, { as: m ?? undefined, env: o?.env ?? 'sandbox' }) },
  { route: 'GET /statements/categories', need: 'view', send: (m, _f, o) => cons('GET', '/statements/categories', { as: m ?? undefined, env: o?.env ?? 'sandbox' }) },
  { route: 'GET /statements/review-stats', need: 'view', send: (m, _f, o) => cons('GET', '/statements/review-stats', { as: m ?? undefined, env: o?.env ?? 'sandbox' }) },
  { route: 'GET /statements/:id', need: 'view', send: (m, f, o) => cons('GET', `/statements/${f.id}`, { as: m ?? undefined, env: o?.env ?? 'sandbox' }) },
  { route: 'GET /statements/:id/rows', need: 'view', send: (m, f, o) => cons('GET', `/statements/${f.id}/rows?pageNo=1`, { as: m ?? undefined, env: o?.env ?? 'sandbox' }) },
  { route: 'GET /statements/:id/pages/:pageNo/image', need: 'review', send: (m, f, o) => cons('GET', png(f), { as: m ?? undefined, env: o?.env ?? 'sandbox' }) },
  { route: 'POST /statements/:id/signals/:signalKey/reviews', need: 'review', send: (m, f, o) => cons('POST', `/statements/${f.id}/signals/${f.signalKey}/reviews`, { as: m ?? undefined, env: o?.env ?? 'sandbox', body: { outcome: 'reviewed_benign' } }) },
  { route: 'POST /statements/:id/overrides', need: 'review', send: (m, f, o) => cons('POST', `/statements/${f.id}/overrides`, { as: m ?? undefined, env: o?.env ?? 'sandbox', body: { transactionId: f.debitRowId, kind: 'own_transfer' } }) },
  { route: 'POST /customers/:customerId/statements', need: 'upload', send: async (m, f, o) => {
    const g = await generateStatement({ seed: 'mx-console', layout: 'zenith', kind: 'csv', script: salaried.script })
    const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
    return cons('POST', `/customers/${o?.cid ?? f.cid}/statements`, { as: m ?? undefined, env: o?.env ?? 'sandbox', raw: body, contentType })
  } },
]
const ROLE_CAN: Record<Role, ConCase['need'][]> = { owner: ['view', 'upload', 'review'], developer: ['view', 'upload'], analyst: ['view'], auditor: [] }

test('console inventory: the matrix lists every route of src/console/routes/statements.ts', () => {
  const src = readFileSync(new URL('../console/routes/statements.ts', import.meta.url), 'utf8')
  const routes = [...src.matchAll(/app\.(get|post)\(\s*'([^']+)'/g)].map(m => `${m[1].toUpperCase()} ${m[2]}`)
  assert.deepEqual(routes.sort(), CONSOLE.map(c => c.route).sort(), 'a new console statement route needs a row in this matrix')
})

test('console: no session is 401 on every route', async () => {
  for (const c of CONSOLE) assert.equal((await c.send(null, F)).statusCode, 401, c.route)
})

test('console: every role gets exactly the permissions it has (view, upload, review); a refusal is 403 and an allowed call works', async () => {
  const f = await fixture()
  for (const c of CONSOLE) for (const role of ['auditor', 'analyst', 'developer', 'owner'] as const) {
    const r = await c.send(mem[role], f)
    if (ROLE_CAN[role].includes(c.need)) assert.ok(r.statusCode >= 200 && r.statusCode < 300, `${role} ${c.route}: ${r.statusCode} ${r.body.slice(0, 100)}`)
    else assert.equal(r.statusCode, 403, `${role} ${c.route}: ${r.statusCode}`)
  }
})

test('console: another organisation gets 404 on every statement-scoped route and an empty list', async () => {
  for (const c of CONSOLE) {
    if (/categories|review-stats/.test(c.route)) continue          // static taxonomy; the statistics are scoped by tenant and tested below
    const r = await c.send(mem.ownerB, F)
    if (c.route === 'GET /statements') { assert.equal(r.statusCode, 200); assert.equal(r.json().data.length, 0, 'lists nothing of another organisation'); continue }
    assert.equal(r.statusCode, 404, `${c.route}: ${r.statusCode} ${r.body.slice(0, 100)}`)
  }
  const stats = (await cons('GET', '/statements/review-stats', { as: mem.ownerB, env: 'sandbox' })).json().data
  assert.ok(!JSON.stringify(stats).includes('DATE_ORDER_VIOLATION'))
})

test('console: the other environment of the same organisation gets 404 (or an empty list) on every statement-scoped route', async () => {
  for (const c of CONSOLE) {
    if (/categories|review-stats/.test(c.route)) continue
    const r = await c.send(mem.owner, F, { env: 'production' })
    if (c.route === 'GET /statements') { assert.equal(r.statusCode, 200); assert.equal(r.json().data.length, 0); continue }
    // an override in production asks for a fresh authenticator code first; nothing is read or changed either way
    if (c.route === 'POST /statements/:id/overrides' && r.statusCode === 403) assert.equal(r.json().error.code, 'STEP_UP_REQUIRED')
    else assert.equal(r.statusCode, 404, `${c.route} in production on a sandbox statement: ${r.statusCode}`)
  }
  await stepUp(mem.owner)
  const after = await CONSOLE.find(c => c.route === 'POST /statements/:id/overrides')!.send(mem.owner, F, { env: 'production' })
  assert.equal(after.statusCode, 404, 'with a fresh step-up the production environment still has no such statement')
})

for (const how of ['revoked', 'expired'] as const) {
  test(`console: ${how === 'revoked' ? 'a revoked' : 'an expired'} consent stops every statement-scoped route (403 or 404)`, async () => {
    const f = await fixture()
    if (how === 'revoked') assert.equal((await v1('A', 'POST', `/consents/${f.consentId}/revoke`, {})).statusCode, 200)
    else await expireConsent(A.orgId, f.consentId)
    for (const c of CONSOLE) {
      if (/categories|review-stats|^GET \/statements$/.test(c.route)) continue
      const r = await c.send(mem.owner, f)
      assert.ok(r.statusCode === 403 || r.statusCode === 404, `${c.route} after ${how}: ${r.statusCode}`)
    }
  })
}

// ---- retention: nothing is left behind ----------------------------------------------------------------------------

test('retention deletes everything a statement owns (files, page images, rows, analyses, integrity, sets, signals, reviews, overrides) and leaves a deletion record', async () => {
  const f = await fixture()
  const ctx = A.ctx()
  const actor = { apiKeyId: null, memberId: mem.owner.memberId, requestId: 'r', sourceIp: null }
  await recordSignalReview(ctx, f.id, actor, { signalKey: f.signalKey, outcome: 'reviewed_benign', note: 'checked' })
  await applyStatementOverride(ctx, f.id, actor, { transactionId: f.debitRowId, kind: 'own_transfer' }, log)

  // Every b2b table with a statement_id column, found from the catalogue
  const tables = (await platformPool().query(`SELECT table_name FROM information_schema.columns WHERE table_schema = 'b2b' AND column_name = 'statement_id' AND table_name <> 'statement_deletions' ORDER BY 1`)).rows.map(r => r.table_name as string)
  assert.ok(['statement_blobs', 'statement_transactions', 'statement_analyses', 'statement_integrity', 'statement_set_members', 'statement_signals', 'statement_signal_reviews', 'statement_overrides'].every(t => tables.includes(t)), tables.join(','))
  const count = async (t: string) => (await platformPool().query(`SELECT count(*)::int AS n FROM b2b.${t} WHERE statement_id = $1`, [f.id])).rows[0].n as number
  const before: Record<string, number> = {}
  for (const t of tables) before[t] = await count(t)
  for (const t of ['statement_blobs', 'statement_transactions', 'statement_analyses', 'statement_integrity', 'statement_set_members', 'statement_signals', 'statement_signal_reviews', 'statement_overrides']) assert.ok(before[t] > 0, `${t} has rows before`)
  const kinds = (await platformPool().query(`SELECT DISTINCT kind FROM b2b.statement_blobs WHERE statement_id = $1 ORDER BY 1`, [f.id])).rows.map(r => r.kind)
  assert.deepEqual(kinds, ['extract', 'original', 'page_render'])
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_sets WHERE id = $1`, [f.setId])).rows[0].n, 1)

  await platformPool().query(`UPDATE b2b.statements SET retention_until = NOW() - interval '1 hour' WHERE id = $1`, [f.id])
  const swept = await withTenant(ctx, c => applyRetention(c, ctx))
  assert.ok(swept.statementsDeleted >= 1)

  for (const t of tables) assert.equal(await count(t), 0, `${t} is empty after retention`)
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statements WHERE id = $1`, [f.id])).rows[0].n, 0)
  assert.equal((await platformPool().query(`SELECT count(*)::int AS n FROM b2b.statement_sets WHERE id = $1`, [f.setId])).rows[0].n, 0, 'the set built from it goes too')
  const rec = (await platformPool().query(`SELECT reason, rows_deleted, blobs_deleted, sets_deleted FROM b2b.statement_deletions WHERE statement_id = $1`, [f.id])).rows
  assert.equal(rec.length, 1)
  assert.equal(rec[0].reason, 'retention')
  assert.equal(rec[0].rows_deleted, before.statement_transactions)
  assert.equal(rec[0].blobs_deleted, before.statement_blobs)
  assert.equal(rec[0].sets_deleted, 1)
  // the other statement of the customer is untouched; the deleted one answers 404 everywhere
  assert.equal((await v1('A', 'GET', `/statements/${f.id2}`)).statusCode, 200)
  for (const c of V1.filter(x => x.op.startsWith('getStatement') && x.op !== 'getStatementSet')) assert.equal((await c.send('A', f)).statusCode, 404, c.op)
  assert.equal((await cons('GET', png(f), { as: mem.owner, env: 'sandbox' })).statusCode, 404, 'page image')
  assert.equal((await cons('GET', `/statements/${f.id}`, { as: mem.owner, env: 'sandbox' })).statusCode, 404)
  assert.equal((await v1('A', 'GET', `/statement-sets/${f.setId}`)).statusCode, 404)
  // The deletion record holds ids and counts only
  const row = JSON.stringify((await platformPool().query(`SELECT * FROM b2b.statement_deletions WHERE statement_id = $1`, [f.id])).rows[0])
  assert.ok(!/salary|narration|PDF/i.test(row))
})
