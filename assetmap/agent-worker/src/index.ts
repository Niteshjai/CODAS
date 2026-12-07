// Validate env *before* importing anything that touches Postgres/Redis.
// Static imports are hoisted, so modules that connect are imported dynamically
// after the check.

const REQUIRED_ENV = ['DATABASE_URL', 'REDIS_URL', 'ENCRYPTION_KEY']

/** worker.close() waits for in-flight jobs; cap it so the platform's kill timeout is not hit. */
const SHUTDOWN_GRACE_MS = 25_000
/** pool.end() waits for checked-out clients (a run still in flight after a forced close). */
const CLOSE_CONNECTIONS_MS = 2_000
/** Absolute cap from the signal to process exit, whatever is still pending. */
const SHUTDOWN_HARD_MS = 28_000

async function main(): Promise<void> {
  const missing = REQUIRED_ENV.filter(key => !process.env[key]?.trim())
  if (missing.length > 0) {
    console.error(`[Startup] Missing required env vars: ${missing.join(', ')}`)
    process.exit(1)
  }

  const { getKey } = await import('./utils/encryption')
  try {
    getKey()
  } catch (err: any) {
    console.error(`[Startup] ${err.message}`)
    process.exit(1)
  }

  const { config }                             = await import('./config')
  const { aiAvailable }                        = await import('./agent/ai')
  const { getPool, closeConnections }          = await import('./db/connections')
  const { setupSchedulers, getSchedulerQueue } = await import('./agent/queue/agentScheduler')
  const { startSchedulerWorker, sweepStaleRuns } = await import('./agent/queue/schedulerWorker')
  const { startAgentWorker }                   = await import('./agent/queue/agentWorker')
  const { getAgentQueue }                      = await import('./agent/queue/agentQueue')
  const { startHeartbeat }                     = await import('./heartbeat')

  // Fail fast if the schema the worker needs is missing (migrations 032 + 034)
  try {
    await getPool().query(`SELECT fingerprint FROM asset_anomalies LIMIT 0`)
    await getPool().query(`SELECT 1 FROM agent_runs LIMIT 0`)
  } catch (err: any) {
    console.error(`[Startup] Database not ready (apply backend migrations 032 and 034): ${err.message}`)
    await closeConnections()
    process.exit(1)
  }

  // Missing key → deterministic mode (warns once)
  aiAvailable()

  await setupSchedulers()
  // Repair runs a previous worker left 'running' (or 'queued' without a job) now, rather
  // than at the next hourly sweep; never fatal.
  await sweepStaleRuns().catch((err: any) => console.error(`[Startup] Stale-run sweep failed: ${err.message}`))
  const schedulerWorker = startSchedulerWorker()
  const agentWorker     = startAgentWorker()
  const stopHeartbeat   = startHeartbeat([agentWorker, schedulerWorker])

  console.log(
    `[Startup] AssetMap agent worker running (concurrency ${config.concurrency()}, ` +
    `pool ${config.pgPoolMax()}, external sources ${config.externalSourcesEnabled() ? 'on' : 'off'}, ` +
    `heartbeat ${config.heartbeatFile()})`,
  )
  // Unclaimed-asset findings (legacy) and the PAN (identity) come over the backend's internal API.
  // Without the shared secret or an address every run ends `partial` for that source, so say it loudly.
  const missingInternal = [
    !config.internalSecret() && 'INTERNAL_SERVICE_SECRET',
    !config.serviceUrl('legacy') && 'BACKEND_INTERNAL_URL (or SERVICE_URL_LEGACY)',
  ].filter(Boolean)
  if (missingInternal.length) {
    console.error(
      `[Startup] Internal backend API not configured (${missingInternal.join(', ')}): the unclaimed-asset ` +
      'source will fail and runs will end partial. Set the same INTERNAL_SERVICE_SECRET as the backend.',
    )
  }

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[Shutdown] ${signal} received — no new jobs; finishing in-flight runs (max ${SHUTDOWN_GRACE_MS / 1000}s)`)
    stopHeartbeat()
    // Whatever hangs below (a forced-closed run still holding its pg client keeps
    // pool.end() waiting), exit before the platform's kill timeout.
    setTimeout(() => {
      console.warn('[Shutdown] Hard deadline reached; exiting')
      process.exit(1)
    }, SHUTDOWN_HARD_MS).unref()

    const graceful = Promise.allSettled([agentWorker.close(), schedulerWorker.close()])
    const timedOut = await Promise.race([
      graceful.then(() => false),
      new Promise<boolean>(resolve => setTimeout(() => resolve(true), SHUTDOWN_GRACE_MS).unref()),
    ])
    if (timedOut) {
      // In-flight runs are retried by BullMQ (stalled-job recovery) on the next start
      console.warn('[Shutdown] Grace period over; forcing workers closed')
      await Promise.allSettled([agentWorker.close(true), schedulerWorker.close(true)])
    }

    await Promise.allSettled([getAgentQueue().close(), getSchedulerQueue().close()])
    const closed = await Promise.race([
      closeConnections().then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), CLOSE_CONNECTIONS_MS).unref()),
    ])
    // An abandoned in-flight run is retried by BullMQ (stalled-job recovery) on the next start
    console.log(closed ? '[Shutdown] Clean exit' : '[Shutdown] Connections still busy; exiting anyway')
    process.exit(0)
  }

  process.on('SIGINT',  () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

main().catch(err => {
  console.error('[Startup] Fatal error:', err instanceof Error ? err.message : err)
  process.exit(1)
})
