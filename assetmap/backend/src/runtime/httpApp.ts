// The shared HTTP application: the plugin stack, error handling and health routes that every API
// process needs, plus the routes of whichever services it serves. `all` is today's single process;
// `['identity']` is one split service. Building does not listen: index.ts (and tests) decide that.
import { isEntitlementsUnavailable } from '../platform/entitlements';
import Fastify, { FastifyInstance } from 'fastify'
import helmet from '@fastify/helmet'
import cors from '@fastify/cors'
import rateLimit from '@fastify/rate-limit'
import jwt from '@fastify/jwt'
import multipart from '@fastify/multipart'
import fastifyCookie from '@fastify/cookie'

import { pool, redis, checkDatabaseHealth, checkRedisHealth } from '../db/connection'
import { normalizeIp } from '../utils/clientIp'
import { logger } from '../utils/logger'
import { isShuttingDown } from '../utils/lifecycle'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { env } from '../config/env'
import { registeredServices, internalRoutesOf, registerServiceRoutes } from './registry'
import { registerInternalHealth } from '../platform/internalRoutes'
import { setLocalApp } from '../platform/serviceClient'
import { registerPrelaunchGate } from '../platform/prelaunchGate'

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: {
      sub: string;
      role: string;
      sessionId: string;
      type: string;
      twoFactorVerified?: boolean;
    };
    user: {
      id: string;
      role: string;
      sessionId: string;
      twoFactorVerified?: boolean;
    };
  }
}

export interface BuildApiAppOptions {
  /** 'all' (every service, one process) or the names of the API services to serve */
  services: 'all' | string[]
  /** Fastify request logging; default true */
  logger?: boolean
  /** Called for every route as it is registered (tests use it to compare routes with prefixes) */
  onRoute?: (route: { method: string | string[]; url: string }) => void
}

/**
 * Proxy hops to trust. Behind Azure App Service / a load balancer, trust exactly N hops so
 * request.ip is the real client (rate limits, audit IPs) and spoofed X-Forwarded-For entries are
 * ignored. In split mode the API services sit behind the edge router, which is itself behind the
 * platform's proxy, so they need ONE MORE hop than the edge (see docs/service-architecture.md).
 */
function trustProxyHops(): number {
  return parseInt(process.env.TRUST_PROXY_HOPS || (process.env.NODE_ENV === 'production' ? '1' : '0'), 10) || 0
}

async function registerPlugins(app: FastifyInstance): Promise<void> {
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameSrc: ["'none'"],
        objectSrc: ["'none'"]
      }
    }
  });

  await app.register(cors, {
    origin: env.FRONTEND_URL,
    credentials: true,
    // The SPA (Static Web Apps) and the API (App Service) are different origins in production,
    // so preflights must allow every method the SPA uses; the plugin's default is GET/HEAD/POST,
    // which silently blocked every PATCH, PUT and DELETE outside the local Vite proxy.
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // retry-after: the SPA reads it on 429s
    exposedHeaders: ['x-access-token', 'x-refresh-token', 'retry-after']
  });
  // General per-IP limit. In production the counters live in Redis so every instance shares
  // them; if Redis is briefly unreachable requests are allowed rather than failed.
  // Must be registered before the routes: a per-route `config.rateLimit` only takes effect when
  // the plugin is already there, and is otherwise silently ignored.
  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
    keyGenerator: (req) => normalizeIp(req.ip) ?? req.ip,
    // Service-to-service calls are authenticated by service tokens, not limited per IP
    allowList: (req) => req.url.startsWith('/internal/'),
    ...(process.env.NODE_ENV === 'production' ? { redis, skipOnError: true, nameSpace: 'rl:' } : {}),
  });

  await app.register(fastifyCookie, {
    secret: env.COOKIE_SECRET, // for cookie signature
    hook: 'onRequest'
  });
  // After the cookie plugin, which parses the unlock cookie it reads
  registerPrelaunchGate(app);

  await app.register(jwt, {
    secret: { private: env.JWT_PRIVATE_KEY, public: env.JWT_PUBLIC_KEY },
    sign: { algorithm: 'RS256' },
    verify: { algorithms: ['RS256'] },
    cookie: {
      cookieName: 'access_token',
      signed: false,
    },
  });

  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024 } });
}

