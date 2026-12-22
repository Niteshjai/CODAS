import { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { verifyAccessToken } from '../middleware/auth'
import { pool } from '../db/connection'
import { getBenefitsView, hideCard, isBenefitCard, recordBenefitEvents, showCard } from '../accounts/benefitCards'
import { successResponse, errorResponse, ERROR_CODES } from '../utils/constants'

// Government schemes the user already pays for through their bank (PMJJBY, PMSBY, APY) or receives
// (PM-KISAN), found in their stored AA transactions, and the ones they may be missing.
// GET  /                    the checks; hidden suggestions are left out (and counted, see benefitCards.ts)
// POST /dismissals {card}   "Not for me": hide a suggestion until "Show again"
// DELETE /dismissals/:card  "Show again"
// POST /events {card, event: 'opened_link'}  the user opened the official site from a suggestion
export const benefitsRoutes: FastifyPluginAsync = async (fastify) => {
  const writeLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } }

  const badCard = (reply: FastifyReply) =>
    reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Unknown suggestion'))

  // Errors come from the database; they carry no narration
  const failed = (request: FastifyRequest, reply: FastifyReply, error: unknown, what: string) => {
    request.log.error({ err: error }, `Failed to ${what}`)
    return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, `Failed to ${what}`))
  }

  fastify.get('/', {
    preHandler: [verifyAccessToken],
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    try {
      return reply.send(successResponse(await getBenefitsView(pool, request.user!.id)))
    } catch (error) {
      return failed(request, reply, error, 'load government benefits')
    }
  })

  fastify.post<{ Body: { card?: unknown } }>('/dismissals', {
    preHandler: [verifyAccessToken],
    config: writeLimit,
  }, async (request, reply) => {
    const card = request.body?.card
    if (!isBenefitCard(card)) return badCard(reply)
    try {
      await hideCard(pool, request.user!.id, card)
      return reply.send(successResponse({ card, hidden: true }))
    } catch (error) {
      return failed(request, reply, error, 'hide the suggestion')
    }
  })

  fastify.delete<{ Params: { card: string } }>('/dismissals/:card', {
    preHandler: [verifyAccessToken],
    config: writeLimit,
  }, async (request, reply) => {
    const { card } = request.params
    if (!isBenefitCard(card)) return badCard(reply)
    try {
      await showCard(pool, request.user!.id, card)
      return reply.send(successResponse({ card, hidden: false }))
    } catch (error) {
      return failed(request, reply, error, 'show the suggestion again')
    }
  })

  fastify.post<{ Body: { card?: unknown; event?: unknown } }>('/events', {
    preHandler: [verifyAccessToken],
    config: writeLimit,
  }, async (request, reply) => {
    const { card, event } = request.body ?? {}
    if (!isBenefitCard(card)) return badCard(reply)
    // Only link opens come from the browser; views and "Not for me" are counted by the server
    if (event !== 'opened_link') return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Unknown event'))
    try {
      await recordBenefitEvents(pool, request.user!.id, [[card, 'opened_link']])
      return reply.send(successResponse({ counted: true }))
    } catch (error) {
      return failed(request, reply, error, 'count the link')
    }
  })
}
