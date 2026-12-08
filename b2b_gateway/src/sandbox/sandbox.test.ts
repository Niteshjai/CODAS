// Phase 4: synthetic personas, sandbox seeding on signup, sandbox-only endpoints, and the
// database-level guarantees that sandbox never reaches real vendors or AssetMap's own data.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, rawTenantQuery, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { createApiKey } from '../auth/apiKeys.js'
import { withTenant } from '../tenancy/context.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { platformPool } from '../db/tenantPool.js'
import { ApiError } from '../http/errors.js'
import { tenantRoleConfinedCheck } from '../health/tenancyChecks.js'
import { ItemRejected, parseAmount, parseDate, parseDirection } from '../ingest/normalise.js'
import { PERSONAS, generatePersona } from './personas.js'
import { DEMO_CUSTOMERS, listSandboxCustomers, seedSandbox } from './seed.js'
import { PURPOSES } from '../consent/vocabulary.js'
import { beginVendorCall } from './vendorGuard.js'

const app: FastifyInstance = await testApp()
const AS_OF = '2026-11-30'
const actor = { type: 'system' as const, id: 'test-suite' }
let S: TestOrg            // seeded at signup
let P: TestOrg            // active, production enabled
let sandboxKey = ''
let prodKey = ''
const REAL_VENDOR = `test_real_${randomBytes(3).toString('hex')}`

before(async () => {
  await requireEnforcedRls()
  S = await createTestOrg('Sandbox', { seedSandbox: true })
  P = await createTestOrg('SandboxProd', { status: 'active', production: true })
  const roomy = { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }
  await setRateLimitPolicy(S.orgId, 'sandbox', roomy, { operator: 'test-suite' })
  await setRateLimitPolicy(P.orgId, 'production', roomy, { operator: 'test-suite' })
  sandboxKey = (await createApiKey(S.ctx(), { name: 'sb', scopes: ['assets:read', 'consent:write', 'data:write'] }, actor)).apiKey
  prodKey = (await createApiKey(P.ctx('production'), { name: 'prod', scopes: ['assets:read', 'consent:write'] }, actor)).apiKey
  // A stand-in for a real (paid) vendor, registered the way a migration would
  await platformPool().query(`INSERT INTO b2b.vendors (name, is_mock, description) VALUES ($1, false, 'test real vendor')`, [REAL_VENDOR])
})

const call = (key: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })

// ---- generator -----------------------------------------------------------------------------

test('at least 12 personas covering the required customer types', () => {
  assert.ok(PERSONAS.length >= 12, `${PERSONAS.length} personas`)
  const ids = PERSONAS.map(p => p.id).join(' ')
  for (const kind of ['salaried', 'self_employed', 'retired', 'nri', 'owner', 'indebted', 'thin_file', 'farmer', 'reit', 'unclaimed', 'hni']) {
    assert.ok(ids.includes(kind), kind)
  }
  const all = PERSONAS.map(p => generatePersona(p.id, { asOf: AS_OF, consentId: 'c' }))
  const accounts = all.flatMap(g => g.payloads.flatMap(p => p.accounts))
  assert.ok(accounts.some(a => a.type === 'reit' && /SM REIT/.test(a.institution)), 'SM REIT units')
  assert.ok(accounts.some(a => a.type === 'land'), 'land')
  assert.ok(accounts.some(a => a.details?.accountStatus === 'dormant'), 'dormant / unclaimed')
  assert.ok(all.some(g => g.payloads.some(p => p.source === 'self_declared')), 'self-declared values')
  assert.ok(accounts.some(a => a.details?.overdueAmount), 'overdue debt')
})

test('generation is deterministic: same persona, seed and date give identical data', () => {
  for (const p of PERSONAS) {
    const a = JSON.stringify(generatePersona(p.id, { asOf: AS_OF, consentId: 'c' }))
    const b = JSON.stringify(generatePersona(p.id, { asOf: AS_OF, consentId: 'c' }))
    assert.equal(a, b, p.id)
    assert.notEqual(a, JSON.stringify(generatePersona(p.id, { asOf: AS_OF, consentId: 'c', seed: 'other' })), `${p.id} seed`)
  }
  assert.throws(() => generatePersona('nobody', { asOf: AS_OF, consentId: 'c' }))
})

