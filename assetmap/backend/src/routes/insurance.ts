import { FastifyPluginAsync } from 'fastify'
import { verifyAccessToken } from '../middleware/auth'
import { pool } from '../db/connection'
import { insuranceGapFinder } from '../services/insuranceGapFinder'
import { listUserPolicies, ENDING_SOON_DAYS, PREMIUM_DUE_DAYS } from '../services/insurancePolicies'
import { successResponse, errorResponse, ERROR_CODES } from '../utils/constants'
import { InsuranceAnalyzeSchema } from '../utils/validators'
import { requireFeature } from '../platform/entitlements'

export const insuranceRoutes: FastifyPluginAsync = async (fastify, opts) => {
  fastify.get('/latest', {
    preHandler: [verifyAccessToken]
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const latest = await insuranceGapFinder.getLatestAnalysis(pool, userId)
      return reply.send(successResponse(latest))
    } catch (error) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'Failed to fetch latest analysis'))
    }
  })

  // Stored policies (masked numbers), renewal/nominee flags and live cover-vs-need
  fastify.get('/policies', {
    preHandler: [verifyAccessToken]
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const [policies, coverVsNeed] = await Promise.all([
        listUserPolicies(pool, userId),
        insuranceGapFinder.getCoverVsNeed(pool, userId),
      ])
      return reply.send(successResponse({
        policies,
        coverVsNeed,
        renewalWindows: { endingSoonDays: ENDING_SOON_DAYS, premiumDueDays: PREMIUM_DUE_DAYS },
      }))
    } catch (error) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'Failed to fetch policies'))
    }
  })

  fastify.post('/analyze', {
    schema: { body: InsuranceAnalyzeSchema },
    preHandler: [verifyAccessToken, requireFeature('insurance_gap', { as: 'accounts' })],
    config: { rateLimit: { max: 10, timeWindow: '1 hour' } }
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const body = request.body as Record<string, any>
      const profile = body.profile

      const result = await insuranceGapFinder.analyzeGaps(pool, userId, profile)
      return reply.send(successResponse(result))
    } catch (error) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'Failed to analyze insurance gaps'))
    }
  })

  fastify.post('/affiliate-click', {
    preHandler: [verifyAccessToken, requireFeature('insurance_gap', { as: 'accounts' })],
    config: { rateLimit: { max: 50, timeWindow: '1 hour' } }
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const body = request.body as Record<string, any>
      const { partner, productType } = body
      await insuranceGapFinder.trackAffiliateClick(pool, userId, partner, productType)
      return reply.send(successResponse({ success: true }))
    } catch (error) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'Failed to track affiliate click'))
    }
  })
}
