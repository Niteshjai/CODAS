// Phase 3 end to end through the real app: pseudonymous customers, consent records and
// enforcement, data push and minimisation, revocation -> deletion, receipts, tenant isolation.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, rawTenantQuery, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { createApiKey } from '../auth/apiKeys.js'
import { withTenant, type TenantContext } from '../tenancy/context.js'
import { processDeletionRequest, processExpiredConsents, setDeletionDispatcher } from '../consent/deletion.js'
import { fetchAndIngest, mockAccountAggregatorSource } from '../ingest/sources.js'
import { getConsent } from '../consent/consents.js'
import { ApiError } from '../http/errors.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'

const app: FastifyInstance = await testApp()
let A: TestOrg
let B: TestOrg
let P: TestOrg
const actor = { type: 'system' as const, id: 'test-suite' }
const ALL = ['assets:read', 'consent:write', 'data:write'] as const
const keys: Record<string, string> = {}
const dispatched: { ctx: TenantContext; id: string }[] = []

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('CustA')
  B = await createTestOrg('CustB')
  P = await createTestOrg('CustP', { status: 'active', production: true })
  for (const [name, org, env] of [['A', A, 'sandbox'], ['B', B, 'sandbox'], ['Pprod', P, 'production'], ['Psand', P, 'sandbox']] as const) {
    keys[name] = (await createApiKey(org.ctx(env), { name: `k-${name}`, scopes: [...ALL] }, actor)).apiKey
  }
  keys.readOnly = (await createApiKey(A.ctx(), { name: 'ro', scopes: ['assets:read'] }, actor)).apiKey
  // This file makes far more calls per minute than the sandbox default allows
  const roomy = { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }
  for (const [org, env] of [[A, 'sandbox'], [B, 'sandbox'], [P, 'sandbox'], [P, 'production']] as const) {
    await setRateLimitPolicy(org.orgId, env, roomy, { operator: 'test-suite' })
  }
  setDeletionDispatcher(async (ctx, id) => { dispatched.push({ ctx, id }) })
})
after(() => setDeletionDispatcher(null))

