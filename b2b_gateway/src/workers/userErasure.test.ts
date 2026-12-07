// Account-erasure consumer and orphan-consent sweep against real Postgres and Redis (local), with a
// stub of identity's /internal/identity/users/exists on a local HTTP server. Streams and groups use
// unique names so a running backend or gateway is never disturbed. Rows use random user ids.
import { closeSharedConnections } from '../testing/harness.js'
import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import test, { after } from 'node:test'
import { pool } from '../db/connection.js'
import { redis } from '../db/redis.js'
import { BackendClient } from '../internal/backendClient.js'
import { ERASURE_GROUP, ERASURE_STREAM, deleteConsentsForUser, startUserErasureConsumer } from './userErasure.js'
import { startOrphanConsentSweep, sweepOrphanConsents } from './orphanConsents.js'

const RUN = randomBytes(4).toString('hex')
const uuid = (): string => randomUUID()
const created: string[] = []
const nullLog = { info: () => {}, warn: () => {}, error: () => {} }
const logged: string[] = []
const capLog = { info: (m: string) => logged.push(m), warn: (o: object, m: string) => logged.push(m + JSON.stringify(o)), error: (o: object, m: string) => logged.push(m + JSON.stringify(o)) }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const streams: string[] = []

async function waitFor(fn: () => Promise<boolean>, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) { if (await fn()) return true; await sleep(50) }
  return false
}
const consentCount = async (userId: string) => Number((await pool.query('SELECT count(*)::int AS n FROM b2b_user_consents WHERE user_id = $1', [userId])).rows[0].n)
async function addConsents(userId: string, n = 2) {
  created.push(userId)
  for (let i = 0; i < n; i++) await pool.query('INSERT INTO b2b_user_consents (user_id, client_id) VALUES ($1, NULL)', [userId])
}
/** An entry in the format of the backend's outbox relay (platform/eventRelay.ts). */
const publish = (stream: string, userId: string, stage = 1, type = 'identity.user_erasure_requested') => redis.xadd(
  stream, '*', 'id', uuid(), 'type', type, 'aggregateId', userId,
  'payload', JSON.stringify({ userId, stage, services: ['legacy', 'family'] }), 'occurredAt', new Date().toISOString(), 'producer', 'identity')
const newStream = () => { const s = `events:test.gw-erasure-${RUN}-${streams.length}`; streams.push(s); return s }

after(async () => {
  if (created.length) await pool.query('DELETE FROM b2b_user_consents WHERE user_id = ANY($1::uuid[])', [created]).catch(() => {})
  for (const s of streams) await redis.del(s).catch(() => {})
  await closeSharedConnections()
})

test('the default stream and group are the backend\'s event and the gateway\'s own consumer group', () => {
  assert.equal(ERASURE_STREAM, 'events:identity.user_erasure_requested')
  assert.equal(ERASURE_GROUP, 'gateway.user-erasure')
})

test('consumer: a published erasure event deletes that user\'s consents only; a redelivery is harmless', async () => {
  const stream = newStream()
  const a = uuid(), b = uuid()
  await addConsents(a); await addConsents(b)
  // published BEFORE the consumer starts: the group starts at 0 and still sees it
  await publish(stream, a)
  const consumer = await startUserErasureConsumer({ redis, pool, log: capLog, stream, group: `g-${RUN}`, blockMs: 100 })
  try {
    assert.ok(await waitFor(async () => (await consentCount(a)) === 0), 'consents of the erased user are deleted')
    assert.equal(await consentCount(b), 2, 'other users are untouched')
    assert.equal((await redis.xpending(stream, `g-${RUN}`) as any)[0], 0, 'the message was acknowledged')

    // the saga publishes the event once per stage: the second one finds nothing and is acked
    await publish(stream, a, 2)
    // rows that appear later for an already-erased id are removed by a repeated event too (idempotent DELETE)
    await addConsents(a, 1)
    await publish(stream, a, 2)
    assert.ok(await waitFor(async () => (await consentCount(a)) === 0))
    assert.ok(await waitFor(async () => (await redis.xpending(stream, `g-${RUN}`) as any)[0] === 0))
    assert.equal(await consentCount(b), 2)
    assert.equal(await deleteConsentsForUser(pool, a), 0, 'the delete itself is idempotent')
    // no user id in any log line
    assert.ok(!logged.join('\n').includes(a) && !logged.join('\n').includes(b))
  } finally {
    await consumer.close()
  }
})

test('consumer: a malformed event is acknowledged without touching anything, and a failing delete is retried', async () => {
  const stream = newStream()
  const group = `g2-${RUN}`
  const u = uuid()
  await addConsents(u)
  await redis.xadd(stream, '*', 'id', uuid(), 'type', 'identity.user_erasure_requested', 'payload', '{"userId":"not-a-uuid"}')
  await redis.xadd(stream, '*', 'id', uuid(), 'type', 'identity.user_erasure_requested', 'payload', 'not json')
  let failures = 1
  const flaky = { query: async (sql: string, params?: unknown[]) => { if (failures-- > 0) throw new Error('db down'); return pool.query(sql, params as any[]) } } as any
  await publish(stream, u)
  const consumer = await startUserErasureConsumer({ redis, pool: flaky, log: nullLog, stream, group, blockMs: 100, minIdleMs: 300, reclaimEveryMs: 100 })
  try {
    // first delivery fails (stays pending), the reclaim redelivers it and it succeeds
    assert.ok(await waitFor(async () => (await consentCount(u)) === 0), 'redelivered and deleted')
    assert.ok(await waitFor(async () => (await redis.xpending(stream, group) as any)[0] === 0), 'everything acknowledged (incl. malformed)')
  } finally {
    await consumer.close()
  }
})

