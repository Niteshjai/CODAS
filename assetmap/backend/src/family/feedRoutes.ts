// Family's part of the notification feed: /internal/family/users/:id/feed returns a feed-ready
// "you were invited" item per pending family-vault invitation addressed to the user. Guarded by
// the service-token hook in platform/internalRoutes.ts.
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { FeedItem, fingerprint, formatDate, isMissingRelation, toWire } from '../shared/feedItem'
import { familyVault } from './familyVault'

const IdParam = z.object({ id: z.string().uuid() })

export async function familyInviteItems(db: Pool, userId: string): Promise<FeedItem[]> {
  const invites = await familyVault.listMyInvitations(db, userId)
  return invites.map((inv: any): FeedItem => ({
    id: `action:family-invite:${fingerprint([inv.inviteId])}`,
    kind: 'action',
    severity: 'info',
    title: `${inv.inviterName} invited you to ${inv.vaultName}`,
    body: `Join their family vault${inv.relationship ? ` as their ${String(inv.relationship).replace(/_/g, ' ')}` : ''}. The invitation expires on ${formatDate(inv.expiresAt)}.`,
    createdAt: new Date(inv.invitedAt),
    actionLabel: 'View invitation',
    actionUrl: '/dashboard?tab=family',
    source: 'family',
  }))
}

export async function registerFamilyFeedRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'family', (scope) => {
    scope.get('/users/:id/feed', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      try {
        return successResponse({ items: toWire(await familyInviteItems(pool, p.data.id)) })
      } catch (err) {
        if (isMissingRelation(err)) return successResponse({ items: [] }) // feature migration not applied
        throw err
      }
    })
  })
}