test('statements come in messy bank formats, and only the planted bad rows are unreadable', () => {
  const formats = { dateFormats: new Set<string>(), amountStyles: new Set<string>(), typeStyles: new Set<string>() }
  for (const p of PERSONAS) {
    const g = generatePersona(p.id, { asOf: AS_OF, consentId: 'c' })
    let unreadable = 0
    for (const item of g.payloads.flatMap(pl => pl.accounts.flatMap(a => a.transactions?.items ?? []))) {
      formats.dateFormats.add(String(item.date).replace(/\d/g, '9').replace(/[A-Za-z]{3}/, 'Mon'))
      formats.amountStyles.add(typeof item.amount === 'number' ? 'number' : String(item.amount).replace(/\d/g, '9').replace(/9+/g, '9'))
      formats.typeStyles.add(item.type === undefined ? '(none)' : item.type)
      try {
        const amount = parseAmount(item.amount)
        parseDirection(item.type, amount.negative)
        parseDate(item.date)
        assert.ok(item.date <= AS_OF || !/^\d{4}-/.test(item.date), 'no future dates')
      } catch (e) {
        if (!(e instanceof ItemRejected)) throw e
        unreadable++
      }
    }
    assert.equal(unreadable, g.expected.unreadableRows, p.id)
  }
  assert.ok(formats.dateFormats.size >= 5, [...formats.dateFormats].join(' | '))
  for (const style of ['number', '9,9.9', 'Rs. 9,9.9', '(9,9.9)', '-9.9']) assert.ok([...formats.amountStyles].some(s => s.startsWith(style)), style)
  for (const t of ['CR', 'DR', 'Credit', 'Debit', 'C', 'D', '(none)']) assert.ok(formats.typeStyles.has(t), t)
  assert.ok([...formats.typeStyles].some(t => /^ [a-z]+ $/.test(t)), 'odd spacing and case')
})

// ---- seeding -------------------------------------------------------------------------------

test('a new organisation gets a seeded sandbox: every persona with consents and its data', async () => {
  const listed = await listSandboxCustomers(S.ctx())
  assert.equal(listed.length, PERSONAS.length + DEMO_CUSTOMERS.length)
  for (const p of listed.filter(x => !x.id.startsWith('demo_'))) {
    assert.ok(p.customerId, p.id)
    assert.equal(p.consents.filter(c => c.status === 'active').length, PURPOSES.length, `${p.id}: one consent per purpose`)
  }
  const ingest = await withTenant(S.ctx(), c => c.query(`
    SELECT count(*)::int AS batches, sum(accounts_stored)::int AS accounts, sum(txns_stored)::int AS txns, sum(items_rejected)::int AS rejected
      FROM b2b.ingest_batches`))
  assert.ok(ingest.rows[0].accounts > 60, `${ingest.rows[0].accounts} accounts`)
  assert.ok(ingest.rows[0].txns > 1500, `${ingest.rows[0].txns} transactions`)
  const audit = await withTenant(S.ctx(), c => c.query(`SELECT count(*)::int AS n FROM b2b.audit_events WHERE action = 'sandbox.seeded'`))
  assert.equal(audit.rows[0].n, 1)
  // Nothing was written to production
  const prod = await withTenant(S.ctx('production'), c => c.query(`SELECT count(*)::int AS n FROM b2b.end_customers`))
  assert.equal(prod.rows[0].n, 0)
})

test('seeded data matches the generator exactly: every readable row stored, the bad ones rejected', async () => {
  // Re-seed with a fixed date so the expectation is exact
  const r = await seedSandbox(S.orgId, { asOf: AS_OF })
  for (const c of r.customers.filter(x => x.ingested)) {
    const g = generatePersona(c.personaId, { asOf: AS_OF, consentId: 'c' })
    assert.equal(c.ingested!.accounts, g.expected.accounts, c.personaId)
    assert.equal(c.ingested!.transactions, g.expected.transactions - g.expected.unreadableRows, c.personaId)
    assert.equal(c.ingested!.rejected, g.expected.unreadableRows, c.personaId)
  }
})

