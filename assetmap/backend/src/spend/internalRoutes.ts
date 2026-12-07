// Spend's internal API, /internal/spend/*: aggregates over spend's own tables for other services.
// Guarded by the service-token hook in platform/internalRoutes.ts. Bodies are never logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'

const IdParam = z.object({ id: z.string().uuid() })
export const NET_FLOW_PERIODS = { '6m': '6 months', '12m': '12 months', '24m': '24 months', all: '10 years' } as const
const NetFlowQuery = z.object({ period: z.enum(['6m', '12m', '24m', 'all']) })

export interface NetFlowRow { month: string; type: string; units: string }

export async function registerSpendInternalRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'spend', (scope) => {

    // Per calendar month (YYYY-MM) and stored transaction type: the sum of whole rupees
    // (amount_paise / 100 per transaction, as net-worth history has always computed it).
    scope.get('/users/:id/net-flow', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = NetFlowQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const r = await pool.query(`
        SELECT to_char(transaction_date, 'YYYY-MM') AS month, transaction_type AS type,
               SUM(amount_paise / 100)::text AS units
          FROM classified_transactions
         WHERE user_id = $1 AND transaction_date >= NOW() - INTERVAL '${NET_FLOW_PERIODS[q.data.period]}'
         GROUP BY 1, 2
      `, [p.data.id])
      return successResponse({ rows: r.rows as NetFlowRow[] })
    })
  })
}
