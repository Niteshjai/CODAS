import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { ApiError } from '../http/errors.js'
import { b2bConfig } from '../config/b2bConfig.js'
import { tenantContext, ENVIRONMENTS, type Environment } from '../tenancy/context.js'
import { assertOrgCanAccess } from '../tenancy/orgAccess.js'
import { csrfMatches, resolveSession, stepUpValid, SESSION_COOKIE } from './sessions.js'
import { hasPermission } from './http.js'
import { MAX_LOGO_BYTES } from './branding.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerOrgRoutes } from './routes/org.js'
import { registerIntegrationRoutes } from './routes/integration.js'
import { registerDataRoutes } from './routes/data.js'
import { registerComplianceRoutes } from './routes/compliance.js'
import { registerStatementRoutes } from './routes/statements.js'
import { parseUpload } from '../statements/multipart.js'

// The institution admin console API (/console/*). Not part of /v1 or its OpenAPI document: it is
// called only by AssetMap's console pages, with a member's session cookie instead of an API key.
//
// Every route runs this guard before its handler:
//   1. CORS: only origins in CONSOLE_ORIGINS, with credentials (none = same origin only)
//   2. state-changing requests carry X-Console-Request (a cross-site form cannot set a header)
//   3. session cookie -> live session (401 SESSION_REQUIRED)
//   4. CSRF token on state-changing requests (403 CSRF_FAILED)
//   5. the member's role grants one of the route's permissions (403 FORBIDDEN_ROLE)
//   6. environment from X-Console-Environment, checked like an API key's (org status, production
//      enabled), giving request.tenant
//   7. step-up for sensitive actions (403 STEP_UP_REQUIRED)
// Then handlers read data through the same withTenant()/RLS functions as /v1.

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])

function applyCors(req: FastifyRequest, reply: FastifyReply): boolean {
  const origin = req.headers.origin
  if (!origin || !b2bConfig().console.origins.includes(origin)) return false
  reply.header('Access-Control-Allow-Origin', origin)
  reply.header('Access-Control-Allow-Credentials', 'true')
  reply.header('Vary', 'Origin')
  return true
}

export async function consoleRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'application/octet-stream'],
    { parseAs: 'buffer', bodyLimit: MAX_LOGO_BYTES * 2 }, (_req, body, done) => done(null, body))

  // Statement uploads (multipart/form-data) only on routes that opt in with config.console.multipart. The session, CSRF and
  // role checks run in onRequest, before the body is read; busboy enforces the file limit itself.
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: b2bConfig().statements.maxFileBytes + 1024 * 1024 }, (req, body, done) => {
    if (!req.routeOptions.config?.console?.multipart) return done(Object.assign(new Error('Unsupported media type'), { statusCode: 415 }), undefined)
    parseUpload(body as Buffer, String(req.headers['content-type']), { maxFileBytes: b2bConfig().statements.maxFileBytes })
      .then(parts => done(null, parts), err => done(err as Error, undefined))
  })

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'no-store')
    return payload
  })

  // Preflight for allowed origins only
  app.options('/*', { config: { console: { public: true } } }, async (req, reply) => {
    if (!applyCors(req, reply)) return reply.status(403).send()
    return reply
      .header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE')
      .header('Access-Control-Allow-Headers', 'Content-Type, X-Console-Request, X-CSRF-Token, X-Console-Environment')
      .header('Access-Control-Max-Age', '600')
      .status(204).send()
  })

  app.addHook('onRequest', async (req, reply) => {
    applyCors(req, reply)
    if (req.method === 'OPTIONS') return
    const cfg = req.routeOptions.config?.console ?? {}
    if (!SAFE.has(req.method) && req.headers['x-console-request'] !== '1') {
      throw new ApiError(403, 'CSRF_FAILED', 'Missing X-Console-Request header')
    }
    if (cfg.public) return

    const s = await resolveSession(req.cookies?.[SESSION_COOKIE])
    if (!s) throw new ApiError(401, 'SESSION_REQUIRED', 'Your session has ended. Sign in again.')
    if (!SAFE.has(req.method) && !csrfMatches(s.sessionId, req.headers['x-csrf-token'])) {
      throw new ApiError(403, 'CSRF_FAILED', 'The security token is missing or out of date. Reload the page.')
    }
    req.consoleSession = s

    if (cfg.permission && !hasPermission(s, cfg.permission)) {
      throw new ApiError(403, 'FORBIDDEN_ROLE', `Your role (${s.role}) cannot do this`)
    }
    let env: Environment = 'sandbox'
    if (cfg.env) {
      const raw = req.headers['x-console-environment'] ?? 'sandbox'
      if (typeof raw !== 'string' || !ENVIRONMENTS.includes(raw as Environment)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'X-Console-Environment must be sandbox or production')
      }
      env = raw as Environment
      const ctx = tenantContext(s.orgId, env)
      await assertOrgCanAccess(ctx)
      req.tenant = ctx
    }
    if ((cfg.stepUp === 'always' || (cfg.stepUp === 'production' && env === 'production')) && !stepUpValid(s)) {
      throw new ApiError(403, 'STEP_UP_REQUIRED', 'Confirm with a code from your authenticator app to continue')
    }
  })

  registerAuthRoutes(app)
  registerOrgRoutes(app)
  registerIntegrationRoutes(app)
  registerDataRoutes(app)
  registerComplianceRoutes(app)
  registerStatementRoutes(app)
}
