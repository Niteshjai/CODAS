// Identity's part of the notification feed: /internal/identity/users/:id/audit-activity returns the
// user's recent audit-log entries as raw facts (identity owns the log viewer). accounts decides
// which actions are shown and how they read (its activity copy); `exclude` lists the actions it
// never shows, so they are not even sent. Guarded by the service-token hook in
// platform/internalRoutes.ts. Entries carry the IP and user agent, which accounts masks before
// anything reaches the client; neither is ever logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { isMissingRelation } from '../shared/feedItem'

const IdParam = z.object({ id: z.string().uuid() })
const ActivityQuery = z.object({ exclude: z.string().max(2000).optional() })

export async function registerIdentityFeedRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'identity', (scope) => {
    scope.get('/users/:id/audit-activity', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = ActivityQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const exclude = (q.data.exclude ?? '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 100)
      try {
        const r = await pool.query(`
          SELECT id, action::text AS action, entity_type, metadata, host(ip_address) AS ip, user_agent, timestamp
            FROM audit_logs
           WHERE user_id = $1 AND timestamp > NOW() - INTERVAL '30 days'
             AND NOT (action::text = ANY($2))
           ORDER BY timestamp DESC
           LIMIT 80
        `, [p.data.id, exclude])
        return successResponse({
          entries: r.rows.map((row: any) => ({
            id: String(row.id),
            action: row.action as string,
            entityType: (row.entity_type ?? null) as string | null,
            metadata: (row.metadata ?? null) as Record<string, any> | null,
            ip: (row.ip ?? null) as string | null,
            userAgent: (row.user_agent ?? null) as string | null,
            timestamp: new Date(row.timestamp).toISOString(),
          })),
        })
      } catch (err) {
        if (isMissingRelation(err)) return successResponse({ entries: [] })
        throw err
      }
    })
  })
}
