// Tenant isolation at the database layer (row-level security under the b2b_app role) and at the
// application layer (tenantRows / assertTenantRows). Org A must never see or change org B.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestOrg, rawTenantQuery, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { withTenant, tenantRows, assertTenantRows, tenantContext, TenantIsolationError } from './context.js'
import { getOrganization, inviteMember, listMembers, changeMember } from './organizations.js'
import { keyedHash, encryptField } from '../crypto/fieldCrypto.js'

let A: TestOrg
let B: TestOrg

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('Alpha')
  B = await createTestOrg('Beta')
  await inviteMember(A.orgId, { email: 'analyst@alpha.example.test', role: 'analyst' }, { type: 'system' })
  await inviteMember(B.orgId, { email: 'analyst@beta.example.test', role: 'analyst' }, { type: 'system' })
})

const TABLES = ['b2b.organizations', 'b2b.org_environments', 'b2b.org_members', 'b2b.audit_events', 'b2b.audit_chain_heads']

test('each org sees only its own rows in every tenant table', async () => {
  for (const table of TABLES) {
    const col = table === 'b2b.organizations' ? 'id' : 'org_id'
    const seenByA = await withTenant(A.ctx(), c => c.query(`SELECT DISTINCT ${col} AS org FROM ${table}`))
    assert.deepEqual(seenByA.rows.map(r => r.org), [A.orgId], `${table} as A`)
    const seenByB = await withTenant(B.ctx(), c => c.query(`SELECT DISTINCT ${col} AS org FROM ${table}`))
    assert.deepEqual(seenByB.rows.map(r => r.org), [B.orgId], `${table} as B`)
  }
})

test('looking up org B by its id from org A returns nothing (not an error that confirms it exists)', async () => {
  const r = await withTenant(A.ctx(), c => c.query(`SELECT id FROM b2b.organizations WHERE id = $1`, [B.orgId]))
  assert.equal(r.rowCount, 0)
  const members = await withTenant(A.ctx(), c => c.query(`SELECT id FROM b2b.org_members WHERE org_id = $1`, [B.orgId]))
  assert.equal(members.rowCount, 0)
})

test('joins cannot reach across tenants', async () => {
  // A deliberately cross-org join: members of B joined to organisations, run as A
  const r = await withTenant(A.ctx(), c => c.query(`
    SELECT o.id, m.id AS member_id
      FROM b2b.organizations o
      FULL JOIN b2b.org_members m ON true
     WHERE o.id = $1 OR m.org_id = $1`, [B.orgId]))
  assert.equal(r.rowCount, 0)
  const counts = await withTenant(A.ctx(), c => c.query(`
    SELECT (SELECT count(*) FROM b2b.org_members)::int AS members,
           (SELECT count(*) FROM b2b.org_members m JOIN b2b.organizations o ON o.id = m.org_id)::int AS joined`))
  assert.deepEqual(counts.rows[0], { members: 2, joined: 2 })   // A's owner + A's analyst only
})

test('no tenant set, or a malformed one: every table is empty (fail closed)', async () => {
  for (const setting of [{}, { orgId: '' }, { orgId: 'not-a-uuid' }, { orgId: `${A.orgId}' OR '1'='1` }]) {
    for (const table of TABLES) {
      const r = await rawTenantQuery(setting, `SELECT count(*)::int AS n FROM ${table}`)
      assert.equal(r.rows[0].n, 0, `${table} with ${JSON.stringify(setting)}`)
    }
  }
})

test('org A cannot insert rows for org B (WITH CHECK)', async () => {
  await assert.rejects(
    withTenant(A.ctx(), c => c.query(
      `INSERT INTO b2b.org_members (org_id, email_hash, email_enc, role) VALUES ($1, $2, $3, 'admin')`,
      [B.orgId, keyedHash('intruder@example.test', 'member-email'), encryptField('intruder@example.test', `org_members.email:${B.orgId}`)])),
    /row-level security/
  )
})

test('org A cannot update or delete org B rows (zero rows affected)', async () => {
  const upd = await withTenant(A.ctx(), c => c.query(`UPDATE b2b.org_members SET role = 'owner' WHERE org_id = $1`, [B.orgId]))
  assert.equal(upd.rowCount, 0)
  const del = await withTenant(A.ctx(), c => c.query(`DELETE FROM b2b.org_members WHERE org_id = $1`, [B.orgId]))
  assert.equal(del.rowCount, 0)
  assert.equal((await listMembers(B.orgId)).length, 2)
})

