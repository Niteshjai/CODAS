import cron from 'node-cron'
import { Pool, PoolClient } from 'pg'
import { canAccess } from '../platform/entitlements'
import { logger } from '../utils/logger'
import { cronExclusive } from '../runtime/jobLock'
import { deliverAlert, raiseAlert } from '../platform/accountsAlertsClient'
import {
  AnalysisTx, BudgetBurn, RecurringSeries, budgetBurn, computeMonthTotals, dayDiff, detectRecurring,
  loadAnalysisTxs, loadBudgets,
} from './spendAnalysis'
import { daysInMonth } from './spendError'

// ═══════════════════════════════════════════════════════════════
// Proactive spend alerts, sent by a daily 09:00 IST job:
//  * projected budget overspend ("at this pace you'll exceed…") and budget exceeded
//  * bill reminders for recurring payments due in the next few days
// In-app (user_alerts) always; email / push / SMS only as the user's settings allow.
// Dedupe is a unique key in spend_alert_log, claimed in the same transaction as the alert row,
// so repeated or concurrent job runs can never double-send.
// ═══════════════════════════════════════════════════════════════

export const BILL_WINDOW_DAYS = 3
/** A recurring series is "solid" with at least this many matching payments. */
export const MIN_BILL_OCCURRENCES = 3
/** Repeating payments to people and cash withdrawals aren't bills. */
const NOT_BILL_CATEGORIES = new Set(['TRANSFERS', 'ATM'])

export const SPEND_ALERT_KINDS = {
  budgetProjected: 'budget_projected',
  budgetExceeded: 'budget_exceeded',
  billDue: 'bill_due',
} as const

const ALERT_TYPE: Record<string, string> = {
  budget_projected: 'budget_projected_overspend',
  budget_exceeded: 'budget_exceeded',
  bill_due: 'bill_due_soon',
}

export const SPEND_ANALYSER_URLS = {
  budgets: '/dashboard?tab=analytics&view=budgets',
  subscriptions: '/dashboard?tab=analytics&view=subscriptions',
}

// ─── pure helpers ────────────────────────────────────────────────────────────

/** Calendar date (YYYY-MM-DD) in India, whatever the server's timezone. */
export function istDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

export function rupees(paise: number): string {
  return `₹${Math.round(paise / 100).toLocaleString('en-IN')}`
}

/** '24 Nov' for a YYYY-MM-DD date. */
export function shortDay(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

/** The day of the month the budget runs out if spending continues at the month-to-date daily rate. */
export function projectedExhaustionDate(b: BudgetBurn, month: string): string {
  const perDay = b.daysElapsed > 0 ? b.spentPaise / b.daysElapsed : 0
  const day = perDay > 0 ? Math.ceil(b.budgetPaise / perDay) : b.daysInMonth
  const clamped = Math.min(daysInMonth(month), Math.max(b.daysElapsed + 1, day))
  return `${month}-${String(clamped).padStart(2, '0')}`
}

export interface BudgetCandidate {
  kind: 'budget_projected' | 'budget_exceeded'
  category: string
  label: string
  month: string
  title: string
  body: string
  burn: BudgetBurn
}

/** Which budget alerts are warranted for the current month: exceeded wins over projected. */
export function budgetCandidates(burns: BudgetBurn[], month: string): BudgetCandidate[] {
  const out: BudgetCandidate[] = []
  for (const b of burns) {
    if (b.spentPaise >= b.budgetPaise) {
      out.push({
        kind: 'budget_exceeded', category: b.category, label: b.label, month, burn: b,
        title: `${b.label} budget exceeded`,
        body: `You've spent ${rupees(b.spentPaise)} against your ${rupees(b.budgetPaise)} ${b.label} budget this month.`,
      })
    } else if (b.status === 'at_risk') {
      out.push({
        kind: 'budget_projected', category: b.category, label: b.label, month, burn: b,
        title: `${b.label} budget at risk`,
        body: `At this pace you'll exceed your ${b.label} budget by about ${rupees(b.projectedOverPaise)} around ${shortDay(projectedExhaustionDate(b, month))}.`,
      })
    }
  }
  return out
}

export interface DueBill {
  merchant: string
  category: string
  amountPaise: number
  dueDate: string
  daysAway: number
  series: RecurringSeries
}

/** Recurring payments whose next expected date falls within the next `windowDays` days (today included). */
export function findDueBills(txs: AnalysisTx[], asOf: string, windowDays = BILL_WINDOW_DAYS): DueBill[] {
  const upToToday = txs.filter((t) => t.date <= asOf)
  return detectRecurring(upToToday, asOf)
    .filter((r) => r.active && r.occurrences >= MIN_BILL_OCCURRENCES && !NOT_BILL_CATEGORIES.has(r.category))
    .map((r) => ({ r, away: dayDiff(asOf, r.nextExpectedDate) }))
    .filter(({ away }) => away >= 0 && away <= windowDays)
    .map(({ r, away }): DueBill => ({
      merchant: r.merchant, category: r.category, amountPaise: r.avgAmountPaise,
      dueDate: r.nextExpectedDate, daysAway: away, series: r,
    }))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || b.amountPaise - a.amountPaise)
}

