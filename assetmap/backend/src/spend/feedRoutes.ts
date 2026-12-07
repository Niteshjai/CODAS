// Spend's part of the notification feed: /internal/spend/users/:id/feed?source=insights|budgets|bills
// returns feed-ready items built from spend's own tables (budgets, monthly summary, insights) and
// the Spend Analyser's logic, plus the read/dismiss writes for insight rows. accounts assembles
// the feed and keeps the read state (notification_state); it never touches these tables.
// Guarded by the service-token hook in platform/internalRoutes.ts. Bodies are never logged.
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { canAccessOrDegrade } from '../platform/entitlements'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { CATEGORY_BY_ID } from '../classifier/categoryConfig'
import {
  FeedItem, NotificationSeverity, fingerprint, formatINR, isMissingColumn, isMissingRelation, toWire,
} from '../shared/feedItem'
import { budgetBurn, loadAnalysisTxs, MonthTotals } from './spendAnalysis'
import {
  billMessage, findDueBills, istDate, projectedExhaustionDate, rupees as spendRupees, shortDay, SPEND_ANALYSER_URLS,
} from './spendAlerts'

export const SPEND_FEED_SOURCES = ['insights', 'budgets', 'bills'] as const
export type SpendFeedSource = (typeof SPEND_FEED_SOURCES)[number]

const IdParam = z.object({ id: z.string().uuid() })
const InsightParam = z.object({ id: z.string().uuid(), insightId: z.string().uuid() })
const FeedQuery = z.object({
  source: z.enum(SPEND_FEED_SOURCES),
  now: z.string().datetime().optional(),
})
const MarkReadBody = z.object({ ids: z.array(z.string().uuid()).max(200) })

// savings_opportunity is only emitted when a target is missed, so it is never a "success"
const INSIGHT_SEVERITY: Record<string, NotificationSeverity> = {
  overspend: 'warning', income_dip: 'warning', unusual_pattern: 'warning',
  large_expense: 'info', new_subscription: 'info', recurring_detected: 'info', savings_opportunity: 'info',
}

/**
 * The Spend Analyser does not read view/category query params yet, so an insight's specific
 * deep link (e.g. "See transaction") would promise a view the page can't show. Every insight
 * links to the analyser itself until it honours those params.
 */
const SPEND_ANALYSER = { label: 'Open Spend Analyser', url: '/dashboard?tab=analytics' }

export async function insightItems(db: Pool, userId: string): Promise<FeedItem[]> {
  // Read insights stay listed (as read) like stored alerts; dismissed ones never show.
  const query = (dismissFilter: string) => db.query(`
    SELECT id, insight_type, title, body, is_read, created_at
      FROM spend_insights
     WHERE user_id = $1 ${dismissFilter}
       AND month >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '2 months'
     ORDER BY created_at DESC
     LIMIT 10
  `, [userId])
  let r
  try {
    r = await query('AND dismissed_at IS NULL')
  } catch (err) {
    if (!isMissingColumn(err)) throw err
    r = await query('') // 031_spend_ai.sql not applied: no dismissed_at column yet
  }
  return r.rows.map((row): FeedItem => ({
    id: `insight:${row.id}`,
    kind: 'alert',
    severity: INSIGHT_SEVERITY[row.insight_type] ?? 'info',
    title: row.title,
    body: row.body,
    createdAt: new Date(row.created_at),
    actionLabel: SPEND_ANALYSER.label,
    actionUrl: SPEND_ANALYSER.url,
    source: 'insights',
    ownRead: !!row.is_read,
  }))
}

export async function budgetItems(db: Pool, userId: string, now: Date): Promise<FeedItem[]> {
  const r = await db.query(`
    SELECT cb.category, cb.budget_paise, COALESCE(ms.total_paise, 0) AS spent_paise,
           TO_CHAR(DATE_TRUNC('month', CURRENT_DATE), 'YYYY-MM') AS month, ms.updated_at
      FROM category_budgets cb
      LEFT JOIN monthly_spend_summary ms
        ON ms.user_id = cb.user_id AND ms.category = cb.category
       AND ms.month = DATE_TRUNC('month', CURRENT_DATE)::DATE
     WHERE cb.user_id = $1 AND cb.is_active = true AND cb.budget_paise > 0
  `, [userId])
  const items: FeedItem[] = []
  const asOf = istDate(now)
  for (const row of r.rows) {
    const spent = Number(row.spent_paise)
    const budget = Number(row.budget_paise)
    const label = CATEGORY_BY_ID.get(row.category)?.label ?? String(row.category).replace(/_/g, ' ').toLowerCase()
    const month = String(row.month)
    // Band from the raw amounts, so ₹995 of ₹1,000 is never called "over budget"
    const band = spent >= budget ? 100 : spent >= 0.8 * budget ? 80 : 0
    const pct = Math.floor((spent / budget) * 100)
    // Not over yet: is the month-to-date pace going to take it over? (same projection as the Spend Analyser)
    const burn = band === 100 || !asOf.startsWith(month) ? null
      : budgetBurn(new Map([[row.category, budget]]),
          { byCategory: new Map([[row.category, { paise: spent, count: 0 }]]) } as unknown as MonthTotals, month, asOf)[0]
    if (burn?.status === 'at_risk') {
      items.push({
        id: `action:budget:${fingerprint([row.category, month, 'projected'])}`,
        kind: 'action',
        severity: 'warning',
        title: `${label} budget at risk`,
        body: `At this pace you'll exceed your ${label} budget by about ${spendRupees(burn.projectedOverPaise)} around ${shortDay(projectedExhaustionDate(burn, month))}. ${formatINR(spent)} spent of ${formatINR(budget)} so far (${pct}%).`,
        createdAt: row.updated_at ? new Date(row.updated_at) : now,
        actionLabel: 'View budgets',
        actionUrl: SPEND_ANALYSER_URLS.budgets,
        source: 'budgets',
        supersedesAlertType: 'budget_projected_overspend',
      })
      continue
    }
    if (!band) continue
    items.push({
      id: `action:budget:${fingerprint([row.category, month, band])}`,
      kind: 'action',
      severity: band === 100 ? 'warning' : 'info',
      title: band === 100 ? `Over budget on ${label}` : `${label} budget ${pct}% used`,
      body: `${formatINR(row.spent_paise)} spent of your ${formatINR(row.budget_paise)} ${label} budget this month (${pct}%).`,
      createdAt: row.updated_at ? new Date(row.updated_at) : now,
      actionLabel: 'View spending',
      actionUrl: '/dashboard?tab=analytics',
      source: 'budgets',
      ...(band === 100 ? { supersedesAlertType: 'budget_exceeded' } : {}),
    })
  }
  return items
}

