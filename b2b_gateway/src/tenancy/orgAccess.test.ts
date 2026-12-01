import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { redis } from '../db/redis.js'
import { assertOrgCanAccess, getOrgAccess, loadOrgAccess } from './orgAccess.js'
import { setOrgStatus, enableProduction } from './platformOps.js'
import { ApiError } from '../http/errors.js'

let org: TestOrg

before(async () => {
  await requireEnforcedRls()
  org = await createTestOrg('Access')
})

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => (e instanceof ApiError ? e.code : `UNEXPECTED ${(e as Error).message}`))

test('pending review: sandbox works, production does not', async () => {
  assert.equal(await code(assertOrgCanAccess(org.ctx('sandbox'))), 'OK')
  assert.equal(await code(assertOrgCanAccess(org.ctx('production'))), 'ORG_PENDING_REVIEW')
})

test('approved but production not enabled: production still blocked; enabling opens it', async () => {
  await setOrgStatus(org.orgId, 'active', { operator: 'test-suite' })
  assert.equal(await code(assertOrgCanAccess(org.ctx('production'))), 'ENVIRONMENT_DISABLED')
  await enableProduction(org.orgId, { operator: 'test-suite' })
  assert.equal(await code(assertOrgCanAccess(org.ctx('production'))), 'OK')
})

test('suspension blocks every environment on the very next check (no cache TTL wait)', async () => {
  // Warm the cache with "active"
  assert.equal((await getOrgAccess(org.orgId))?.status, 'active')
  await setOrgStatus(org.orgId, 'suspended', { operator: 'test-suite', reason: 'test' })
  assert.equal(await code(assertOrgCanAccess(org.ctx('sandbox'))), 'ORG_SUSPENDED')
  assert.equal(await code(assertOrgCanAccess(org.ctx('production'))), 'ORG_SUSPENDED')
})

test('a reader holding the old status cannot overwrite a newer one', async () => {
  // Simulate a reader that loaded "active" from Postgres before the suspension and only now
  // tries to fill the cache: it uses SET NX, so the published "suspended" entry wins
  const key = `b2b:org:${org.orgId}:access`
  const stale = JSON.stringify({ status: 'active', productionEnabled: true })
  const written = await redis.set(key, stale, 'EX', 60, 'NX')
  assert.equal(written, null)
  assert.equal(await code(assertOrgCanAccess(org.ctx('sandbox'))), 'ORG_SUSPENDED')
})

test('reinstating restores access; invalid transitions are refused', async () => {
  await assert.rejects(setOrgStatus(org.orgId, 'pending_review', { operator: 'test-suite' }), (e: ApiError) => e.code === 'INVALID_TRANSITION')
  await setOrgStatus(org.orgId, 'active', { operator: 'test-suite' })
  assert.equal(await code(assertOrgCanAccess(org.ctx('production'))), 'OK')
})

test('with the cache cleared, the status comes from Postgres', async () => {
  await redis.del(`b2b:org:${org.orgId}:access`)
  assert.deepEqual(await loadOrgAccess(org.orgId), { status: 'active', productionEnabled: true })
  assert.equal((await getOrgAccess(org.orgId))?.status, 'active')
})

test('an unknown organisation is refused', async () => {
  assert.equal(await code(assertOrgCanAccess({ orgId: '00000000-0000-4000-8000-000000000000', environment: 'sandbox' })), 'ORG_NOT_FOUND')
})

test('status changes are audited without the free-text reason', async () => {
  const { withTenant } = await import('./context.js')
  const r = await withTenant(org.ctx(), c => c.query(
    `SELECT metadata FROM b2b.audit_events WHERE action = 'org.status_changed' ORDER BY seq`))
  const changes = r.rows.map(x => `${x.metadata.from}->${x.metadata.to}`)
  assert.deepEqual(changes, ['pending_review->active', 'active->suspended', 'suspended->active'])
  assert.ok(r.rows.every(x => !JSON.stringify(x.metadata).includes('test"') ))
  assert.equal(r.rows[1].metadata.reasonGiven, true)
})