export const billMessage = (b: Pick<DueBill, 'merchant' | 'amountPaise' | 'dueDate'>) =>
  `${b.merchant} ${rupees(b.amountPaise)} is likely due on ${shortDay(b.dueDate)}`

// ─── delivery ────────────────────────────────────────────────────────────────
// Alert rows and out-of-app delivery (email / push / SMS per the user's alert preferences) belong
// to accounts: spend asks for the alert (platform/accountsAlertsClient.ts) and then for delivery.

/** Out-of-app channels. The in-app alert already exists; accounts only adds email / push / SMS when allowed. */
async function deliverExternal(userId: string, alertId: string, topic: 'budget' | 'bill'): Promise<void> {
  try {
    await deliverAlert(userId, alertId, topic, { as: 'spend' })
  } catch (err) { logger.warn('[SpendAlerts] delivery failed', { error: (err as Error).message }) }
}

// ─── atomic claim ────────────────────────────────────────────────────────────

/**
 * Claims (user, kind, subject, period) in the ledger and has accounts write the in-app alert in the
 * same transaction. Returns the alert id, or null when another run already claimed it. Concurrent
 * runs serialise on the unique key: the loser waits for the winner's commit, then conflicts.
 * The alert call carries the ledger key as its dedupe key, so a run that crashed between creating the
 * alert and committing the claim cannot make a second alert (it links the first and sends nothing).
 */
