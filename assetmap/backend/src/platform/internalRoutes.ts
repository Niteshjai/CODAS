// Guarded /internal/<service>/* routes: only callers holding a valid service token (audience =
// this service) get in. User cookie auth and the per-IP rate limiter do not apply (the limiter
// skips /internal/ in httpApp.ts). The edge never forwards /internal/*.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { checkServiceToken } from './serviceToken'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'

export interface ServiceCaller {
  from: string
  onBehalfOf?: string
}

declare module 'fastify' {
  interface FastifyRequest {
    serviceCaller?: ServiceCaller
  }
}

export const internalPrefix = (service: string) => `/internal/${service}`

export async function registerInternalRoutes(
  app: FastifyInstance,
  service: string,
  fn: (scope: FastifyInstance) => void | Promise<void>,
): Promise<void> {
  await app.register(async (scope) => {
    scope.addHook('onRequest', async (request: FastifyRequest, reply) => {
      const raw = request.headers['x-service-token']
      const token = Array.isArray(raw) ? raw[0] : raw
      const r = checkServiceToken(token, service)
      if (!r.ok) {
        reply.header('cache-control', 'no-store')
        return reply.status(401).send(errorResponse(
          ERROR_CODES.SERVICE_TOKEN_INVALID,
          r.reason === 'missing' ? 'Service token required' : 'Invalid service token',
        ))
      }
      request.serviceCaller = { from: r.claims.iss, ...(r.claims.sub ? { onBehalfOf: r.claims.sub } : {}) }
    })
    await fn(scope)
  }, { prefix: internalPrefix(service) })
}

/** Registers GET /internal/<service>/health for each service. */
export async function registerInternalHealth(app: FastifyInstance, services: string[]): Promise<void> {
  for (const service of services) {
    await registerInternalRoutes(app, service, (scope) => {
      scope.get('/health', async (request) => successResponse({ service, caller: request.serviceCaller }))
    })
  }
}
