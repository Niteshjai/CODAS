import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createTestOrg, requireEnforcedRls } from '../testing/tenants.js'
import { platformPool } from '../db/tenantPool.js'
import { rlsCoverageCheck, tenantDbRoleCheck, auditChainCheck } from './tenancyChecks.js'

before(async () => {
  await requireEnforcedRls()
  await createTestOrg('Health')
})

test('tenant_db_role passes for b2b_app', async () => {
  const r = await tenantDbRoleCheck().run()
  assert.equal(r.status, 'pass')
  assert.match(String(r.detail), /b2b_app/)
})

test('rls_coverage passes, and fails for a b2b table without forced RLS and a policy', async () => {
  assert.equal((await rlsCoverageCheck().run()).status, 'pass')
  const table = `b2b.zz_unprotected_${randomBytes(3).toString('hex')}`
  await platformPool().query(`CREATE TABLE ${table} (org_id uuid)`)
  try {
    const r = await rlsCoverageCheck().run()
    assert.equal(r.status, 'fail')
    assert.match(String(r.detail), /RLS disabled/)
    assert.match(String(r.detail), /no policy/)
    await platformPool().query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`)
    assert.match(String((await rlsCoverageCheck().run()).detail), /not forced/)
  } finally {
    await platformPool().query(`DROP TABLE ${table}`)
  }
  assert.equal((await rlsCoverageCheck().run()).status, 'pass')
})

test('audit_chain verifies every org chain', async () => {
  const r = await auditChainCheck().run()
  assert.equal(r.status, 'pass')
  assert.match(String(r.detail), /chains verified/)
})
