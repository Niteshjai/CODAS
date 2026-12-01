import { test } from 'node:test'
import assert from 'node:assert/strict'
import { testApp } from '../testing/harness.js'
import { runHealthChecks, summarise, type HealthCheck } from './checks.js'
import { rlsRoleCheck, schemaVersionCheck } from './builtinChecks.js'
import { pool } from '../db/connection.js'

const app = await testApp()

const fake = (name: string, critical: boolean, run: HealthCheck['run']): HealthCheck => ({ name, critical, description: name, run })

test('summary: a failing critical check fails; a failing advisory check only warns', () => {
  assert.equal(summarise([{ name: 'a', critical: true, status: 'pass', durationMs: 1 }]), 'pass')
  assert.equal(summarise([{ name: 'a', critical: false, status: 'fail', durationMs: 1 }]), 'warn')
  assert.equal(summarise([{ name: 'a', critical: true, status: 'fail', durationMs: 1 }]), 'fail')
})

test('a check that throws or hangs is reported as failed, not as a crash or a hang', async () => {
  const report = await runHealthChecks({
    timeoutMs: 100,
    checks: [
      fake('throws', true, async () => { throw new Error('boom') }),
      fake('hangs', false, () => new Promise(() => {})),
      fake('ok', true, async () => ({ status: 'pass' })),
    ],
  })
  const by = Object.fromEntries(report.checks.map(c => [c.name, c]))
  assert.equal(by.throws.status, 'fail')
  assert.equal(by.hangs.status, 'fail')
  assert.match(String(by.hangs.detail), /timed out/)
  assert.equal(by.ok.status, 'pass')
  assert.equal(report.status, 'fail')
})

test('schema_version passes for an applied migration and fails for a future one', async () => {
  assert.equal((await schemaVersionCheck(pool).run()).status, 'pass')
  const future = await schemaVersionCheck(pool, '999').run()
  assert.equal(future.status, 'fail')
  assert.match(String(future.detail), /999 not applied/)
})

test('db_role_rls reports whether the connected role can bypass row-level security', async () => {
  const r = await rlsRoleCheck(pool).run()
  const role = (await pool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows[0]
  assert.equal(r.status, role.rolsuper || role.rolbypassrls ? 'warn' : 'pass')
})

test('/health/live is 200 without touching dependencies', async () => {
  const res = await app.inject({ method: 'GET', url: '/health/live' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().data.status, 'alive')
})

test('/health runs the critical checks and exposes names and statuses only', async () => {
  const res = await app.inject({ method: 'GET', url: '/health' })
  assert.equal(res.statusCode, 200)
  const data = res.json().data
  assert.equal(data.status, 'healthy')
  const names = data.checks.map((c: { name: string }) => c.name).sort()
  // tenant_db_role is critical in production only, so it is not in this development list
  assert.deepEqual(names, ['api_key_store', 'database', 'redis', 'rls_coverage', 'schema_version', 'tenant_role_confined'])
  for (const c of data.checks) assert.deepEqual(Object.keys(c).sort(), ['name', 'status'])
  assert.ok(!res.body.includes('latest'), 'no migration filenames in the public body')
})