test('reset is idempotent: same customers and consents, data replaced rather than duplicated', async () => {
  const before = await listSandboxCustomers(S.ctx())
  const counts = async () => (await withTenant(S.ctx(), c => c.query(`SELECT (SELECT count(*) FROM b2b.customer_accounts)::int AS a, (SELECT count(*) FROM b2b.customer_transactions)::int AS t`))).rows[0]
  await seedSandbox(S.orgId, { asOf: AS_OF })
  const c1 = await counts()
  await seedSandbox(S.orgId, { asOf: AS_OF })
  assert.deepEqual(await counts(), c1)
  const afterList = await listSandboxCustomers(S.ctx())
  assert.deepEqual(afterList.map(p => [p.id, p.customerId, p.consents.map(c => c.consentId).sort()]), before.map(p => [p.id, p.customerId, p.consents.map(c => c.consentId).sort()]))
})

// ---- endpoints -----------------------------------------------------------------------------

test('sandbox endpoints: personas list, consent-gated reads, the demo error paths, and reset', async () => {
  const res = await call(sandboxKey, 'GET', '/sandbox/personas')
  assert.equal(res.statusCode, 200)
  const personas = res.json().data as { id: string; customerId: string }[]
  const id = (p: string) => personas.find(x => x.id === p)!.customerId

  const debt = await call(sandboxKey, 'GET', `/customers/${id('heavily_indebted_mumbai')}/assets?purpose=credit_assessment`)
  assert.equal(debt.statusCode, 200)
  const types = debt.json().data.holdings.map((h: { type: string }) => h.type)
  assert.equal(types.filter((t: string) => t === 'personal_loan').length, 3)

  const farmer = await call(sandboxKey, 'GET', `/customers/${id('farmer_landowner_nashik')}/assets?purpose=estate_planning`)
  const land = farmer.json().data.holdings.filter((h: { type: string }) => h.type === 'land')
  assert.equal(land.length, 3)
  assert.ok(land.every((h: { value: { source: string } }) => h.value.source === 'self_declared'))

  const noConsent = await call(sandboxKey, 'GET', `/customers/${id('demo_no_consent')}/assets?purpose=credit_assessment`)
  assert.equal(noConsent.json().error.details.reason, 'no_consent')
  const revoked = await call(sandboxKey, 'GET', `/customers/${id('demo_consent_revoked')}/assets?purpose=credit_assessment`)
  assert.equal(revoked.json().error.details.reason, 'revoked')
  const expired = await call(sandboxKey, 'GET', `/customers/${id('demo_consent_expired')}/assets?purpose=credit_assessment`)
  assert.equal(expired.json().error.code, 'CONSENT_EXPIRED')

  const reset = await call(sandboxKey, 'POST', '/sandbox/reset', {})
  assert.equal(reset.statusCode, 200, reset.body)
  assert.equal(reset.json().data.customers.find((c: { personaId: string }) => c.personaId === 'heavily_indebted_mumbai').customerId, id('heavily_indebted_mumbai'))
  const again = await call(sandboxKey, 'POST', '/sandbox/reset', {})
  assert.equal(again.statusCode, 429)
  assert.equal(again.json().error.code, 'SANDBOX_RESET_THROTTLED')
})

test('sandbox endpoints do not exist for production keys', async () => {
  for (const [method, url] of [['GET', '/sandbox/personas'], ['POST', '/sandbox/reset']] as const) {
    const r = await call(prodKey, method, url, method === 'POST' ? {} : undefined)
    assert.equal(r.statusCode, 403, url)
    assert.equal(r.json().error.code, 'SANDBOX_ONLY')
  }
})

// ---- database-level guarantees -------------------------------------------------------------

test('vendor ledger: sandbox cannot call a real vendor and production cannot use a mock, even with raw SQL', async () => {
  try {
    await vendorLedgerChecks()
  } finally {
    // Cleaned up here, not in after(): the harness closes the pools in its own after()
    await platformPool().query(`DELETE FROM b2b.vendor_calls WHERE vendor = $1`, [REAL_VENDOR])
    await platformPool().query(`DELETE FROM b2b.vendors WHERE name = $1`, [REAL_VENDOR])
  }
})

