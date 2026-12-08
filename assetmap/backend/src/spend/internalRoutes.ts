// Spend's internal API, /internal/spend/*: aggregates over spend's own tables for other services.
// Guarded by the service-token hook in platform/internalRoutes.ts. Bodies are never logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { PARTNER_DATA_CALLERS } from '../platform/partnerCallers'
import { classifyTransactions, createClaudeBatchClassifier, PipelineTx } from '../classifier/classificationPipeline'
import { CATEGORY_BY_ID } from '../classifier/categoryConfig'
import { inferMode } from '../classifier/merchantNormaliser'
import { newClaudeUsage } from '../ai/claudeClient'
import { deleteOrgMemory, lookupOrgMemory, recordOrgMemory } from './orgMerchantMemory'

const IdParam = z.object({ id: z.string().uuid() })
export const NET_FLOW_PERIODS = { '6m': '6 months', '12m': '12 months', '24m': '24 months', all: '10 years' } as const
const NetFlowQuery = z.object({ period: z.enum(['6m', '12m', '24m', 'all']) })

/** Batch cap of POST /classify; the gateway's client chunks to this. */
export const CLASSIFY_MAX_ITEMS = 200
const OrgScopeSchema = z.object({ orgId: z.string().uuid(), environment: z.enum(['sandbox', 'production']) }).strict()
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
  /** Consult this organisation's reviewer-taught merchant memory first (never another org's, never promoted) */
  orgScope: OrgScopeSchema.optional(),
}).strict()
const OrgMemoryBody = z.object({
  orgScope: OrgScopeSchema,
  narration: z.string().min(1).max(600),
  type: z.enum(['debit', 'credit']),
  category: z.string().regex(/^[A-Z][A-Z_]{1,39}$/),
  subcategory: z.string().max(100).nullable().optional(),
}).strict()
const OrgMemoryDeleteBody = z.object({ orgId: z.string().uuid(), environment: z.enum(['sandbox', 'production']).optional() }).strict()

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
      // Org memory first (only when the caller names an organisation): those rows are settled and skip the other tiers
      const orgHits = b.data.orgScope
        ? await lookupOrgMemory(pool, b.data.orgScope, b.data.items.map(i => ({ key: i.key, narration: i.narration, type: i.type })))
        : new Map<string, { category: string; subcategory: string; categoryGroup: string; merchant: string }>()
      const rest = txs.filter(t => !orgHits.has(t.key))
      const usage = newClaudeUsage()
      const run = await classifyTransactions(pool, null, rest, {
        ai: b.data.ai ? createClaudeBatchClassifier(usage) : null,
        learn: false,
      })
      const results = b.data.items.map(i => {
        const hit = orgHits.get(i.key)
        if (hit) {
          return {
            key: i.key, category: hit.category, subcategory: hit.subcategory, categoryGroup: hit.categoryGroup,
            confidence: 100, layer: 'rules', classifiedBy: 'rule_engine',
            isRecurring: CATEGORY_BY_ID.get(hit.category)?.isRecurring ?? false, isEmi: hit.category === 'EMI', needsReview: false,
            merchantName: hit.merchant, mode: i.mode ?? inferMode(i.narration),
          }
        }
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

    // A reviewer's reclassification teaches ONE organisation (gateway only). Stored as a keyed hash of the
    // normalised merchant plus the category; never promoted, never read for another org or environment.
    scope.post('/org-merchant-memory', async (request, reply) => {
      if (!PARTNER_DATA_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not write organisation merchant memory'))
      }
      const b = OrgMemoryBody.safeParse(request.body)
      if (!b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const out = await recordOrgMemory(pool, b.data.orgScope, b.data)
      return successResponse(out)
    })

    // Forget everything an organisation taught (organisation deletion, or on request).
    scope.post('/org-merchant-memory/delete', async (request, reply) => {
      if (!PARTNER_DATA_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not delete organisation merchant memory'))
      }
      const b = OrgMemoryDeleteBody.safeParse(request.body)
      if (!b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({ deleted: await deleteOrgMemory(pool, b.data.orgId, b.data.environment) })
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
