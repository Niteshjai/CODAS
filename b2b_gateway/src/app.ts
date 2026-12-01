import Fastify, { type FastifyInstance } from 'fastify'
import fastifyJwt from '@fastify/jwt'
import fastifyCookie from '@fastify/cookie'
import { pool } from './db/connection.js'
import { redis } from './db/redis.js'
import { b2bRoutes } from './routes/b2b.js'
import { genRequestId, registerRequestContext } from './http/requestContext.js'
import { registerErrorHandling } from './http/errors.js'
import { registerBuiltinChecks } from './health/builtinChecks.js'
import { registerTenancyChecks } from './health/tenancyChecks.js'
import { b2bConfig } from './config/b2bConfig.js'
import { healthRoutes } from './health/routes.js'
import { v1Routes } from './v1/index.js'
import { consoleRoutes } from './console/index.js'

export interface AppOptions {
  jwtSecret: string
  /** Number of reverse-proxy hops to trust for request.ip (0 = use the socket address) */
  trustProxyHops?: number
  logger?: boolean
  isShuttingDown?: () => boolean
}

/**
 * Builds the gateway without listening or starting queue workers, so tests can drive the real
 * app through app.inject(). server.ts adds the listener, the webhook worker and shutdown.
 */
export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  // Fail fast on missing or invalid institution-platform configuration (keys, tenant DB URL)
  b2bConfig()
  const hops = opts.trustProxyHops ?? 0
  const app = Fastify({
    logger: opts.logger === false ? false : {
      // Credentials never reach the logs, even if a serializer starts logging headers
      redact: ['req.headers["x-api-key"]', 'req.headers.authorization', 'req.headers.cookie',
               'req.headers["x-assetmap-signature"]'],
    },
    trustProxy: Number.isInteger(hops) && hops > 0 ? hops : false,
    genReqId: genRequestId,
    // Our genReqId reads and validates X-Request-Id itself; Fastify must not trust it raw.
    // Log lines carry the ID under Fastify's default `reqId` label.
    requestIdHeader: false,
  })

  registerRequestContext(app)
  registerErrorHandling(app)

  await app.register(fastifyCookie)
  await app.register(fastifyJwt, { secret: opts.jwtSecret })
  app.decorate('pg', pool)

  registerBuiltinChecks({ pool, redis })
  // The audit-chain sweep is a platform check: it runs from `npm run health-check`, not per request
  registerTenancyChecks({ includePlatformChecks: false })
  await app.register(healthRoutes, { isShuttingDown: opts.isShuttingDown ?? (() => false) })
  await app.register(b2bRoutes)
  await app.register(v1Routes, { prefix: '/v1' })
  // Admin console API (member sessions, not API keys): see src/console/index.ts and ADR 0011
  await app.register(consoleRoutes, { prefix: '/console' })

  return app
}
