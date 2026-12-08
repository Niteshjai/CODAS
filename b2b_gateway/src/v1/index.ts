import type { FastifyInstance } from 'fastify'
import { applyV1Pipeline } from './pipeline.js'
import { envPrefix } from '../auth/apiKeyFormat.js'
import { registerCustomerRoutes } from './customers.js'
import { registerSandboxRoutes } from './sandbox.js'
import { registerDataRoutes } from './data.js'
import { registerUsageRoutes } from './usage.js'
import { registerPackRoutes } from './packs.js'
import { registerWebhookRoutes } from './webhooks.js'
import { registerComplianceRoutes } from './compliance.js'
import { registerBillingRoutes } from './billing.js'
import { registerStatementRoutes } from './statements.js'
import { captureRoutes, registerOpenApiRoute } from './openapi.js'
import { successOf } from './schemas.js'
import { SCOPES } from '../auth/apiKeyFormat.js'

// The versioned institution API. Every route registered inside this plugin runs the full
// pipeline (authentication, allowlist, org status, signing, scope, rate limit, idempotency).
// Resource routes are added per phase (customers.ts: customers, consents, data push, holdings).
export async function v1Routes(app: FastifyInstance): Promise<void> {
  const routes = captureRoutes(app)          // first: records every route below for the OpenAPI document
  applyV1Pipeline(app)

  // Lets an integration confirm its key, environment, scopes and limits in one call
  app.get('/auth/check', {
    schema: {
      operationId: 'checkAuth', summary: 'Check an API key', tags: ['Account'],
      description: 'The organisation, environment, scopes and settings of the calling key. Any scope.',
      response: {
        200: successOf({
          type: 'object', required: ['organizationId', 'environment', 'keyId', 'keyPrefix', 'scopes', 'expiresAt', 'signingRequired', 'ipAllowlist'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' }, environment: { enum: ['sandbox', 'production'] }, keyId: { type: 'string', format: 'uuid' },
            keyPrefix: { type: 'string' }, scopes: { type: 'array', items: { enum: [...SCOPES] } }, expiresAt: { type: 'string', format: 'date-time' },
            signingRequired: { type: 'boolean' }, ipAllowlist: { type: 'array', items: { type: 'string' } },
          },
        }),
      },
    },
  }, async (req) => {
    const p = req.principal!
    return {
      success: true,
      data: {
        organizationId: p.orgId,
        environment: p.environment,
        keyId: p.keyId,
        keyPrefix: `${envPrefix(p.environment)}_${p.publicId}`,
        scopes: p.scopes,
        expiresAt: p.record.expiresAt,
        signingRequired: p.record.signingRequired,
        ipAllowlist: p.record.ipAllowlist,
      },
    }
  })

  registerCustomerRoutes(app)
  registerDataRoutes(app)
  registerStatementRoutes(app)
  registerPackRoutes(app)
  registerWebhookRoutes(app)
  registerComplianceRoutes(app)
  registerBillingRoutes(app)
  registerUsageRoutes(app)
  registerSandboxRoutes(app)
  registerOpenApiRoute(app, routes)
}
