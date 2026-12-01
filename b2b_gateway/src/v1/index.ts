import type { FastifyInstance } from 'fastify'
import { applyV1Pipeline } from './pipeline.js'
import { envPrefix } from '../auth/apiKeyFormat.js'

// The versioned institution API. Every route registered inside this plugin runs the full
// pipeline (authentication, allowlist, org status, signing, scope, rate limit, idempotency).
// Resource routes (customers, consents, data, ...) arrive in later phases.
export async function v1Routes(app: FastifyInstance): Promise<void> {
  applyV1Pipeline(app)

  // Lets an integration confirm its key, environment, scopes and limits in one call
  app.get('/auth/check', async (req) => {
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
}
