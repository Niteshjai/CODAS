// Phase 11: public status data (GET /status) and the job / webhook queue backlog checks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { testApp } from '../testing/harness.js'
import { createTestOrg } from '../testing/tenants.js'
import { platformPool } from '../db/tenantPool.js'
import type { CheckResult } from './checks.js'
import { judgeQueue, queueStats, QUEUE_THRESHOLDS, type QueueStats } from './queueChecks.js'
import { buildStatus, COMPONENTS, maintenanceStatus, resetStatusCacheForTests } from './status.js'

const app = await testApp()

const result = (name: string, status: CheckResult['status'], critical = false): CheckResult => ({ name, status, critical, durationMs: 1, detail: 'internal detail' })
const ALL_PASS = ['database', 'redis', 'schema_version', 'rls_coverage', 'api_key_store', 'tenant_role_confined', 'job_queue', 'webhook_queue']
  .map(n => result(n, 'pass', !['job_queue', 'webhook_queue'].includes(n)))

const component = (page: ReturnType<typeof buildStatus>, id: string) => page.components.find(c => c.id === id)!.status

test('status components: passing checks are operational, warnings degrade, critical failures are a major outage', () => {
  const ok = buildStatus(ALL_PASS)
  assert.equal(ok.status, 'operational')
  assert.deepEqual(ok.components.map(c => c.id), COMPONENTS.map(c => c.id))
  assert.ok(ok.components.every(c => c.status === 'operational'))

  const slowJobs = buildStatus(ALL_PASS.map(r => r.name === 'job_queue' ? result('job_queue', 'warn') : r))
  assert.equal(slowJobs.status, 'degraded')
  assert.equal(component(slowJobs, 'async_jobs'), 'degraded')
  assert.equal(component(slowJobs, 'api'), 'operational', 'a job backlog does not affect the synchronous API')
  assert.equal(component(slowJobs, 'webhooks'), 'operational')

  const stuckWebhooks = buildStatus(ALL_PASS.map(r => r.name === 'webhook_queue' ? result('webhook_queue', 'fail') : r))
  assert.equal(stuckWebhooks.status, 'degraded', 'a non-critical failure is not a major outage')
  assert.equal(component(stuckWebhooks, 'webhooks'), 'outage')

  const dbDown = buildStatus(ALL_PASS.map(r => r.name === 'database' ? result('database', 'fail', true) : r))
  assert.equal(dbDown.status, 'major_outage')
  for (const id of ['api', 'console', 'async_jobs', 'webhooks']) assert.equal(component(dbDown, id), 'outage', id)

  assert.equal(maintenanceStatus().status, 'maintenance')
})

test('queue thresholds: waiting time, depth and stuck jobs', () => {
  const base: QueueStats = { ready: 0, oldestWaitSeconds: 0, running: 0, staleRunning: 0, failedLastHour: 0 }
  assert.equal(judgeQueue(base).status, 'pass')
  assert.equal(judgeQueue({ ...base, ready: 3, oldestWaitSeconds: 20 }).status, 'pass')
  assert.equal(judgeQueue({ ...base, ready: 1, oldestWaitSeconds: QUEUE_THRESHOLDS.warnWaitSeconds }).status, 'warn')
  assert.equal(judgeQueue({ ...base, ready: QUEUE_THRESHOLDS.warnDepth }).status, 'warn')
  assert.equal(judgeQueue({ ...base, staleRunning: 1 }).status, 'warn')
  assert.equal(judgeQueue({ ...base, ready: 1, oldestWaitSeconds: QUEUE_THRESHOLDS.failWaitSeconds }).status, 'fail')
})

test('queue stats read the real job queue per kind, and a long-waiting job degrades /status', async () => {
  const org = await createTestOrg('Status')
  const pool = platformPool()
  const insert = (kind: string, minutesAgo: number) => pool.query(
    `INSERT INTO b2b.job_queue (org_id, environment, kind, resource_id, run_after, enqueued_at)
     VALUES ($1, 'sandbox', $2, $3, NOW() - make_interval(mins => $4), NOW() - make_interval(mins => $4))`,
    [org.orgId, kind, randomUUID(), minutesAgo])

  try {
    await insert('assessment', 10)
    const jobs = await queueStats(pool, ['assessment', 'estate_report'])
    assert.ok(jobs.ready >= 1)
    assert.ok(jobs.oldestWaitSeconds >= 600, `oldest wait ${jobs.oldestWaitSeconds}`)
    assert.notEqual(judgeQueue(jobs).status, 'pass')

    // A webhook backlog is counted separately
    const hooksBefore = await queueStats(pool, ['webhook_delivery'])
    await insert('webhook_delivery', 45)
    const hooks = await queueStats(pool, ['webhook_delivery'])
    assert.equal(hooks.ready, hooksBefore.ready + 1)
    assert.equal(judgeQueue(hooks).status, 'fail')

    resetStatusCacheForTests()
    const res = await app.inject({ method: 'GET', url: '/status' })
    assert.equal(res.statusCode, 200)
    assert.match(String(res.headers['cache-control']), /max-age=30/)
    const page = res.json().data
    assert.notEqual(page.status, 'operational')
    assert.equal(page.components.find((c: { id: string }) => c.id === 'async_jobs').status, 'degraded')
    assert.equal(page.components.find((c: { id: string }) => c.id === 'webhooks').status, 'outage')
    assert.equal(page.components.find((c: { id: string }) => c.id === 'api').status, 'operational')
  } finally {
    await pool.query(`DELETE FROM b2b.job_queue WHERE org_id = $1`, [org.orgId])
    resetStatusCacheForTests()
  }
})

test('GET /status is public, cached and says nothing internal', async () => {
  resetStatusCacheForTests()
  const first = await app.inject({ method: 'GET', url: '/status' })
  assert.equal(first.statusCode, 200)
  const body = first.json()
  assert.equal(body.success, true)
  assert.deepEqual(Object.keys(body.data).sort(), ['components', 'status', 'updatedAt'])
  for (const c of body.data.components) assert.deepEqual(Object.keys(c).sort(), ['description', 'id', 'name', 'status'])
  for (const leak of ['rls_coverage', 'schema_version', 'b2b_app', 'internal detail', 'ready', 'stale', 'postgres', 'localhost']) {
    assert.ok(!first.body.includes(leak), `status body must not mention ${leak}`)
  }
  const second = await app.inject({ method: 'GET', url: '/status' })
  assert.equal(second.json().data.updatedAt, body.data.updatedAt, 'served from the 30-second cache')
  assert.equal(first.headers['access-control-allow-origin'], '*', 'a status page on another site can read it')
})
