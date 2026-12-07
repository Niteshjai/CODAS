// Commerce's part of the notification feed: /internal/commerce/users/:id/feed returns a
// feed-ready "support replied" item per ticket waiting on the user, built from commerce's own
// support tables. Guarded by the service-token hook in platform/internalRoutes.ts.
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { FeedItem, fingerprint, isMissingRelation, toWire } from '../shared/feedItem'

const IdParam = z.object({ id: z.string().uuid() })

export async function supportItems(db: Pool, userId: string): Promise<FeedItem[]> {
  // A ticket needs the user when support's reply is the latest human message on it
  const r = await db.query(`
    SELECT t.id, t.reference, t.subject, t.status, m.id AS message_id, m.body, m.created_at
      FROM support_tickets t
      JOIN LATERAL (
        SELECT id, sender, body, created_at FROM support_messages
         WHERE ticket_id = t.id AND sender IN ('user','agent')
         ORDER BY created_at DESC LIMIT 1
      ) m ON true
     WHERE t.user_id = $1 AND t.status <> 'closed'
       AND (m.sender = 'agent' OR t.status = 'awaiting_user')
     ORDER BY m.created_at DESC
     LIMIT 10
  `, [userId])
  return r.rows.map((row): FeedItem => {
    const snippet = String(row.body ?? '').replace(/\s+/g, ' ').trim()
    return {
      id: `action:support-reply:${fingerprint([row.message_id])}`,
      kind: 'action',
      severity: 'info',
      title: `Support replied on ${row.reference}`,
      body: `${row.subject}: “${snippet.length > 110 ? `${snippet.slice(0, 107)}…` : snippet}”`,
      createdAt: new Date(row.created_at),
      actionLabel: 'Open ticket',
      actionUrl: '/help#tickets-heading',
      source: 'support',
    }
  })
}

export async function registerCommerceFeedRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'commerce', (scope) => {
    scope.get('/users/:id/feed', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      try {
        return successResponse({ items: toWire(await supportItems(pool, p.data.id)) })
      } catch (err) {
        if (isMissingRelation(err)) return successResponse({ items: [] }) // feature migration not applied
        throw err
      }
    })
  })
}