test('the tenant role cannot self-approve, enable production or read consumer tables', async () => {
  await assert.rejects(
    withTenant(A.ctx(), c => c.query(`UPDATE b2b.organizations SET status = 'active' WHERE id = $1`, [A.orgId])),
    /permission denied/
  )
  await assert.rejects(
    withTenant(A.ctx(), c => c.query(`UPDATE b2b.org_environments SET is_enabled = true WHERE org_id = $1`, [A.orgId])),
    /permission denied/
  )
  await assert.rejects(
    withTenant(A.ctx(), c => c.query(`INSERT INTO b2b.organizations (id, legal_name, org_type, status) VALUES (gen_random_uuid(), 'Sneaky', 'nbfc', 'active')`)),
    /permission denied/
  )
  await assert.rejects(withTenant(A.ctx(), c => c.query(`SELECT count(*) FROM public.users`)), /permission denied/)
  await assert.rejects(withTenant(A.ctx(), c => c.query(`SELECT count(*) FROM public.canonical_assets`)), /permission denied/)
  // Since migration 056 the tables live in their owner's schema (public only has compatibility views)
  await assert.rejects(withTenant(A.ctx(), c => c.query(`SELECT count(*) FROM identity.users`)), /permission denied/)
  await assert.rejects(withTenant(A.ctx(), c => c.query(`SELECT count(*) FROM accounts.canonical_assets`)), /permission denied/)
})

test('audit events cannot be altered or removed, even by their own org', async () => {
  await assert.rejects(withTenant(A.ctx(), c => c.query(`UPDATE b2b.audit_events SET action = 'x.y' WHERE org_id = $1`, [A.orgId])), /permission denied/)
  await assert.rejects(withTenant(A.ctx(), c => c.query(`DELETE FROM b2b.audit_events WHERE org_id = $1`, [A.orgId])), /permission denied/)
})

test('a new organisation gets sandbox enabled and production disabled', async () => {
  const org = await getOrganization(A.orgId)
  assert.equal(org?.status, 'pending_review')
  assert.deepEqual(org?.environments, [{ environment: 'sandbox', enabled: true }, { environment: 'production', enabled: false }])
  assert.equal(org?.dataRegion, 'india')
})

test('member emails are encrypted at rest and bound to their org', async () => {
  const raw = await withTenant(A.ctx(), c => c.query(`SELECT email_enc FROM b2b.org_members WHERE email_hash = $1`, [keyedHash('analyst@alpha.example.test', 'member-email')]))
  assert.equal(raw.rowCount, 1)
  assert.ok(!String(raw.rows[0].email_enc).includes('alpha.example.test'))
  const members = await listMembers(A.orgId)
  assert.ok(members.some(m => m.email === 'analyst@alpha.example.test' && m.role === 'analyst'))
  assert.ok(!members.some(m => m.email.includes('beta')))
})

test('an organisation always keeps an active owner', async () => {
  const [owner] = (await listMembers(A.orgId)).filter(m => m.role === 'owner')
  await changeMember(A.orgId, owner.id, { status: 'active' }, { type: 'system' })
  await assert.rejects(changeMember(A.orgId, owner.id, { role: 'admin' }, { type: 'system' }), (e: Error & { code?: string }) => e.code === 'LAST_OWNER')
})

test('application guard: rows from another tenant are rejected even if a query returns them', async () => {
  assert.throws(() => assertTenantRows(A.ctx(), [{ org_id: A.orgId }, { org_id: B.orgId }]), TenantIsolationError)
  assert.throws(() => assertTenantRows(A.ctx('sandbox'), [{ org_id: A.orgId, environment: 'production' }]), TenantIsolationError)
  assert.doesNotThrow(() => assertTenantRows(A.ctx(), [{ org_id: A.orgId.toUpperCase() }]))
  // End to end through tenantRows: only A's rows come back, so the guard passes
  const rows = await withTenant(A.ctx(), c => tenantRows(c, A.ctx(), `SELECT org_id FROM b2b.org_members`))
  assert.ok(rows.length === 2)
})

test('tenant context rejects malformed org ids and environments', () => {
  assert.throws(() => tenantContext('not-a-uuid', 'sandbox'), TenantIsolationError)
  assert.throws(() => tenantContext(A.orgId, 'staging' as never), TenantIsolationError)
})

test('the tenant setting does not leak to the next user of a pooled connection', async () => {
  await withTenant(A.ctx(), c => c.query('SELECT 1'))
  // Fresh transactions without a tenant, on the same small pool, must see nothing
  for (let i = 0; i < 5; i++) {
    const r = await rawTenantQuery({}, `SELECT count(*)::int AS n FROM b2b.org_members`)
    assert.equal(r.rows[0].n, 0)
  }
})