export async function billItems(db: Pool, userId: string, now: Date): Promise<FeedItem[]> {
  // Needs the Spend Analyser (that is where the bill is explained), so plan-gated like it.
  // The card only decorates the feed, so when commerce is unreachable it is left out (the
  // gate is not opened: no paid card is shown without a positive answer) instead of failing
  // the whole notification centre.
  if (!(await canAccessOrDegrade(userId, 'spend_analyser', { as: 'spend' }))) return []
  const asOf = istDate(now)
  const txs = await loadAnalysisTxs(db, userId, asOf.slice(0, 7))
  const due = findDueBills(txs, asOf)
  if (!due.length) return []
  const total = due.reduce((sum, b) => sum + b.amountPaise, 0)
  return [{
    id: `action:bills-due:${fingerprint(due.map(b => `${b.merchant.toUpperCase()}@${b.dueDate}`).sort())}`,
    kind: 'action',
    severity: 'info',
    title: due.length === 1 ? 'Bill due soon' : `${due.length} bills due soon`,
    body: due.length === 1
      ? `${billMessage(due[0])}.`
      : `${due.slice(0, 3).map(billMessage).join('; ')}${due.length > 3 ? `; and ${due.length - 3} more` : ''}. About ${spendRupees(total)} in all.`,
    createdAt: new Date(`${asOf}T00:00:00+05:30`),
    actionLabel: 'View bills',
    actionUrl: SPEND_ANALYSER_URLS.subscriptions,
    source: 'bills',
    supersedesAlertType: 'bill_due_soon',
  }]
}

const bad = (reply: any) => reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))

export async function registerSpendFeedRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'spend', (scope) => {

    scope.get('/users/:id/feed', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = FeedQuery.safeParse(request.query)
      if (!p.success || !q.success) return bad(reply)
      const now = q.data.now ? new Date(q.data.now) : new Date()
      try {
        const items = q.data.source === 'insights' ? await insightItems(pool, p.data.id)
          : q.data.source === 'budgets' ? await budgetItems(pool, p.data.id, now)
          : await billItems(pool, p.data.id, now)
        return successResponse({ items: toWire(items) })
      } catch (err) {
        if (isMissingRelation(err)) return successResponse({ items: [] }) // feature migration not applied
        throw err
      }
    })

    // Marks the insight read on its own row. 404 when it is not this user's.
    scope.post('/users/:id/insights/:insightId/read', async (request, reply) => {
      const p = InsightParam.safeParse(request.params)
      if (!p.success) return bad(reply)
      const r = await pool.query(`UPDATE spend_insights SET is_read = true WHERE id = $1 AND user_id = $2 RETURNING id`, [p.data.insightId, p.data.id])
      if (!r.rowCount) return reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'Insight not found'))
      return successResponse({ read: true })
    })

    // Dismisses it on its own row, so the bell and the Spend Analyser share one dismissed state.
    // dismissed=false when the column doesn't exist yet (031 not applied): the caller keeps the state itself.
    scope.post('/users/:id/insights/:insightId/dismiss', async (request, reply) => {
      const p = InsightParam.safeParse(request.params)
      if (!p.success) return bad(reply)
      try {
        await pool.query(
          `UPDATE spend_insights SET dismissed_at = COALESCE(dismissed_at, NOW()) WHERE id = $1 AND user_id = $2`,
          [p.data.insightId, p.data.id])
        return successResponse({ dismissed: true })
      } catch (err) {
        if (isMissingColumn(err)) return successResponse({ dismissed: false })
        throw err
      }
    })

    scope.post('/users/:id/insights/mark-read', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = MarkReadBody.safeParse(request.body)
      if (!p.success || !b.success) return bad(reply)
      if (b.data.ids.length) {
        await pool.query(`UPDATE spend_insights SET is_read = true WHERE user_id = $1 AND id = ANY($2::uuid[])`, [p.data.id, b.data.ids])
      }
      return successResponse({ marked: b.data.ids.length })
    })
  })
}
