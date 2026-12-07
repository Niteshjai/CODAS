import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { platformPool } from '../db/tenantPool.js'
import { withTenant } from '../tenancy/context.js'
import { appendAuditEvent, verifyAuditChain, canonicalJson, AuditInputError, GENESIS_HASH } from './auditLog.js'
import { PiiDetectedError } from '../privacy/piiGuard.js'

let A: TestOrg
let B: TestOrg

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('AuditA')
  B = await createTestOrg('AuditB')
})

const event = (action: string, extra: Record<string, unknown> = {}) => ({ action, actorType: 'system' as const, actorId: 'test', ...extra })

test('canonical JSON is independent of key order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } }), canonicalJson({ a: { c: null, d: [1, { y: 2, z: 1 }] }, b: 1 }))
})

test('org creation writes the first two events of a valid chain, starting at genesis', async () => {
  const rows = await withTenant(A.ctx(), c => c.query(`SELECT seq, action, prev_hash, hash FROM b2b.audit_events ORDER BY seq`))
  assert.deepEqual(rows.rows.map(r => [Number(r.seq), r.action]), [[1, 'org.created'], [2, 'member.invited']])
  assert.equal(rows.rows[0].prev_hash, GENESIS_HASH)
  assert.equal(rows.rows[1].prev_hash, rows.rows[0].hash)
  const v = await withTenant(A.ctx(), c => verifyAuditChain(c, A.orgId))
  assert.deepEqual(v, { ok: true, checked: 2, lastSeq: 2 })
})

test('events commit or roll back with the action that produced them', async () => {
  await assert.rejects(withTenant(A.ctx(), async c => {
    await appendAuditEvent(c, A.orgId, event('test.rolled_back'))
    throw new Error('the action failed')
  }))
  const r = await withTenant(A.ctx(), c => c.query(`SELECT count(*)::int AS n FROM b2b.audit_events WHERE action = 'test.rolled_back'`))
  assert.equal(r.rows[0].n, 0)
  assert.equal((await withTenant(A.ctx(), c => verifyAuditChain(c, A.orgId))).ok, true)
})

test('concurrent appends for one org stay gapless and the chain verifies', async () => {
  await Promise.all(Array.from({ length: 12 }, (_, i) =>
    withTenant(A.ctx('production'), c => appendAuditEvent(c, A.orgId, event('test.concurrent', { environment: 'production', metadata: { i } })))))
  const v = await withTenant(A.ctx(), c => verifyAuditChain(c, A.orgId))
  assert.equal(v.ok, true)
  assert.equal(v.lastSeq, 14)
})

test('chains are per organisation and independent', async () => {
  await withTenant(B.ctx(), c => appendAuditEvent(c, B.orgId, event('test.b_only')))
  const vb = await withTenant(B.ctx(), c => verifyAuditChain(c, B.orgId))
  assert.deepEqual(vb, { ok: true, checked: 3, lastSeq: 3 })
  // A cannot append to B's chain, nor read it
  await assert.rejects(withTenant(A.ctx(), c => appendAuditEvent(c, B.orgId, event('test.intrusion'))))
  const seen = await withTenant(A.ctx(), c => c.query(`SELECT count(*)::int AS n FROM b2b.audit_events WHERE org_id = $1`, [B.orgId]))
  assert.equal(seen.rows[0].n, 0)
})

test('personal identifiers are refused in audit metadata, and the error never echoes them', async () => {
  for (const metadata of [
    { note: 'customer PAN ABCDE1234F' }, { aadhaar: 'x' }, { ref: '2345 6789 0123' },
    { contact: 'person@example.test' }, { acct: 'a/c 123456789012' }, { mobile: '9876543210' },
    { nested: { customer_name: 'x' } }, { n: 123456789012 },
  ]) {
    await assert.rejects(
      withTenant(A.ctx(), c => appendAuditEvent(c, A.orgId, event('test.pii', { metadata }))),
      (err: Error) => err instanceof PiiDetectedError && !/ABCDE1234F|2345|example\.test|123456789012|9876543210/.test(err.message)
    )
  }
  // Our own identifiers are fine, including UUIDs whose last group is all digits
  await withTenant(A.ctx(), c => appendAuditEvent(c, A.orgId, event('test.own_ids', {
    resourceId: '0a1b2c3d-1111-4222-8333-123456789012', requestId: 'req_0123456789abcdef0123456789abcdef',
    metadata: { keyId: 'k1', count: 3, at: '2026-12-01T10:00:00.000Z' },
  })))
})

test('malformed actions and IPs are refused', async () => {
  await assert.rejects(withTenant(A.ctx(), c => appendAuditEvent(c, A.orgId, event('NoDots'))), AuditInputError)
  await assert.rejects(withTenant(A.ctx(), c => appendAuditEvent(c, A.orgId, event('a.b', { sourceIp: 'not-an-ip' }))), AuditInputError)
  await withTenant(A.ctx(), c => appendAuditEvent(c, A.orgId, event('api.called', { sourceIp: '203.0.113.7' })))
})

test('tampering with any stored event is detected at that event', async () => {
  // Simulate an attacker with database owner access who bypasses the immutability trigger
  const admin = await platformPool().connect()
  try {
    await admin.query('BEGIN')
    await admin.query(`SET LOCAL session_replication_role = replica`)
    await admin.query(`SELECT set_config('app.org_id', $1, true)`, [B.orgId])
    await admin.query(`UPDATE b2b.audit_events SET metadata = '{"role":"admin"}' WHERE org_id = $1 AND seq = 2`, [B.orgId])
    const v = await verifyAuditChain(admin, B.orgId)
    assert.equal(v.ok, false)
    assert.equal(v.brokenAtSeq, 2)
    assert.match(String(v.reason), /content does not match/)

    // Deleting the newest event instead: the head no longer matches
    await admin.query(`UPDATE b2b.audit_events SET metadata = '{"role":"owner"}' WHERE org_id = $1 AND seq = 2`, [B.orgId])
    assert.equal((await verifyAuditChain(admin, B.orgId)).ok, true)
    await admin.query(`DELETE FROM b2b.audit_events WHERE org_id = $1 AND seq = 3`, [B.orgId])
    const v2 = await verifyAuditChain(admin, B.orgId)
    assert.equal(v2.ok, false)
    assert.match(String(v2.reason), /head does not match/)
    await admin.query('ROLLBACK')
  } finally {
    admin.release()
  }
  assert.equal((await withTenant(B.ctx(), c => verifyAuditChain(c, B.orgId))).ok, true)
})

test('even the database owner cannot update or delete audit events without disabling triggers', async () => {
  const admin = await platformPool().connect()
  try {
    await admin.query('BEGIN')
    await admin.query(`SELECT set_config('app.org_id', $1, true)`, [A.orgId])
    await assert.rejects(admin.query(`DELETE FROM b2b.audit_events WHERE org_id = $1`, [A.orgId]), /append-only/)
    await admin.query('ROLLBACK')
  } finally {
    admin.release()
  }
})

test('partial verification of the newest N events is anchored correctly', async () => {
  const v = await withTenant(A.ctx(), c => verifyAuditChain(c, A.orgId, { lastN: 5 }))
  assert.equal(v.ok, true)
  assert.equal(v.checked, 5)
})
