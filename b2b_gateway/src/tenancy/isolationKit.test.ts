// Isolation beyond the database: the tenant-scoped cache and tenant-scoped queue jobs.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Queue, Worker, QueueEvents, type Job } from 'bullmq'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { tenantCache, tenantKey, clearOrgCache, CacheKeyError } from './tenantCache.js'
import { tenantJob, tenantProcessor, type TenantJobData } from './tenantJobs.js'
import { inviteMember } from './organizations.js'
import { setOrgStatus } from './platformOps.js'

let A: TestOrg
let B: TestOrg
let S: TestOrg   // suspended

const connection = { host: new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379').hostname, port: Number(new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379').port || 6379), maxRetriesPerRequest: null }
const queueName = `tenant-isolation-test-${randomBytes(4).toString('hex')}`
let queue: Queue
let events: QueueEvents
let worker: Worker

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('KitA')
  B = await createTestOrg('KitB')
  S = await createTestOrg('KitSuspended', { status: 'suspended' })
  await inviteMember(B.orgId, { email: 'dev@kitb.example.test', role: 'developer' }, { type: 'system' })

  queue = new Queue(queueName, { connection, skipVersionCheck: true } as never)
  events = new QueueEvents(queueName, { connection, skipVersionCheck: true } as never)
  // The processor tries to read B's members by id, whatever tenant it runs as
  worker = new Worker(queueName, tenantProcessor<{ lookFor: string }, { visible: number; ownMembers: number }>(async (payload, ctx, client) => {
    const target = await client.query(`SELECT count(*)::int AS n FROM b2b.org_members WHERE org_id = $1`, [payload.lookFor])
    const own = await client.query(`SELECT count(*)::int AS n FROM b2b.org_members`)
    return { visible: target.rows[0].n, ownMembers: own.rows[0].n }
  }), { connection, skipVersionCheck: true } as never)
  await events.waitUntilReady()
})

after(async () => {
  await worker?.close()
  await events?.close()
  await queue?.obliterate({ force: true }).catch(() => {})
  await queue?.close()
})

const run = async (data: unknown) => {
  const job = await queue.add('t', data as TenantJobData<unknown>, { attempts: 3 })
  try {
    return { ok: true as const, value: await job.waitUntilFinished(events, 15000) }
  } catch (err) {
    const fresh = await queue.getJob(job.id!) as Job
    return { ok: false as const, error: (err as Error).message, attemptsMade: fresh?.attemptsMade }
  }
}

test('cache: keys are namespaced by org and environment', async () => {
  await tenantCache.set(A.ctx('sandbox'), 'summary.v1', { owner: 'A' }, 60)
  assert.deepEqual(await tenantCache.get(A.ctx('sandbox'), 'summary.v1'), { owner: 'A' })
  assert.equal(await tenantCache.get(B.ctx('sandbox'), 'summary.v1'), null)
  assert.equal(await tenantCache.get(A.ctx('production'), 'summary.v1'), null)
})

test('cache: a key cannot escape its namespace', () => {
  for (const bad of [`x:${B.orgId}:sandbox:summary`, '../summary', 'a b', '', 'k*']) {
    assert.throws(() => tenantKey(A.ctx(), bad), CacheKeyError)
  }
})

test('cache: clearing one org leaves the other untouched', async () => {
  await tenantCache.set(B.ctx('sandbox'), 'summary.v1', { owner: 'B' }, 60)
  assert.ok(await clearOrgCache(A.orgId) >= 1)
  assert.equal(await tenantCache.get(A.ctx('sandbox'), 'summary.v1'), null)
  assert.deepEqual(await tenantCache.get(B.ctx('sandbox'), 'summary.v1'), { owner: 'B' })
})

test('queue: a job for org A cannot read org B, even when its payload names B', async () => {
  const res = await run(tenantJob(A.ctx(), { lookFor: B.orgId }))
  assert.equal(res.ok, true)
  assert.deepEqual(res.ok && res.value, { visible: 0, ownMembers: 1 })
  const resB = await run(tenantJob(B.ctx(), { lookFor: B.orgId }))
  assert.deepEqual(resB.ok && resB.value, { visible: 2, ownMembers: 2 })
})

test('queue: a job without a valid tenant fails permanently (no retries)', async () => {
  for (const data of [{ payload: { lookFor: B.orgId } }, { tenant: { orgId: 'nope', environment: 'sandbox' }, payload: {} }, { tenant: { orgId: A.orgId, environment: 'staging' }, payload: {} }]) {
    const res = await run(data)
    assert.equal(res.ok, false)
    assert.match(String(!res.ok && res.error), /TENANT_INVALID/)
    assert.equal(!res.ok && res.attemptsMade, 1)
  }
})

test('queue: jobs for a suspended org, or for production before approval, do not run', async () => {
  const suspended = await run(tenantJob(S.ctx(), { lookFor: S.orgId }))
  assert.equal(suspended.ok, false)
  assert.match(String(!suspended.ok && suspended.error), /ORG_SUSPENDED/)
  assert.equal(!suspended.ok && suspended.attemptsMade, 1)

  const prod = await run(tenantJob(A.ctx('production'), { lookFor: A.orgId }))
  assert.match(String(!prod.ok && prod.error), /ORG_PENDING_REVIEW/)
})

test('queue: suspending an org stops jobs that were already queued', async () => {
  await setOrgStatus(B.orgId, 'active', { operator: 'test-suite' })
  await setOrgStatus(B.orgId, 'suspended', { operator: 'test-suite' })
  const res = await run(tenantJob(B.ctx(), { lookFor: B.orgId }))
  assert.match(String(!res.ok && res.error), /ORG_SUSPENDED/)
})
