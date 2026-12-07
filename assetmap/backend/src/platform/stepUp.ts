// Step-up 2FA for routes outside identity (nominee updates, recovery documents). The decision
// belongs to identity, which owns the two-factor tables and trusted devices; this preHandler only
// asks it (POST /internal/identity/step-up/verify) and keeps the response a route had before:
// 401 UNAUTHENTICATED without a user, 403 TWO_FACTOR_REQUIRED (with redirectTo) when step-up is
// needed and missing. It FAILS CLOSED: if identity cannot be reached the request is refused with a
// 503 envelope rather than let through.
import type { FastifyReply, FastifyRequest } from 'fastify'
import { serviceClient } from './serviceClient'
import { logger } from '../utils/logger'

export function requireStepUp(opts: { as: string } = { as: 'legacy' }) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({ success: false, error: { code: 'UNAUTHENTICATED' } })

    const deviceToken = request.cookies?.['device_token'] ?? (request.headers['x-device-token'] as string | undefined)
    let satisfied: boolean
    try {
      const r = await serviceClient.call<{ satisfied: boolean }>('identity', 'POST', '/internal/identity/step-up/verify', {
        as: opts.as, onBehalfOf: userId, timeoutMs: 3000, idempotent: true,
        body: { userId, deviceToken: deviceToken || undefined, twoFactorVerified: !!(request as any).user?.twoFactorVerified },
      })
      satisfied = r.satisfied === true
    } catch (err) {
      logger.error('Step-up check failed; refusing the request', { error: (err as Error).message })
      reply.header('Retry-After', '5')
      return reply.status(503).send({ success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable. Please try again.' } })
    }
    if (satisfied) return

    return reply.status(403).send({
      success: false,
      error: {
        code:       'TWO_FACTOR_REQUIRED',
        message:    'This action requires 2FA verification.',
        redirectTo: '/auth/2fa-challenge',
      },
    })
  }
}
