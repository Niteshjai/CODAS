// Shared test harness for gateway tests (node:test, run with `npm test`).
//
// Tests run against a REAL Postgres and Redis (the same ones `npm run health-check` uses), so
// tenant isolation, row-level security and queue behaviour are exercised for real in later
// phases. To make that safe, importing this module refuses to continue unless the database is
// local, or the run is in CI, or ALLOW_REMOTE_TEST_DB=true is set explicitly.
import 'dotenv/config'
import { after } from 'node:test'
import type { FastifyInstance } from 'fastify'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres', 'db'])

export function assertSafeTestDatabase(url = process.env.DATABASE_URL): void {
  if (!url) throw new Error('DATABASE_URL is not set: tests need a local Postgres')
  let host: string
  try { host = new URL(url).hostname } catch { throw new Error('DATABASE_URL is not a valid URL') }
  if (LOCAL_HOSTS.has(host) || process.env.CI === 'true' || process.env.ALLOW_REMOTE_TEST_DB === 'true') return
  throw new Error(`Refusing to run tests against non-local database host "${host}". ` +
    'Point DATABASE_URL at a local database, or set ALLOW_REMOTE_TEST_DB=true if this really is a test database.')
}

assertSafeTestDatabase()

export const TEST_JWT_SECRET = 'test-only-jwt-secret-not-for-production'

/** Builds the real app (no listener, no queue workers) and closes everything after the file's tests. */
export async function testApp(): Promise<FastifyInstance> {
  // Call at module level (top-level await), never inside before()/test(): its after() cleanup
  // attaches to the enclosing hook and would close the app before the tests run
  const { buildApp } = await import('../app.js')
  const app = await buildApp({ jwtSecret: TEST_JWT_SECRET, logger: false })
  after(async () => {
    await app.close()
    await closeSharedConnections()
  })
  return app
}

let closed = false
/** Closes the module-level pool, Redis client and webhook queue so the test process can exit. */
export async function closeSharedConnections(): Promise<void> {
  if (closed) return
  closed = true
  const [{ pool }, { redis }, { webhookQueue }] = await Promise.all([
    import('../db/connection.js'), import('../db/redis.js'), import('../b2b/webhooks/webhookManager.js'),
  ])
  await webhookQueue.close().catch(() => {})
  await pool.end().catch(() => {})
  const { closeB2BPools } = await import('../db/tenantPool.js')
  await closeB2BPools()
  redis.disconnect()
}
