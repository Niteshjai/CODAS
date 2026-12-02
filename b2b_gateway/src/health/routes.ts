import type { FastifyInstance } from 'fastify'
import { runHealthChecks } from './checks.js'
import { currentStatus, maintenanceStatus, STATUS_CACHE_SECONDS } from './status.js'

// /health/live  — process is up; no dependency checks (use for container liveness)
// /health       — critical dependencies; 503 when any fails (use for readiness / load balancer)
// /status       — public status-page data: components and their status, cached (see status.ts)
// The public bodies list names and statuses only: no hosts, roles, versions, counts or errors.
export async function healthRoutes(app: FastifyInstance, opts: { isShuttingDown: () => boolean; statusPage?: boolean }): Promise<void> {
  app.get('/health/live', async (_request, reply) => {
    const down = opts.isShuttingDown()
    return reply.status(down ? 503 : 200).send({ success: true, data: { status: down ? 'shutting_down' : 'alive' } })
  })

  // Always 200 while the process answers: the body carries the status, so a status page can show
  // an outage instead of treating it as "page unavailable"
  if (opts.statusPage !== false) app.get('/status', async (_request, reply) => {
    // While this instance drains for a restart it reports maintenance without touching the pools
    const page = opts.isShuttingDown() ? maintenanceStatus() : await currentStatus()
    return reply
      .header('Cache-Control', `public, max-age=${STATUS_CACHE_SECONDS}`)
      .header('Access-Control-Allow-Origin', '*')
      .send({ success: true, data: page })
  })

  app.get('/health', async (_request, reply) => {
    if (opts.isShuttingDown()) {
      return reply.status(503).send({ success: true, data: { status: 'shutting_down', checks: [] } })
    }
    const report = await runHealthChecks({ criticalOnly: true })
    return reply.status(report.status === 'fail' ? 503 : 200).send({
      success: true,
      data: {
        status: report.status === 'fail' ? 'unhealthy' : 'healthy',
        checks: report.checks.map(c => ({ name: c.name, status: c.status })),
        checkedAt: new Date().toISOString(),
      },
    })
  })
}
