import type { FastifyInstance } from 'fastify'
import { runHealthChecks } from './checks.js'

// /health/live  — process is up; no dependency checks (use for container liveness)
// /health       — critical dependencies; 503 when any fails (use for readiness / load balancer)
// The public body lists check names and statuses only: no hosts, roles, versions or errors.
export async function healthRoutes(app: FastifyInstance, opts: { isShuttingDown: () => boolean }): Promise<void> {
  app.get('/health/live', async (_request, reply) => {
    const down = opts.isShuttingDown()
    return reply.status(down ? 503 : 200).send({ success: true, data: { status: down ? 'shutting_down' : 'alive' } })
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
