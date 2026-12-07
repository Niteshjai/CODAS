import { FastifyRequest, FastifyReply } from 'fastify'
import { Pool }                          from 'pg'
import { trustedDeviceService }          from './trustedDeviceService'
import { pool }                          from '../db/connection'

/**
 * Has this request satisfied step-up 2FA? True when the user has no 2FA, or the request carries a
 * trusted device token, or the JWT itself was 2FA-verified. This is the check behind both
 * require2FA (identity's own routes) and POST /internal/identity/step-up/verify (what other
 * services call through platform/stepUp.ts).
 */
export async function evaluateStepUp(
  dbPool: Pool,
  input: { userId: string; deviceToken?: string | null; twoFactorVerified?: boolean },
): Promise<boolean> {
  // Check if user has 2FA enabled
  const record = await dbPool.query(
    'SELECT is_enabled FROM user_two_factor WHERE user_id=$1',
    [input.userId]
  )

  // 2FA not enabled — pass through
  if (!record.rows[0]?.is_enabled) return true

  // Check for trusted device token
  if (input.deviceToken) {
    const isTrusted = await trustedDeviceService.isTrusted(dbPool, input.userId, input.deviceToken)
    if (isTrusted) return true  // trusted device — skip 2FA
  }

  // Check if current JWT itself has 2FA verified
  return !!input.twoFactorVerified
}

// Middleware: require 2FA to be completed for this request
// Reads device_token cookie or x-device-token header
export function require2FA(customPool?: Pool) {
  return async (
    request: FastifyRequest,
    reply:   FastifyReply
  ) => {
    const userId = (request as any).user?.id
    if (!userId) return reply.status(401).send({
      success:false, error:{ code:'UNAUTHENTICATED' }
    })

    const dbPool = customPool || (request.server as any).pg || pool

    const ok = await evaluateStepUp(dbPool, {
      userId,
      deviceToken: request.cookies?.['device_token'] ?? (request.headers['x-device-token'] as string),
      twoFactorVerified: (request as any).user?.twoFactorVerified,
    })
    if (ok) return

    // 2FA required but not completed
    return reply.status(403).send({
      success: false,
      error: {
        code:       'TWO_FACTOR_REQUIRED',
        message:    'This action requires 2FA verification.',
        redirectTo: '/auth/2fa-challenge'
      }
    })
  }
}
