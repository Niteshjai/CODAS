import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ApiError } from '../http/errors.js'
import { redis, withRedisDeadline } from '../db/redisSafe.js'
import { listSandboxCustomers, seedSandbox } from '../sandbox/seed.js'

// Sandbox helpers for integrators. Both exist only for sandbox keys.
//   GET  /v1/sandbox/personas  the synthetic personas and demo customers, with their customer and consent ids
//   POST /v1/sandbox/reset     restore every persona to a freshly generated state (consent:write)

function sandboxOnly(req: FastifyRequest): void {
  if (req.tenant!.environment !== 'sandbox') {
    throw new ApiError(403, 'SANDBOX_ONLY', 'This endpoint exists only in the sandbox. Use an am_test_ key.')
  }
}

const RESET_INTERVAL_S = 60

export function registerSandboxRoutes(app: FastifyInstance): void {
  app.get('/sandbox/personas', async (req) => {
    sandboxOnly(req)
    return { success: true, data: await listSandboxCustomers(req.tenant!) }
  })

  app.post('/sandbox/reset', { config: { scopes: ['consent:write'] } }, async (req) => {
    sandboxOnly(req)
    // Seeding regenerates every persona: at most once a minute per org (skipped if Redis is down)
    const first = await withRedisDeadline(() => redis.set(`b2b:sandbox-reset:${req.tenant!.orgId}`, '1', 'EX', RESET_INTERVAL_S, 'NX'))
    if (first === null) {
      throw new ApiError(429, 'SANDBOX_RESET_THROTTLED', `The sandbox can be reset once every ${RESET_INTERVAL_S} seconds`)
    }
    const r = await seedSandbox(req.tenant!.orgId)
    return {
      success: true,
      data: { asOf: r.asOf, seedVersion: r.seedVersion, customers: r.customers.map(c => ({ personaId: c.personaId, customerId: c.customerId, consents: c.consents, ingested: c.ingested ?? null })) },
    }
  })
}