type Res = Awaited<ReturnType<FastifyInstance['inject']>>
const call = (key: string, method: 'GET' | 'POST', url: string, payload?: unknown): Promise<Res> =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${keys[key]}`, ...(payload ? { 'content-type': 'application/json' } : {}) }, payload: payload ? JSON.stringify(payload) : undefined })
const errCode = (r: Res) => r.json().error?.code
const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString()

async function newCustomer(key = 'A'): Promise<string> {
  const r = await call(key, 'POST', '/customers', {})
  assert.equal(r.statusCode, 201, r.body)
  return r.json().data.id
}
async function consent(key: string, customerId: string, body: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const r = await call(key, 'POST', `/customers/${customerId}/consents`, {
    purpose: 'credit_assessment', dataScopes: ['accounts', 'investments', 'transactions'],
    grantedAt: iso(-1), expiresAt: iso(180), collectedBy: 'account_aggregator', ...body,
  })
  assert.equal(r.statusCode, 201, r.body)
  return r.json().data
}
const ACCOUNT_NO = '50100234567890'
const NARRATION = 'NEFT SALARY FROM ACME TECHNOLOGIES PVT LTD REF 99887766'
const samplePush = (consentId: string) => ({
  consentId, source: 'account_aggregator',
  accounts: [
    { type: 'savings', institution: 'HDFC Bank', accountRef: ACCOUNT_NO, holding: 'single', nominee: 'registered', currentValue: '1,25,000.50',
      transactions: { items: [
        { date: '01/04/2026', amount: '85,000', type: 'CR', narration: NARRATION },
        { date: '05-Apr-2026', amount: 12500, type: 'DR', narration: 'ACH D- HOME LOAN EMI 4455' },
        { date: '2026-04-12', amount: '-450', narration: 'UPI/9876543210/SWIGGY' },
        { date: '31/02/2026', amount: 10, type: 'DR' },
        { date: '2026-04-13', amount: 'ten', type: 'DR' },
      ] } },
    { type: 'mutual_fund', institution: 'CAMS', accountRef: 'FOLIO-778899', currentValue: 250000, details: { units: '1,234.5', holderEmail: 'x' } },
    { type: 'health_insurance', institution: 'Star Health', accountRef: 'POL123', currentValue: 0 },
  ],
})

// ---- customers -----------------------------------------------------------------------------

test('customers are pseudonymous: an institution reference is hashed, and personal identifiers are refused', async () => {
  const ref = `CRM-${randomBytes(4).toString('hex')}`
  const first = await call('A', 'POST', '/customers', { externalRef: ref })
  assert.equal(first.statusCode, 201)
  const again = await call('A', 'POST', '/customers', { externalRef: ref })
  assert.equal(again.statusCode, 200)
  assert.equal(again.json().data.id, first.json().data.id)
  assert.equal(again.json().data.created, false)
  const stored = await withTenant(A.ctx(), c => c.query(`SELECT * FROM b2b.end_customers WHERE id = $1`, [first.json().data.id]))
  assert.ok(!JSON.stringify(stored.rows[0]).includes(ref), 'the reference itself is not stored')

  for (const pii of ['ABCDE1234F', '2345 6789 0123', '9876543210', 'someone@example.com', ACCOUNT_NO]) {
    const r = await call('A', 'POST', '/customers', { externalRef: pii })
    assert.equal(r.statusCode, 400, pii)
    assert.ok(['PERSONAL_IDENTIFIER_NOT_ALLOWED', 'VALIDATION_ERROR'].includes(errCode(r)), pii)
    assert.ok(!r.body.includes(pii), 'the value is never echoed back')
  }
})

test('customer and consent management needs consent:write; data push needs data:write', async () => {
  assert.equal(errCode(await call('readOnly', 'POST', '/customers', {})), 'INSUFFICIENT_SCOPE')
  const k = (await createApiKey(A.ctx(), { name: 'cw', scopes: ['consent:write'] }, actor)).apiKey
  keys.consentOnly = k
  const id = await newCustomer()
  const c = await consent('A', id)
  assert.equal(errCode(await call('consentOnly', 'POST', `/customers/${id}/data`, samplePush(c.id))), 'INSUFFICIENT_SCOPE')
})

// ---- consent records -----------------------------------------------------------------------

test('consent input is validated: dates, duration, enums and personal data in references', async () => {
  const id = await newCustomer()
  const bad: [Record<string, unknown>, string][] = [
    [{ grantedAt: iso(2) }, 'VALIDATION_ERROR'],
    [{ expiresAt: iso(-1) }, 'VALIDATION_ERROR'],
    [{ grantedAt: iso(-10), expiresAt: iso(-5) }, 'VALIDATION_ERROR'],
    [{ expiresAt: iso(4000) }, 'VALIDATION_ERROR'],
    [{ grantedAt: '2026-04-01 10:00' }, 'VALIDATION_ERROR'],
    [{ dataScopes: [] }, 'VALIDATION_ERROR'],
    [{ dataScopes: ['everything'] }, 'VALIDATION_ERROR'],
    [{ purpose: 'marketing' }, 'VALIDATION_ERROR'],
    [{ evidenceRef: 'signed by ABCDE1234F' }, 'PERSONAL_IDENTIFIER_NOT_ALLOWED'],
  ]
  for (const [override, expected] of bad) {
    const r = await call('A', 'POST', `/customers/${id}/consents`, {
      purpose: 'credit_assessment', dataScopes: ['accounts'], grantedAt: iso(-1), expiresAt: iso(30), collectedBy: 'institution_digital', ...override,
    })
    assert.equal(r.statusCode, 400, JSON.stringify(override))
    assert.equal(errCode(r), expected, JSON.stringify(override))
  }
  const artifactId = `aa-${randomBytes(6).toString('hex')}`
  const c = await consent('A', id, { artifactId, evidenceRef: 'EVID-2026-ABC' })
  assert.equal(c.status, 'active')
  assert.deepEqual(c.dataScopes, ['accounts', 'investments', 'transactions'])
  assert.equal(c.links.receiptPdf, `/v1/consents/${c.id}/receipt`)
  const dup = await call('A', 'POST', `/customers/${id}/consents`, {
    purpose: 'wealth_advisory', dataScopes: ['accounts'], grantedAt: iso(-1), expiresAt: iso(30), collectedBy: 'account_aggregator', artifactId,
  })
  assert.equal(dup.statusCode, 409)
  assert.equal(errCode(dup), 'CONSENT_ARTIFACT_EXISTS')
  const list = await call('A', 'GET', `/customers/${id}/consents`)
  assert.equal(list.json().data.length, 1)
})

test('consent records cannot be edited, deleted or un-revoked, even with direct SQL as b2b_app', async () => {
  const id = await newCustomer()
  const c = await consent('A', id)
  await assert.rejects(withTenant(A.ctx(), cl => cl.query(`UPDATE b2b.consent_records SET purpose = 'estate_planning' WHERE id = $1`, [c.id])), /permission denied/)
  await assert.rejects(withTenant(A.ctx(), cl => cl.query(`UPDATE b2b.consent_records SET expires_at = NOW() + interval '10 years' WHERE id = $1`, [c.id])), /permission denied/)
  await assert.rejects(withTenant(A.ctx(), cl => cl.query(`DELETE FROM b2b.consent_records WHERE id = $1`, [c.id])), /permission denied/)
  assert.equal((await call('A', 'POST', `/consents/${c.id}/revoke`, { reason: 'customer_request' })).statusCode, 200)
  await assert.rejects(withTenant(A.ctx(), cl => cl.query(`UPDATE b2b.consent_records SET revoked_at = NULL, revocation_reason = NULL WHERE id = $1`, [c.id])), /stays revoked/)
  const again = await call('A', 'POST', `/consents/${c.id}/revoke`, {})
  assert.equal(again.json().data.alreadyRevoked, true)
  assert.equal(again.json().data.deletion, null)
})

// ---- enforcement and minimisation ----------------------------------------------------------

test('reads need a valid consent for the stated purpose: CONSENT_REQUIRED / CONSENT_EXPIRED with clear bodies', async () => {
  const id = await newCustomer()
  const assets = (q: string) => call('A', 'GET', `/customers/${id}/assets?${q}`)

  let r = await assets('purpose=credit_assessment')
  assert.equal(r.statusCode, 403)
  assert.equal(errCode(r), 'CONSENT_REQUIRED')
  assert.equal(r.json().error.details.reason, 'no_consent')
  assert.deepEqual(r.json().error.details.requiredScopes, ['accounts', 'investments', 'insurance', 'liabilities', 'property'])
  assert.ok(r.json().error.requestId)

  assert.equal((await assets('')).statusCode, 400, 'purpose is required')

  await consent('A', id, { purpose: 'wealth_advisory', dataScopes: ['transactions'] })
  r = await assets('purpose=credit_assessment')
  assert.equal(r.json().error.details.reason, 'no_consent', 'a consent for another purpose does not count')
  r = await assets('purpose=wealth_advisory')
  assert.equal(errCode(r), 'CONSENT_REQUIRED')
  assert.equal(r.json().error.details.reason, 'scope_not_covered')

  // An expired consent (inserted directly: the API only accepts future expiries)
  const expired = (await withTenant(A.ctx(), cl => cl.query(`
    INSERT INTO b2b.consent_records (org_id, environment, customer_id, purpose, data_scopes, granted_at, expires_at, collected_by)
    VALUES ($1, 'sandbox', $2, 'estate_planning', ARRAY['property'], NOW() - interval '30 days', NOW() - interval '1 day', 'institution_assisted')
    RETURNING id`, [A.orgId, id]))).rows[0].id
  r = await assets('purpose=estate_planning')
  assert.equal(r.statusCode, 403)
  assert.equal(errCode(r), 'CONSENT_EXPIRED')
  assert.equal(r.json().error.details.consentId, expired)
  assert.ok(r.json().error.details.expiredAt)
  const shown = await call('A', 'GET', `/consents/${expired}`)
  assert.equal(shown.json().data.status, 'expired')
})

test('pushed data is stored only inside the consent; responses carry only consented scopes', async () => {
  const id = await newCustomer()
  const c = await consent('A', id)          // accounts, investments, transactions (no insurance)
  const r = await call('A', 'POST', `/customers/${id}/data`, samplePush(c.id))
  assert.equal(r.statusCode, 201, r.body)
  const s = r.json().data
  assert.deepEqual(s.accounts, { received: 3, stored: 2, rejected: 1 })
  assert.deepEqual(s.transactions, { received: 5, stored: 3, duplicates: 0, rejected: 2 })
  assert.deepEqual(s.storedScopes, ['accounts', 'investments', 'transactions'])
  const codes = s.rejections.map((x: { path: string; code: string }) => `${x.path}:${x.code}`)
  assert.ok(codes.includes('accounts[2]:OUT_OF_CONSENT_SCOPE'), codes.join())
  assert.ok(codes.includes('accounts[0].transactions.items[3]:INVALID_DATE'))
  assert.ok(codes.includes('accounts[0].transactions.items[4]:INVALID_AMOUNT'))
  assert.ok(codes.includes('accounts[1].details:UNKNOWN_DETAIL_IGNORED'))
  assert.ok(!r.body.includes(ACCOUNT_NO) && !r.body.includes('"ten"'), 'rejections never echo values')

  // Nothing identifying is stored: no account number, no narration, no ignored detail
  const stored = await withTenant(A.ctx(), async cl => JSON.stringify([
    (await cl.query(`SELECT * FROM b2b.customer_accounts WHERE customer_id = $1`, [id])).rows,
    (await cl.query(`SELECT * FROM b2b.customer_transactions WHERE customer_id = $1`, [id])).rows,
    (await cl.query(`SELECT * FROM b2b.ingest_batches WHERE customer_id = $1`, [id])).rows,
  ]))
  for (const secret of [ACCOUNT_NO, 'ACME', 'SALARY', 'SWIGGY', '9876543210', 'holderEmail']) assert.ok(!stored.includes(secret), secret)
  assert.ok(stored.includes('XX7890'))
  const cats = (await withTenant(A.ctx(), cl => cl.query(`SELECT category, direction, amount::float AS amount FROM b2b.customer_transactions WHERE customer_id = $1 ORDER BY booked_on`, [id]))).rows
  assert.deepEqual(cats, [
    { category: 'salary', direction: 'credit', amount: 85000 },
    { category: 'emi', direction: 'debit', amount: 12500 },
    { category: 'food', direction: 'debit', amount: 450 },
  ])

  // Re-pushing the same data stores no duplicates and updates the holding
  const again = await call('A', 'POST', `/customers/${id}/data`, samplePush(c.id))
  assert.deepEqual(again.json().data.transactions, { received: 5, stored: 0, duplicates: 3, rejected: 2 })
  assert.equal(again.json().data.accounts.stored, 2)

  // A consent for wealth advice covering investments only: the response omits the rest
  await consent('A', id, { purpose: 'wealth_advisory', dataScopes: ['investments'] })
  const w = await call('A', 'GET', `/customers/${id}/assets?purpose=wealth_advisory`)
  assert.equal(w.statusCode, 200, w.body)
  assert.deepEqual(w.json().data.scopes, { included: ['investments'], omitted: ['accounts', 'insurance', 'liabilities', 'property'] })
  assert.deepEqual(w.json().data.holdings.map((h: { type: string }) => h.type), ['mutual_fund'])
  assert.equal(w.json().data.holdings[0].details.units, 1234.5)

  const full = await call('A', 'GET', `/customers/${id}/assets?purpose=credit_assessment&consentId=${c.id}`)
  assert.deepEqual(full.json().data.holdings.map((h: { type: string }) => h.type).sort(), ['mutual_fund', 'savings'])
  const savings = full.json().data.holdings.find((h: { type: string }) => h.type === 'savings')
  assert.deepEqual(savings.value, { amount: 125000.5, currency: 'INR', source: 'reported', asOf: savings.value.asOf })
  assert.equal(savings.maskedRef, 'XX7890')

  // Every read is audited with the consent and key
  const audit = (await withTenant(A.ctx(), cl => cl.query(
    `SELECT consent_id, api_key_id, metadata FROM b2b.audit_events WHERE action = 'data.accessed' AND resource_id = $1 ORDER BY seq`, [id]))).rows
  assert.equal(audit.length, 2)
  assert.ok(audit.every(a => a.consent_id && a.api_key_id))
  assert.deepEqual(audit[0].metadata.scopes, ['investments'])
})

test('a push needs this customer\'s valid consent; other formats are refused', async () => {
  const id = await newCustomer()
  const other = await newCustomer()
  const otherConsent = await consent('A', other)
  let r = await call('A', 'POST', `/customers/${id}/data`, samplePush(otherConsent.id))
  assert.equal(r.statusCode, 403)
  assert.equal(errCode(r), 'CONSENT_REQUIRED')
  r = await call('A', 'POST', `/customers/${id}/data`, samplePush('00000000-0000-4000-8000-000000000000'))
  assert.equal(errCode(r), 'CONSENT_REQUIRED')

  const c = await consent('A', id)
  r = await call('A', 'POST', `/customers/${id}/data`, { ...samplePush(c.id), format: 'rebit_fi' })
  assert.equal(r.statusCode, 422)
  assert.equal(errCode(r), 'FORMAT_NOT_SUPPORTED')

  await call('A', 'POST', `/consents/${c.id}/revoke`, {})
  r = await call('A', 'POST', `/customers/${id}/data`, samplePush(c.id))
  assert.equal(errCode(r), 'CONSENT_REQUIRED')
  assert.equal(r.json().error.details.reason, 'revoked')
})

// ---- revocation and deletion ---------------------------------------------------------------

test('revocation stops access on the next request and deletes data no other consent covers', async () => {
  const id = await newCustomer()
  const credit = await consent('A', id)                                                   // accounts, investments, transactions
  const wealth = await consent('A', id, { purpose: 'wealth_advisory', dataScopes: ['investments'] })
  assert.equal((await call('A', 'POST', `/customers/${id}/data`, samplePush(credit.id))).statusCode, 201)
  assert.equal((await call('A', 'GET', `/customers/${id}/assets?purpose=credit_assessment`)).statusCode, 200)

  dispatched.length = 0
  const rv = await call('A', 'POST', `/consents/${credit.id}/revoke`, { reason: 'customer_request' })
  assert.equal(rv.statusCode, 200)
  assert.equal(rv.json().data.status, 'revoked')
  assert.equal(rv.json().data.deletion.status, 'queued')
  assert.deepEqual(dispatched.map(d => d.id), [rv.json().data.deletion.requestId], 'queued after the commit')

  const denied = await call('A', 'GET', `/customers/${id}/assets?purpose=credit_assessment`)
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.json().error.details.reason, 'revoked')

  const result = await withTenant(A.ctx(), cl => processDeletionRequest(cl, A.ctx(), rv.json().data.deletion.requestId))
  assert.deepEqual(result!.deletedScopes, ['accounts', 'insurance', 'liabilities', 'property', 'transactions', 'statements'])
  assert.deepEqual(result!.counts, { accounts: 1, transactions: 3, assessments: 0, estateReports: 0, anonymised: 0, statements: 0, statementSets: 0 })
  assert.equal(await withTenant(A.ctx(), cl => processDeletionRequest(cl, A.ctx(), rv.json().data.deletion.requestId)), null, 'idempotent')

  // Investments are still covered by the wealth consent and remain
  const left = await call('A', 'GET', `/customers/${id}/assets?purpose=wealth_advisory&consentId=${wealth.id}`)
  assert.deepEqual(left.json().data.holdings.map((h: { type: string }) => h.type), ['mutual_fund'])
  const txns = await withTenant(A.ctx(), cl => cl.query(`SELECT count(*)::int AS n FROM b2b.customer_transactions WHERE customer_id = $1`, [id]))
  assert.equal(txns.rows[0].n, 0)
  const ev = await withTenant(A.ctx(), cl => cl.query(`SELECT metadata FROM b2b.audit_events WHERE action = 'data.deleted' AND resource_id = $1`, [id]))
  assert.equal(ev.rows[0].metadata.accounts, 1)
})

test('expired consents are swept into deletion requests', async () => {
  const id = await newCustomer()
  const c = await consent('A', id, { dataScopes: ['accounts'] })
  await call('A', 'POST', `/customers/${id}/data`, { consentId: c.id, source: 'self_declared', accounts: [{ type: 'savings', institution: 'SBI', accountRef: 'SB-1', currentValue: 10 }] })
  // Simulate the passage of time: as the table owner, move the consent's validity into the past
  await rawAdmin(`UPDATE b2b.consent_records SET granted_at = NOW() - interval '20 days', expires_at = NOW() - interval '1 minute' WHERE id = $1`, [c.id])
  const ids = await withTenant(A.ctx(), cl => processExpiredConsents(cl, A.ctx()))
  const mine = (await withTenant(A.ctx(), cl => cl.query(`SELECT id FROM b2b.data_deletion_requests WHERE consent_id = $1`, [c.id]))).rows
  assert.equal(mine.length, 1)
  assert.ok(ids.includes(mine[0].id))
  assert.deepEqual(await withTenant(A.ctx(), cl => processExpiredConsents(cl, A.ctx())), [], 'processed once')
  const done = await withTenant(A.ctx(), cl => processDeletionRequest(cl, A.ctx(), mine[0].id))
  assert.equal(done!.counts.accounts, 1)
  const ev = await withTenant(A.ctx(), cl => cl.query(`SELECT count(*)::int AS n FROM b2b.audit_events WHERE action = 'consent.expired' AND consent_id = $1`, [c.id]))
  assert.equal(ev.rows[0].n, 1)
})

// ---- receipts ------------------------------------------------------------------------------

test('each consent has a downloadable receipt (PDF and JSON) whose hash changes when the consent does', async () => {
  const id = await newCustomer()
  const c = await consent('A', id, { evidenceRef: 'EVID-77' })
  const pdf = await call('A', 'GET', `/consents/${c.id}/receipt`)
  assert.equal(pdf.statusCode, 200)
  assert.equal(pdf.headers['content-type'], 'application/pdf')
  assert.match(String(pdf.headers['content-disposition']), /consent-receipt-.*\.pdf/)
  assert.ok(pdf.rawPayload.subarray(0, 8).toString('latin1').startsWith('%PDF-1.4'))
  assert.ok(pdf.rawPayload.toString('latin1').includes(c.id))

  const j1 = (await call('A', 'GET', `/consents/${c.id}/receipt?format=json`)).json().data
  const j2 = (await call('A', 'GET', `/consents/${c.id}/receipt?format=json`)).json().data
  assert.equal(j1.sha256, j2.sha256)
  assert.equal(j1.purpose.code, 'credit_assessment')
  assert.equal(j1.organisation.id, A.orgId)
  await call('A', 'POST', `/consents/${c.id}/revoke`, {})
  const j3 = (await call('A', 'GET', `/consents/${c.id}/receipt?format=json`)).json().data
  assert.equal(j3.status, 'revoked')
  assert.notEqual(j3.sha256, j1.sha256)
})

// ---- tenant isolation ----------------------------------------------------------------------

test('org B can never reach org A\'s customers, consents, receipts or data; nor can another environment', async () => {
  const id = await newCustomer('A')
  const c = await consent('A', id)
  await call('A', 'POST', `/customers/${id}/data`, samplePush(c.id))

  for (const [method, url, body] of [
    ['GET', `/customers/${id}`, undefined],
    ['GET', `/customers/${id}/consents`, undefined],
    ['POST', `/customers/${id}/consents`, { purpose: 'credit_assessment', dataScopes: ['accounts'], grantedAt: iso(-1), expiresAt: iso(30), collectedBy: 'account_aggregator' }],
    ['GET', `/customers/${id}/assets?purpose=credit_assessment`, undefined],
    ['POST', `/customers/${id}/data`, samplePush(c.id)],
  ] as const) {
    const r = await call('B', method, url, body)
    assert.equal(r.statusCode, 404, `${method} ${url}`)
    assert.equal(errCode(r), 'CUSTOMER_NOT_FOUND')
  }
  for (const url of [`/consents/${c.id}`, `/consents/${c.id}/receipt`]) {
    assert.equal(errCode(await call('B', 'GET', url)), 'CONSENT_NOT_FOUND', url)
  }
  assert.equal(errCode(await call('B', 'POST', `/consents/${c.id}/revoke`, {})), 'CONSENT_NOT_FOUND')
  assert.equal((await call('A', 'GET', `/consents/${c.id}`)).json().data.status, 'active', 'B could not revoke it')

  // B cannot use A's consent for its own customer
  const bCustomer = await newCustomer('B')
  assert.equal(errCode(await call('B', 'POST', `/customers/${bCustomer}/data`, samplePush(c.id))), 'CONSENT_REQUIRED')

  // Same org, other environment: P's production key does not see P's sandbox customers
  const sandboxCustomer = await newCustomer('Psand')
  assert.equal(errCode(await call('Pprod', 'GET', `/customers/${sandboxCustomer}`)), 'CUSTOMER_NOT_FOUND')

  // At the database: B's tenant setting sees none of A's rows in any Phase 3 table
  for (const table of ['end_customers', 'consent_records', 'ingest_batches', 'customer_accounts', 'customer_transactions', 'data_deletion_requests']) {
    const r = await rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.${table} WHERE org_id = $1`, [A.orgId])
    assert.equal(r.rows[0].n, 0, table)
    const none = await rawTenantQuery({}, `SELECT count(*)::int AS n FROM b2b.${table}`)
    assert.equal(none.rows[0].n, 0, `${table} without a tenant`)
  }
  // ...and cannot write a row into A's tenant, or link its consent to A's customer
  await assert.rejects(rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' },
    `INSERT INTO b2b.consent_records (org_id, environment, customer_id, purpose, data_scopes, granted_at, expires_at, collected_by)
     VALUES ($1, 'sandbox', $2, 'credit_assessment', ARRAY['accounts'], NOW(), NOW() + interval '1 day', 'account_aggregator')`, [A.orgId, id]),
  /row-level security/)
  await assert.rejects(rawTenantQuery({ orgId: B.orgId, environment: 'sandbox' },
    `INSERT INTO b2b.consent_records (org_id, environment, customer_id, purpose, data_scopes, granted_at, expires_at, collected_by)
     VALUES ($1, 'sandbox', $2, 'credit_assessment', ARRAY['accounts'], NOW(), NOW() + interval '1 day', 'account_aggregator')`, [B.orgId, id]),
  /foreign key/)
})