async function claimAndCreate(
  pool: Pool, userId: string, kind: string, subjectKey: string, periodKey: string,
  alert: { severity: 'info' | 'warning'; title: string; body: string; metadata: Record<string, unknown> },
): Promise<string | null> {
  const client: PoolClient = await pool.connect()
  try {
    await client.query('BEGIN')
    const claim = await client.query(
      `INSERT INTO spend_alert_log (user_id, kind, subject_key, period_key) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, kind, subject_key, period_key) DO NOTHING RETURNING id`,
      [userId, kind, subjectKey, periodKey])
    if (!claim.rows.length) { await client.query('ROLLBACK'); return null }
    const { alertId, created } = await raiseAlert(userId, {
      type: ALERT_TYPE[kind], severity: alert.severity, title: alert.title, body: alert.body, metadata: alert.metadata,
      dedupeKey: `${kind}|${subjectKey}|${periodKey}`,
    }, { as: 'spend' })
    await client.query('UPDATE spend_alert_log SET alert_id = $1 WHERE id = $2', [alertId, claim.rows[0].id])
    await client.query('COMMIT')
    return created ? alertId : null
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

// ─── the job ─────────────────────────────────────────────────────────────────

export interface SpendAlertRunOptions {
  now?: Date
  /** Restrict to these users (tests, manual runs). */
  userIds?: string[]
}
export interface SpendAlertRunResult {
  usersChecked: number
  usersSkipped: number
  budgetAlerts: number
  billReminders: number
  errors: number
}

export async function processUser(pool: Pool, userId: string, now: Date): Promise<{ budget: number; bills: number }> {
  const today = istDate(now)
  const month = today.slice(0, 7)
  const [txs, budgets] = await Promise.all([loadAnalysisTxs(pool, userId, month), loadBudgets(pool, userId)])
  const visible = txs.filter((t) => t.date <= today)
  let budgetCount = 0
  let billCount = 0

  if (budgets.size) {
    const burns = budgetBurn(budgets, computeMonthTotals(visible, month), month, today)
    for (const c of budgetCandidates(burns, month)) {
      const alertId = await claimAndCreate(pool, userId, c.kind, c.category, month, {
        severity: 'warning', title: c.title, body: c.body,
        metadata: {
          category: c.category, month, spentPaise: c.burn.spentPaise, budgetPaise: c.burn.budgetPaise,
          projectedPaise: c.burn.projectedPaise, actionUrl: SPEND_ANALYSER_URLS.budgets,
        },
      })
      if (!alertId) continue
      budgetCount++
      await deliverExternal(userId, alertId, 'budget')
    }
  }

  for (const bill of findDueBills(visible, today)) {
    const body = `${billMessage(bill)}.`
    const title = `Bill due soon: ${bill.merchant}`
    const alertId = await claimAndCreate(pool, userId, SPEND_ALERT_KINDS.billDue, bill.merchant.toUpperCase(), bill.dueDate, {
      severity: 'info', title, body,
      metadata: { merchant: bill.merchant, amountPaise: bill.amountPaise, dueDate: bill.dueDate, actionUrl: SPEND_ANALYSER_URLS.subscriptions },
    })
    if (!alertId) continue
    billCount++
    await deliverExternal(userId, alertId, 'bill')
  }
  return { budget: budgetCount, bills: billCount }
}

export async function runSpendAlertJob(pool: Pool, opts: SpendAlertRunOptions = {}): Promise<SpendAlertRunResult> {
  const now = opts.now ?? new Date()
  const today = istDate(now)
  const res: SpendAlertRunResult = { usersChecked: 0, usersSkipped: 0, budgetAlerts: 0, billReminders: 0, errors: 0 }

  const users = await pool.query(`
    SELECT user_id FROM category_budgets WHERE is_active = true AND budget_paise > 0
    UNION
    SELECT user_id FROM classified_transactions
     WHERE is_ignored = false AND transaction_type = 'debit' AND transaction_date >= $1::date - 120
  `, [today])
  const only = opts.userIds ? new Set(opts.userIds) : null

  for (const row of users.rows) {
    const userId = row.user_id as string
    if (only && !only.has(userId)) continue
    try {
      if (!(await canAccess(userId, 'spend_analyser', { as: 'spend' })).allowed) { res.usersSkipped++; continue }
      res.usersChecked++
      const r = await processUser(pool, userId, now)
      res.budgetAlerts += r.budget
      res.billReminders += r.bills
    } catch (err) {
      res.errors++
      logger.error('[SpendAlerts] user failed', { userId, error: (err as Error).message })
    }
  }
  return res
}

export function startSpendAlertWorker(pool: Pool) {
  let running = false
  cron.schedule('0 9 * * *', cronExclusive('spend-alerts', async () => {
    if (running) return
    running = true
    try {
      const r = await runSpendAlertJob(pool)
      logger.info('[SpendAlerts] Done', { ...r })
    } catch (err) {
      logger.error('[SpendAlerts] Job failed', { error: (err as Error).message })
    } finally {
      running = false
    }
  }), { timezone: 'Asia/Kolkata' })
  logger.info('[SpendAlerts] Worker registered — runs daily at 9AM IST')
}