async function vendorLedgerChecks(): Promise<void> {
  const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => (e instanceof ApiError ? e.code : (e as Error).message))
  assert.equal(await code(withTenant(S.ctx(), c => beginVendorCall(c, S.ctx(), 'mock_account_aggregator', 'fi.fetch'))), 'OK')
  assert.equal(await code(withTenant(S.ctx(), c => beginVendorCall(c, S.ctx(), REAL_VENDOR, 'fi.fetch'))), 'SANDBOX_VENDOR_BLOCKED')
  assert.equal(await code(withTenant(P.ctx('production'), c => beginVendorCall(c, P.ctx('production'), REAL_VENDOR, 'fi.fetch', { costPaise: 1500 }))), 'OK')
  assert.equal(await code(withTenant(P.ctx('production'), c => beginVendorCall(c, P.ctx('production'), 'synthetic_generator', 'sandbox.seed'))), 'MOCK_VENDOR_IN_PRODUCTION')
  // The refusal leaves the caller's transaction usable (savepoint)
  assert.equal(await withTenant(S.ctx(), async c => {
    await beginVendorCall(c, S.ctx(), REAL_VENDOR, 'x').catch(() => {})
    return (await c.query('SELECT 1 AS one')).rows[0].one
  }), 1)

  // Bypassing the application guard does not help
  await assert.rejects(rawTenantQuery({ orgId: S.orgId, environment: 'sandbox' },
    `INSERT INTO b2b.vendor_calls (org_id, environment, vendor, operation) VALUES ($1, 'sandbox', $2, 'fi.fetch')`, [S.orgId, REAL_VENDOR]),
  /SANDBOX_VENDOR_BLOCKED/)
  await assert.rejects(rawTenantQuery({ orgId: S.orgId, environment: 'sandbox' },
    `INSERT INTO b2b.vendor_calls (org_id, environment, vendor, operation, cost_paise) VALUES ($1, 'sandbox', 'mock_account_aggregator', 'fi.fetch', 100)`, [S.orgId]),
  /MOCK_VENDOR_COST/)
  // ...nor can the gateway declare a vendor to be a mock, or rewrite the ledger
  await assert.rejects(rawTenantQuery({ orgId: S.orgId, environment: 'sandbox' }, `UPDATE b2b.vendors SET is_mock = true WHERE name = $1`, [REAL_VENDOR]), /permission denied/)
  await assert.rejects(rawTenantQuery({ orgId: S.orgId, environment: 'sandbox' }, `INSERT INTO b2b.vendors (name, is_mock, description) VALUES ('sneaky', true, 'x')`), /permission denied/)
  await assert.rejects(rawTenantQuery({ orgId: S.orgId, environment: 'sandbox' }, `DELETE FROM b2b.vendor_calls`), /permission denied/)
  // Ledger rows are tenant-scoped like everything else
  const seen = await rawTenantQuery({ orgId: S.orgId, environment: 'sandbox' }, `SELECT count(*)::int AS n FROM b2b.vendor_calls WHERE org_id = $1`, [P.orgId])
  assert.equal(seen.rows[0].n, 0)
}

test('the tenant role cannot read AssetMap\'s own consumer data at all', async () => {
  assert.equal((await tenantRoleConfinedCheck().run()).status, 'pass')
  const consumerTables = (await platformPool().query(`
    SELECT schemaname || '.' || tablename AS t FROM pg_tables
     WHERE (schemaname, tablename) IN (('identity', 'users'), ('accounts', 'canonical_assets'), ('accounts', 'land_records'), ('accounts', 'asset_snapshots_aa'))`)).rows.map(r => r.t as string)
  assert.ok(consumerTables.length > 0, 'consumer tables exist in this database')
  for (const t of consumerTables) {
    // No privilege at all (some tables' own RLS policies error out even before the permission check)
    const priv = await withTenant(S.ctx(), c => c.query(
      // By oid, not by name: resolving a name needs USAGE on the schema, which the tenant role lacks too
      `SELECT has_table_privilege(current_user, c.oid, 'SELECT') OR has_table_privilege(current_user, c.oid, 'INSERT')
           OR has_table_privilege(current_user, c.oid, 'UPDATE') OR has_table_privilege(current_user, c.oid, 'DELETE') AS any
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname || '.' || c.relname = $1`, [t]))
    assert.equal(priv.rows[0].any, false, t)
    await assert.rejects(withTenant(S.ctx(), c => c.query(`SELECT 1 FROM ${t} LIMIT 1`)), t)
  }
})