test('consumer: after maxDeliveries a poison message is acknowledged (the sweep cleans up)', async () => {
  const stream = newStream()
  const group = `g3-${RUN}`
  const u = uuid()
  await publish(stream, u)
  let attempts = 0
  const broken = { query: async () => { attempts++; throw new Error('always down') } } as any
  const consumer = await startUserErasureConsumer({ redis, pool: broken, log: nullLog, stream, group, blockMs: 100, minIdleMs: 150, reclaimEveryMs: 50, maxDeliveries: 3 })
  try {
    assert.ok(await waitFor(async () => attempts >= 3 && (await redis.xpending(stream, group) as any)[0] === 0, 10000))
    await sleep(500)
    assert.equal(attempts, 3, 'tried exactly maxDeliveries times, then acknowledged and stopped')
  } finally {
    await consumer.close()
  }
})

test('sweep: deletes consents of users identity no longer knows, keeps the rest, in batches', async () => {
  const live = [uuid(), uuid()]
  const gone = [uuid(), uuid(), uuid()]
  for (const u of [...live, ...gone]) await addConsents(u)
  const calls: string[][] = []
  const mine = new Set([...live, ...gone])
  // every id that is not one of OUR ghosts exists: the local table may hold other rows that must survive
  const existing = async (ids: string[]) => { calls.push(ids); return ids.filter(i => !gone.includes(i)) }
  // other rows in the shared table may exist: only look at our users, but the sweep covers the whole table
  const r = await sweepOrphanConsents({ pool, existingUsers: existing, batch: 2 })
  assert.ok(r.checked >= 5)
  assert.ok(calls.every(c => c.length <= 2), 'batched')
  for (const u of live) assert.equal(await consentCount(u), 2)
  for (const u of gone) assert.equal(await consentCount(u), 0)
  assert.ok(calls.flat().filter(i => mine.has(i)).length === 5, 'each of our users was checked exactly once')
  // a second run finds nothing left to delete among ours
  const again = await sweepOrphanConsents({ pool, existingUsers: async ids => ids.filter(i => !gone.includes(i)) })
  assert.equal(again.deleted, 0)
})

test('sweep: a failing or malformed identity answer deletes nothing', async () => {
  const u = uuid()
  await addConsents(u)
  await assert.rejects(sweepOrphanConsents({ pool, existingUsers: async () => { throw new Error('identity down') } }), /identity down/)
  assert.equal(await consentCount(u), 2)
  const noIdentity = new BackendClient({ env: {} as any })
  await assert.rejects(sweepOrphanConsents({ pool, existingUsers: ids => noIdentity.existingUsers(ids) }), /not configured/)
  assert.equal(await consentCount(u), 2)
})

test('sweep over HTTP: the real client asks a stub of identity, which answers with ids only', async () => {
  const live = uuid(), ghost = uuid()
  await addConsents(live); await addConsents(ghost)
  let sawToken = ''
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', d => { body += d })
    req.on('end', () => {
      sawToken = String(req.headers['x-service-token'])
      const ids: string[] = JSON.parse(body).ids
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ success: true, data: { existing: ids.filter(i => i !== ghost) } }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  try {
    const client = new BackendClient({ env: { INTERNAL_SERVICE_SECRET: 'x'.repeat(40), SERVICE_URL_IDENTITY: `http://127.0.0.1:${(server.address() as any).port}` } as any })
    // only our ghost is unknown to the stub identity; any other rows in the local table survive
    const r = await sweepOrphanConsents({ pool, existingUsers: ids => client.existingUsers(ids) })
    assert.equal(r.deleted, 2)
    assert.equal(await consentCount(live), 2)
    assert.equal(await consentCount(ghost), 0)
    assert.equal(JSON.parse(Buffer.from(sawToken.split('.')[1], 'base64url').toString()).iss, 'gateway')
  } finally {
    await new Promise<void>(r => server.close(() => r()))
  }
})

test('sweep worker: runs at startup, skips quietly when the backend link is not configured, stops cleanly', async () => {
  const u = uuid()
  await addConsents(u)
  const warnings: string[] = []
  const skipped = startOrphanConsentSweep({ pool, existingUsers: async () => [], configured: () => false, intervalMs: 60_000, log: { ...nullLog, warn: (_o, m) => warnings.push(m) } })
  await sleep(100)
  await skipped.close()
  assert.equal(await consentCount(u), 2, 'nothing deleted when not configured')
  assert.equal(warnings.length, 1)
  assert.ok(/not configured/.test(warnings[0]))

  const runs: number[] = []
  const w = startOrphanConsentSweep({ pool, existingUsers: async ids => { runs.push(ids.length); return ids }, configured: () => true, intervalMs: 100, log: nullLog })
  assert.ok(await waitFor(async () => runs.length >= 2, 3000), 'ran at startup and again on the interval')
  await w.close()
  assert.equal(await consentCount(u), 2)
})