// ---- data sources --------------------------------------------------------------------------

test('the mock Account Aggregator source feeds the same pipeline, and only in sandbox', async () => {
  const id = await newCustomer()
  const c = await consent('A', id)
  const apiActor = { apiKeyId: '00000000-0000-4000-8000-000000000001' }
  const s = await withTenant(A.ctx(), async cl => fetchAndIngest(cl, mockAccountAggregatorSource,
    { ctx: A.ctx(), customerId: id, consent: await getConsent(cl, A.ctx(), c.id) }, apiActor))
  assert.deepEqual(s.accounts, { received: 2, stored: 2, rejected: 0 })
  assert.equal(s.transactions.stored, 18)

  const pid = await newCustomer('Pprod')
  const pc = await consent('Pprod', pid)
  await assert.rejects(withTenant(P.ctx('production'), async cl => fetchAndIngest(cl, mockAccountAggregatorSource,
    { ctx: P.ctx('production'), customerId: pid, consent: await getConsent(cl, P.ctx('production'), pc.id) }, apiActor)),
  (e: unknown) => e instanceof ApiError && e.code === 'MOCK_VENDOR_IN_PRODUCTION')
})

// Owner-role access for simulating time; RLS is forced, so set the tenant like any other query
async function rawAdmin(sql: string, params: unknown[]): Promise<void> {
  const { platformPool } = await import('../db/tenantPool.js')
  const client = await platformPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('app.org_id', $1, true), set_config('app.environment', 'sandbox', true)`, [A.orgId])
    await client.query(`ALTER TABLE b2b.consent_records DISABLE TRIGGER consent_records_guard`)
    await client.query(sql, params)
    await client.query(`ALTER TABLE b2b.consent_records ENABLE TRIGGER consent_records_guard`)
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}
