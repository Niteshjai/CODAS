import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../app.js'
import { testApp, TEST_JWT_SECRET, closeSharedConnections } from '../testing/harness.js'
import { parseRole, resolveRole, rolePort, ROLE_TABLE, runShutdown } from './roles.js'

// Module-level, as the harness requires; the shared pools close after this file
const all = await testApp()
const api = await buildApp({ jwtSecret: TEST_JWT_SECRET, logger: false, routes: ROLE_TABLE.api.routes, statusPage: ROLE_TABLE.api.statusPage })
// No jwtSecret: only roles without the legacy routes may omit it
const consoleApp = await buildApp({ logger: false, routes: ROLE_TABLE.console.routes, statusPage: ROLE_TABLE.console.statusPage })
after(async () => { await api.close(); await consoleApp.close(); await closeSharedConnections() })

const get = (app: typeof api, url: string) => app.inject({ method: 'GET', url })

test('parseRole: default all, known roles, unknown fails fast', () => {
  assert.equal(parseRole(undefined), 'all')
  assert.equal(parseRole(''), 'all')
  for (const r of ['all', 'api', 'console', 'worker'] as const) assert.equal(parseRole(r), r)
  assert.throws(() => parseRole('consol'), /Unknown GATEWAY_ROLE/)
})

test('resolveRole: --role= beats the environment; ports per role', () => {
  assert.equal(resolveRole(['--role=worker'], { GATEWAY_ROLE: 'api' }), 'worker')
  assert.equal(resolveRole([], { GATEWAY_ROLE: 'api' }), 'api')
  assert.equal(resolveRole([], {}), 'all')
  assert.equal(rolePort('api', {}), 3001)
  assert.equal(rolePort('console', {}), 3002)
  assert.equal(rolePort('worker', {}), 3003)
  assert.equal(rolePort('console', { CONSOLE_PORT: '4002' }), 4002)
  assert.throws(() => rolePort('api', { GATEWAY_PORT: 'abc' }), /GATEWAY_PORT/)
})

test('role table: what each role serves and runs', () => {
  assert.deepEqual(ROLE_TABLE.api.routes, ['v1', 'legacy', 'docs'])
  assert.deepEqual(ROLE_TABLE.console.routes, ['console'])
  assert.deepEqual(ROLE_TABLE.worker.routes, [])
  assert.deepEqual(ROLE_TABLE.all.routes, ['v1', 'legacy', 'console', 'docs'])
  assert.deepEqual(Object.entries(ROLE_TABLE).filter(([, s]) => s.workers).map(([r]) => r), ['all', 'worker'])
  assert.deepEqual(Object.entries(ROLE_TABLE).filter(([, s]) => s.needsJwtSecret).map(([r]) => r), ['all', 'api'])
  assert.deepEqual(Object.entries(ROLE_TABLE).filter(([, s]) => s.statusPage).map(([r]) => r), ['all', 'api'])
})

test('api role: serves /v1, /docs and /status; no /console', async () => {
  assert.equal((await get(api, '/v1/openapi.json')).statusCode, 200)
  assert.equal((await get(api, '/docs')).statusCode, 200)
  assert.equal((await get(api, '/status')).statusCode, 200)
  assert.equal((await get(api, '/health/live')).statusCode, 200)
  assert.equal((await get(api, '/console/session')).statusCode, 404)
})

test('console role: serves /console and health; no /v1, /status, /docs or legacy routes', async () => {
  const s = await get(consoleApp, '/console/session')
  assert.equal(s.statusCode, 401)
  assert.equal(s.json().error.code, 'SESSION_REQUIRED')
  assert.equal((await get(consoleApp, '/health/live')).statusCode, 200)
  assert.equal((await get(consoleApp, '/health')).statusCode, 200)
  assert.equal((await get(consoleApp, '/v1/auth/check')).statusCode, 404)
  assert.equal((await get(consoleApp, '/v1/openapi.json')).statusCode, 404)
  assert.equal((await get(consoleApp, '/status')).statusCode, 404)
  assert.equal((await get(consoleApp, '/docs')).statusCode, 404)
  assert.equal((await get(consoleApp, '/b2b/v1/user/x/profile')).statusCode, 404)
})

test('legacy routes are absent from the console role but present by default', async () => {
  assert.notEqual((await get(all, '/b2b/v1/user/x/profile')).statusCode, 404)
  assert.equal((await get(consoleApp, '/b2b/v1/user/x/profile')).statusCode, 404)
  assert.equal((await get(all, '/console/session')).statusCode, 401)
})

test('jwtSecret is required only when the legacy group is included', async () => {
  await assert.rejects(buildApp({ logger: false }), /jwtSecret is required/)
  await assert.rejects(buildApp({ logger: false, routes: ['v1', 'legacy'] }), /jwtSecret is required/)
  const v1only = await buildApp({ logger: false, routes: ['v1'] })
  assert.equal((await get(v1only, '/v1/openapi.json')).statusCode, 200)
  await v1only.close()
})

test('shutdown: closes in order, meter pools before the main pool and redis, a failing step does not stop the rest', async () => {
  const order: string[] = []
  const rec = (n: string, fail = false) => async () => { order.push(n); if (fail) throw new Error('boom') }
  const ran = await runShutdown({
    app: { close: rec('app') },
    packWorker: { close: rec('pack', true) },
    deletionWorker: { close: rec('del') },
    closeDeletionQueue: rec('queue'),
    closeB2BPools: rec('b2b'),
    endPool: rec('pool'),
    quitRedis: rec('redis'),
  })
  assert.deepEqual(order, ['app', 'pack', 'del', 'queue', 'b2b', 'pool', 'redis'])
  assert.equal(ran.length, 7)
})

test('shutdown: only steps for pieces this process has', async () => {
  const order: string[] = []
  const ran = await runShutdown({
    app: { close: async () => { order.push('app') } },
    closeB2BPools: async () => { order.push('b2b') },
    endPool: async () => { order.push('pool') },
  })
  assert.deepEqual(order, ['app', 'b2b', 'pool'])
  assert.deepEqual(ran, ['app', 'b2bPools', 'pool'])
})
