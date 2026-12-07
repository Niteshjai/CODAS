// Legacy's internal API, /internal/legacy/*: the nominee-update and will facts other services
// show next to their own data. Guarded by the service-token hook in platform/internalRoutes.ts.
// Encrypted columns (account references) are returned as stored; only the accounts service may
// read them. Request bodies are never logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'

const IdParam = z.object({ id: z.string().uuid() })
const InstitutionQuery = z.object({ institutionName: z.string().min(1).max(300) })

/** Task statuses that end a nominee update (it is no longer "in progress"). */
const TERMINAL_STATUSES = ['completed', 'failed', 'skipped', 'verified']

const badRequest = (reply: any) => reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))

export async function registerLegacyInternalRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'legacy', (scope) => {

    // The latest open (non-terminal) update task per asset, for the nominee status list
    scope.get('/users/:id/nominee-tasks/open', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return badRequest(reply)
      const r = await pool.query(`
        SELECT DISTINCT ON (canonical_asset_id) canonical_asset_id, status
          FROM nominee_update_tasks
         WHERE user_id = $1 AND canonical_asset_id IS NOT NULL AND status <> ALL($2)
         ORDER BY canonical_asset_id, created_at DESC
      `, [p.data.id, TERMINAL_STATUSES])
      return successResponse({
        tasks: r.rows.map((t: any) => ({ canonicalAssetId: t.canonical_asset_id as string, status: t.status as string })),
      })
    })

    // The user's latest update tasks at one institution, with the encrypted account reference so
    // accounts can match a task to an account (accounts only)
    scope.get('/users/:id/nominee-tasks/by-institution', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = InstitutionQuery.safeParse(request.query)
      if (!p.success || !q.success) return badRequest(reply)
      if (request.serviceCaller?.from !== 'accounts') {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read nominee tasks'))
      }
      const r = await pool.query(`
        SELECT status, account_ref_enc FROM nominee_update_tasks
         WHERE user_id = $1 AND institution_name = $2 ORDER BY created_at DESC LIMIT 20
      `, [p.data.id, q.data.institutionName])
      return successResponse({
        tasks: r.rows.map((t: any) => ({ status: t.status as string, accountRefEnc: (t.account_ref_enc ?? null) as string | null })),
      })
    })

    // The user's most relevant will status (a completed or signed will wins), for family's estate score
    scope.get('/users/:id/will-status', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return badRequest(reply)
      const r = await pool.query(`
        SELECT status FROM wills
         WHERE user_id = $1
         ORDER BY CASE WHEN status IN ('completed','signed') THEN 0 ELSE 1 END, updated_at DESC NULLS LAST
         LIMIT 1
      `, [p.data.id])
      return successResponse({ status: (r.rows[0]?.status ?? null) as string | null })
    })
  })
}
