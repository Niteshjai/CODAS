// Accounts' internal AA-transaction API for spend's classifier: /internal/accounts/users/:id/aa-transactions
// (keyset-paged, narrations included, never logged) and /aa-accounts/count.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { AA_TX_MAX_LIMIT, countAaAccounts, listClassifiableTransactions } from './aaTransactionsFeed'

const IdParam = z.object({ id: z.string().uuid() })
const TxQuery = z.object({
  since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(AA_TX_MAX_LIMIT).default(500),
  slim: z.enum(['true', 'false']).optional(),
  // comma-separated exact narrations to leave out
  excludeNarrations: z.string().max(2000).optional(),
})
const CountQuery = z.object({ fiType: z.string().regex(/^[A-Z_]{2,30}$/) })

const bad = (reply: any) => reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))

export async function registerAccountsAaTransactionRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'accounts', (scope) => {

    scope.get('/users/:id/aa-transactions', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = TxQuery.safeParse(request.query)
      if (!p.success || !q.success) return bad(reply)
      const page = await listClassifiableTransactions(pool, p.data.id, {
        since: q.data.since, cursor: q.data.cursor, limit: q.data.limit, slim: q.data.slim === 'true',
        excludeNarrations: q.data.excludeNarrations ? q.data.excludeNarrations.split(',') : undefined,
      })
      if (!page) return bad(reply)
      return successResponse(page)
    })

    scope.get('/users/:id/aa-accounts/count', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = CountQuery.safeParse(request.query)
      if (!p.success || !q.success) return bad(reply)
      return successResponse({ count: await countAaAccounts(pool, p.data.id, q.data.fiType) })
    })
  })
}
