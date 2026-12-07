import 'dotenv/config'
import Fastify, { type FastifyInstance } from 'fastify'
import { buildApp } from './app.js'
import { pool } from './db/connection.js'
import { redis } from './db/redis.js'
import { closeB2BPools } from './db/tenantPool.js'
import { closeDeletionQueue, startDeletionWorker } from './consent/deletion.js'
import { initKeyProvider } from './crypto/keyProviders.js'
import { startPackWorker } from './packs/jobs.js'
import { registerRequestContext } from './http/requestContext.js'
import { registerErrorHandling } from './http/errors.js'
import { registerBuiltinChecks } from './health/builtinChecks.js'
import { registerTenancyChecks } from './health/tenancyChecks.js'
import { healthRoutes } from './health/routes.js'
import { b2bConfig } from './config/b2bConfig.js'
import './workers/processors.js'
import { startUserErasureConsumer } from './workers/userErasure.js'
import { startOrphanConsentSweep } from './workers/orphanConsents.js'
import { backendClient } from './internal/backendClient.js'
import { internalApiConfigured } from './internal/config.js'
import { resolveRole, rolePort, ROLE_TABLE, runShutdown } from './runtime/roles.js'

// GATEWAY_ROLE (or --role=<name>) selects what this process runs: all | api | console | worker.
// See docs/adr/0013-process-roles.md. Unknown values fail fast.
const role = resolveRole(process.argv.slice(2), process.env)
const spec = ROLE_TABLE[role]

const jwtSecret = process.env.JWT_SECRET
if (spec.needsJwtSecret && !jwtSecret) {
  throw new Error('JWT_SECRET environment variable is required')
}

// MOCK_MODE bypasses auth and grants admin — never allow it in production
if (process.env.NODE_ENV === 'production' && process.env.MOCK_MODE === 'true') {
  throw new Error('MOCK_MODE must not be enabled in production')
}

let shuttingDown = false
const isShuttingDown = () => shuttingDown

// Field-encryption keys (local keyring or KMS-unwrapped) before anything encrypts
await initKeyProvider()

let app: FastifyInstance
if (role === 'worker') {
  // Health only: liveness and readiness for the orchestrator; no partner or console routes
  app = Fastify({ logger: { level: b2bConfig().logLevel } })
  registerRequestContext(app)
  registerErrorHandling(app)
  registerBuiltinChecks({ pool, redis })
  registerTenancyChecks({ includePlatformChecks: false })
  await app.register(healthRoutes, { isShuttingDown, statusPage: false })
} else {
  app = await buildApp({
    jwtSecret,
    routes: spec.routes,
    statusPage: spec.statusPage,
    trustProxyHops: Number(process.env.TRUST_PROXY_HOPS ?? 0),
    isShuttingDown,
  })
}

// Own variables per role: a shared .env often carries the backend's PORT=3000, and the gateway
// must never silently take the consumer API's port
const port = rolePort(role, process.env)
app.listen({ port, host: '0.0.0.0' }, (err, address) => {
  if (err) {
    app.log.error(err)
    process.exit(1)
  }
  app.log.info(`B2B Gateway role=${role} listening at ${address}`)
})

const log = {
  info: (m: string) => app.log.info(m),
  warn: (o: object, m: string) => app.log.warn(o, m),
  error: (o: object, m: string) => app.log.error(o, m),
}
// Deletes customer data after a consent is revoked or expires (and sweeps for expiries)
const deletionWorker = spec.workers ? await startDeletionWorker(log) : undefined
// Lending assessments, estate reports and webhook deliveries, claimed fairly across organisations
const packWorker = spec.workers ? startPackWorker(log) : undefined
// Account erasure: the backend's identity service publishes an event when a user is deleted, and
// the gateway deletes its own legacy consent rows. The sweep catches whatever the event missed
// (gateway down or not yet deployed when it was published, stream trimmed).
const userErasure = spec.workers
  ? await startUserErasureConsumer({ redis, pool, log }).catch((err) => {
      log.error({ error: String(err?.message ?? err).slice(0, 200) }, 'user-erasure consumer failed to start')
      return undefined
    })
  : undefined
const orphanSweep = spec.workers
  ? startOrphanConsentSweep({
      pool, log,
      existingUsers: ids => backendClient().existingUsers(ids),
      configured: () => internalApiConfigured(),
      intervalMs: b2bConfig().orphanSweepMinutes * 60_000,
    })
  : undefined
app.log.info(`role=${role} port=${port} workers=${spec.workers ? 'on' : 'off'}`)

// Graceful shutdown: /health turns 503 first, then stop taking requests, let in-flight jobs
// finish (otherwise they stall and are re-sent to the partner), then close connections. The
// B2B pool close flushes the batched API-call meter.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (shuttingDown) return
    shuttingDown = true
    app.log.info(`${signal} received, shutting down`)
    const force = setTimeout(() => process.exit(1), 25000)
    force.unref()
    await runShutdown({
      app,
      packWorker,
      deletionWorker,
      orphanSweep,
      userErasure,
      closeDeletionQueue,
      closeB2BPools,
      endPool: () => pool.end(),
      quitRedis: () => redis.quit(),
    })
    process.exit(0)
  })
}
