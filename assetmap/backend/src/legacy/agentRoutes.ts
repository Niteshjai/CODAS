// Legacy's internal API for the asset-orchestration agent worker (a separate package that is part
// of the accounts service and cannot import backend code): /internal/legacy/users/:id/unclaimed-assets
// and /internal/legacy/unclaimed-assets/activity. Only the worker's service identity may call them.
// Folio / member references stay encrypted as stored; the worker decrypts with the shared
// ENCRYPTION_KEY. Bodies are never logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'

/** Service identities allowed to read the agent feeds (the worker signs its tokens as this). */
export const AGENT_CALLERS: readonly string[] = ['agent-worker']

const IdParam = z.object({ id: z.string().uuid() })
const ActivityQuery = z.object({
  after: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(2000),
})

const forbidden = (reply: any) =>
  reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read agent feeds'))

export async function registerLegacyAgentRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'legacy', (scope) => {

    // Every stored unclaimed-asset finding of the user, newest first (the worker keeps the newest per holding)
    scope.get('/users/:id/unclaimed-assets', async (request, reply) => {
      if (!AGENT_CALLERS.includes(request.serviceCaller?.from ?? '')) return forbidden(reply)
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const r = await pool.query(`
        SELECT id, source, asset_type, company_name, folio_number_enc, amount_paise::text AS amount_paise,
               claim_url, is_claimed, created_at
          FROM unclaimed_assets_found
         WHERE user_id = $1
         ORDER BY created_at DESC, id
      `, [p.data.id])
      return successResponse({
        rows: r.rows.map((x: any) => ({
          id: x.id as string, source: x.source as string, assetType: (x.asset_type ?? null) as string | null,
          companyName: (x.company_name ?? null) as string | null, folioNumberEnc: (x.folio_number_enc ?? null) as string | null,
          amountPaise: (x.amount_paise ?? null) as string | null, claimUrl: (x.claim_url ?? null) as string | null,
          isClaimed: x.is_claimed === true, createdAt: new Date(x.created_at).toISOString(),
        })),
      })
    })

    // Per user with findings: the newest finding time (the daily catch-up's change signal). Keyset by user id.
    scope.get('/unclaimed-assets/activity', async (request, reply) => {
      if (!AGENT_CALLERS.includes(request.serviceCaller?.from ?? '')) return forbidden(reply)
      const q = ActivityQuery.safeParse(request.query)
      if (!q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const r = await pool.query(`
        SELECT user_id, MAX(created_at) AS newest_at
          FROM unclaimed_assets_found
         WHERE ($1::uuid IS NULL OR user_id > $1::uuid)
         GROUP BY user_id
         ORDER BY user_id
         LIMIT $2
      `, [q.data.after ?? null, q.data.limit + 1])
      const rows = r.rows.slice(0, q.data.limit)
      return successResponse({
        users: rows.map((x: any) => ({ userId: x.user_id as string, newestAt: new Date(x.newest_at).toISOString() })),
        next: r.rows.length > q.data.limit ? rows[rows.length - 1].user_id as string : null,
      })
    })
  })
}