function setErrorHandling(app: FastifyInstance): void {
  // Global error handler
  app.setErrorHandler((err, request, reply) => {
    const error = err as Record<string, any>;
    if (error.validation) {
      reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, error.message));
      return;
    }
    // Handle empty JSON body errors from Fastify's parser
    if (error.message?.includes('Body cannot be empty')) {
      reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Request body is required'));
      return;
    }
    // Client errors raised by Fastify/plugins (429 rate limit, 413 too large, 415, 404…) keep their
    // status — otherwise every rate-limited request surfaced as a 500 "something went wrong"
    const status = Number(error.statusCode);
    if (status >= 400 && status < 500) {
      const message = status === 429
        ? 'Too many requests. Please wait a moment and try again.'
        : (typeof error.message === 'string' && error.message) || 'Request could not be processed';
      reply.status(status).send(errorResponse(status === 429 ? ERROR_CODES.RATE_LIMITED : ERROR_CODES.VALIDATION_ERROR, message));
      return;
    }
    // Commerce (plan gates, quotas) unreachable: fail closed with 503, never a 402 upgrade prompt
    if (isEntitlementsUnavailable(err)) {
      logger.warn('Commerce unavailable', { url: request.url.split('?')[0], error: error.message });
      reply.status(503).send(errorResponse(ERROR_CODES.SERVICE_UNAVAILABLE, 'Plan service temporarily unavailable. Please try again shortly.'));
      return;
    }
    logger.error('Unhandled error', { error: error.stack || error.message });
    reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'));
  });

  // Many route catch blocks return `(error as Error).message` with a 500, which leaks driver,
  // SQL and upstream-API text to clients. Replace any 5xx message with a generic one (the
  // original is logged); 4xx messages are authored for users and pass through unchanged.
  app.addHook('onSend', async (request, reply, payload) => {
    if (reply.statusCode < 500 || typeof payload !== 'string') return payload;
    try {
      const body = JSON.parse(payload);
      if (body?.error && typeof body.error === 'object' && body.error.message) {
        logger.error('5xx response', { url: request.url.split('?')[0], status: reply.statusCode, error: body.error.message });
        body.error.message = 'Something went wrong. Please try again.';
        return JSON.stringify(body);
      }
    } catch {
      // non-JSON payload: leave as is
    }
    return payload;
  });
}

function registerHealthRoutes(app: FastifyInstance): void {
  // Liveness: is the process up? No dependency checks, so a DB/Redis blip doesn't make the
  // platform restart every instance at once. Point the App Service health check here.
  app.get('/api/health/live', async (_request, reply) => {
    reply.status(isShuttingDown() ? 503 : 200).send(successResponse({ status: isShuttingDown() ? 'shutting_down' : 'alive' }));
  });

  // Readiness: can this instance serve traffic right now? 503 while draining or when a dependency is down.
  app.get('/api/health', async (request, reply) => {
    if (isShuttingDown()) {
      return reply.status(503).send(successResponse({ status: 'shutting_down', timestamp: new Date().toISOString() }));
    }
    const [dbHealthy, redisHealthy] = await Promise.all([
      checkDatabaseHealth(),
      checkRedisHealth(),
    ]);

    const status = dbHealthy && redisHealthy ? 200 : 503;

    reply.status(status).send(
      successResponse({
        status: status === 200 ? 'healthy' : 'degraded',
        timestamp: new Date().toISOString(),
        services: {
          database: dbHealthy ? 'connected' : 'disconnected',
          redis: redisHealthy ? 'connected' : 'disconnected',
        },
        // waiting > 0 for long means the pool is saturated (slow queries or too small PG_POOL_MAX)
        dbPool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
      })
    );
  });
}

export async function buildApiApp(opts: BuildApiAppOptions): Promise<FastifyInstance> {
  const hops = trustProxyHops()
  const app = Fastify({
    trustProxy: (_address: string, hop: number) => hop < hops,
    logger: opts.logger === false ? false : {
      level: 'info',
      serializers: {
        req(req) {
          return {
            method: req.method,
            url: req.url,
            // NEVER log Authorization header or any PII
          };
        }
      }
    }
  })

  if (opts.onRoute) {
    const cb = opts.onRoute
    app.addHook('onRoute', (route) => cb({ method: route.method, url: route.url }))
  }

  const services = opts.services === 'all' ? registeredServices() : opts.services

  // Error handler and onSend hook first, as before: route plugins registered later inherit them
  setErrorHandling(app)
  await registerPlugins(app)
  registerHealthRoutes(app)
  await registerServiceRoutes(app, services)
  await registerInternalHealth(app, services)
  for (const name of services) {
    for (const register of internalRoutesOf(name)) await register(app)
  }
  setLocalApp(app, services)
  return app
}
