import 'dotenv/config'
import { buildApp } from './app.js'
import { pool } from './db/connection.js'
import { webhookWorker } from './b2b/webhooks/webhookWorker.js'
import { webhookQueue } from './b2b/webhooks/webhookManager.js'
import { startDeletionWorker } from './consent/deletion.js'
import { startPackWorker } from './packs/jobs.js'
import './packs/results.js'

const jwtSecret = process.env.JWT_SECRET
if (!jwtSecret) {
  throw new Error('JWT_SECRET environment variable is required')
}

// MOCK_MODE bypasses auth and grants admin — never allow it in production
if (process.env.NODE_ENV === 'production' && process.env.MOCK_MODE === 'true') {
  throw new Error('MOCK_MODE must not be enabled in production')
}

let shuttingDown = false

const app = await buildApp({
  jwtSecret,
  trustProxyHops: Number(process.env.TRUST_PROXY_HOPS ?? 0),
  isShuttingDown: () => shuttingDown,
})

// Its own variable: a shared .env often carries the backend's PORT=3000, and the gateway must
// never silently take the consumer API's port
const port = Number(process.env.GATEWAY_PORT ?? 3001)
app.listen({ port, host: '0.0.0.0' }, (err, address) => {
  if (err) {
    app.log.error(err)
    process.exit(1)
  }
  app.log.info(`B2B Gateway listening at ${address}`)
})

// Deletes customer data after a consent is revoked or expires (and sweeps for expiries)
const deletionWorker = await startDeletionWorker({
  info: (m) => app.log.info(m),
  error: (o, m) => app.log.error(o, m),
})
// Lending assessments and estate reports, claimed fairly across organisations
const packWorker = startPackWorker({
  info: (m) => app.log.info(m),
  warn: (o, m) => app.log.warn(o, m),
  error: (o, m) => app.log.error(o, m),
})

// Graceful shutdown: /health turns 503 first, then stop taking requests, let in-flight webhook
// deliveries finish (otherwise they stall and are re-sent to the partner), then close connections
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (shuttingDown) return
    shuttingDown = true
    app.log.info(`${signal} received, shutting down`)
    const force = setTimeout(() => process.exit(1), 25000)
    force.unref()
    await app.close().catch(() => {})
    await webhookWorker.close().catch(() => {})
    await deletionWorker.close().catch(() => {})
    await packWorker.close().catch(() => {})
    await webhookQueue.close().catch(() => {})
    await pool.end().catch(() => {})
    process.exit(0)
  })
}
