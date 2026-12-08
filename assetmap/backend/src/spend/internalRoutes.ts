// Spend's internal API, /internal/spend/*: aggregates over spend's own tables for other services.
// Guarded by the service-token hook in platform/internalRoutes.ts. Bodies are never logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { PARTNER_DATA_CALLERS } from '../platform/partnerCallers'
import { classifyTransactions, createClaudeBatchClassifier, PipelineTx } from '../classifier/classificationPipeline'
import { inferMode } from '../classifier/merchantNormaliser'
import { newClaudeUsage } from '../ai/claudeClient'

const IdParam = z.object({ id: z.string().uuid() })
export const NET_FLOW_PERIODS = { '6m': '6 months', '12m': '12 months', '24m': '24 months', all: '10 years' } as const
const NetFlowQuery = z.object({ period: z.enum(['6m', '12m', '24m', 'all']) })

/** Batch cap of POST /classify; the gateway's client chunks to this. */
export const CLASSIFY_MAX_ITEMS = 200
const ClassifyBody = z.object({
  items: z.array(z.object({
    key: z.string().min(1).max(64),
    narration: z.string().max(600),
    amountPaise: z.number().int().nonnegative().max(1e13),
    type: z.enum(['debit', 'credit']),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    mode: z.string().max(20).nullable().optional(),
  })).min(1).max(CLASSIFY_MAX_ITEMS),
  ai: z.boolean(),
}).strict()

export interface NetFlowRow { month: string; type: string; units: string }

export async function registerSpendInternalRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'spend', (scope) => {

    // Classifies bank-statement rows for the B2B gateway (caller `gateway` only), with no user scope:
    // rules and the global merchant map always, the AI tier (masked, minimum fields) only when `ai` is
    // true. Nothing is persisted or learned (the pipeline gets userId null and learn:false), and narrations
    // are never logged: they arrive over the signed internal call and leave in the answer's merchantName.
    scope.post('/classify', async (request, reply) => {
      if (!PARTNER_DATA_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not classify partner statements'))
      }
      const b = ClassifyBody.safeParse(request.body)
      if (!b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const keys = new Set(b.data.items.map(i => i.key))
      if (keys.size !== b.data.items.length) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Duplicate keys'))
      const txs: PipelineTx[] = b.data.items.map(i => ({
        key: i.key, narration: i.narration, amountPaise: i.amountPaise, type: i.type,
        date: new Date(`${i.date}T00:00:00Z`), mode: i.mode ?? null,
      }))
      const usage = newClaudeUsage()
      const run = await classifyTransactions(pool, null, txs, {
        ai: b.data.ai ? createClaudeBatchClassifier(usage) : null,
        learn: false,
      })
      const results = b.data.items.map(i => {
        const r = run.results.get(i.key)!
        return {
          key: i.key, category: r.category, subcategory: r.subcategory, categoryGroup: r.categoryGroup,
          confidence: r.confidence,
          layer: r.layer === 'user_memory' ? 'rules' : r.layer,
          classifiedBy: r.classifiedBy === 'claude_ai' ? 'claude_ai' : 'rule_engine',
          isRecurring: r.isRecurring, isEmi: r.isEmi, needsReview: r.needsReview,
          merchantName: r.merchantName, mode: i.mode ?? inferMode(i.narration),
        }
      })
      return successResponse({
        results,
        aiStatus: run.aiStatus,
        aiUsage: usage.calls > 0 && usage.model
          ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, model: usage.model, calls: usage.calls }
          : null,
      })
    })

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
