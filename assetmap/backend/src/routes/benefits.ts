import { FastifyPluginAsync } from 'fastify'
import { verifyAccessToken } from '../middleware/auth'
import { pool } from '../db/connection'
import { getGovtBenefits } from '../accounts/govtBenefits'
import { successResponse, errorResponse, ERROR_CODES } from '../utils/constants'

// Government schemes the user already pays for through their bank (PMJJBY, PMSBY, APY),
// found in their stored AA transactions. Read-only; nothing is stored.
export const benefitsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/', {
    preHandler: [verifyAccessToken],
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    try {
      return reply.send(successResponse(await getGovtBenefits(pool, request.user!.id)))
    } catch (error) {
      // The error is from the database; it carries no narration
      request.log.error({ err: error }, 'Failed to load government benefits')
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'Failed to load government benefits'))
    }
  })
}
