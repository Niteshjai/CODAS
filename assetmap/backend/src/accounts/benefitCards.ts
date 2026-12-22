// The "You may be missing" suggestions on the Govt. Benefits tab: which ones to show, "Not for me"
// (it stays hidden until the user presses "Show again"), and the counts that tell us whether the
// suggestions help (plan phase 3: "Measure, then widen"). Tables from migration 070.
//
// What is counted, per user, card and event: viewed (the page), shown, opened_link (the official
// site), dismissed, restored. The user's Yes/No answers are never sent here: the page tells them
// their answers stay on the page. No narration, amount, age or land detail is stored either.
import type { Pool, PoolClient } from 'pg'
import { logger } from '../utils/logger'
import { getGovtBenefits, todayInIndia, type GovtBenefits, type GovtBenefitsDeps } from './govtBenefits'

/** One suggestion in one situation. A different situation is a different card, so hiding
 *  "you may qualify for PM-KISAN" doesn't hide a later "your PM-KISAN payments stopped". */
export const BENEFIT_CARDS = ['KISAN_MAY_QUALIFY', 'KISAN_STOPPED', 'APY_CAN_JOIN'] as const
export type BenefitCard = (typeof BENEFIT_CARDS)[number]
export const isBenefitCard = (v: unknown): v is BenefitCard => (BENEFIT_CARDS as readonly unknown[]).includes(v)

/** The page itself, for "how many users looked" */
export const PAGE_CARD = 'PAGE'
export const BENEFIT_EVENTS = ['viewed', 'shown', 'opened_link', 'dismissed', 'restored'] as const
export type BenefitEvent = (typeof BENEFIT_EVENTS)[number]

export interface BenefitsView extends GovtBenefits {
  /** Suggestions to show, in page order */
  suggestions: BenefitCard[]
  /** Suggestions that apply but the user hid with "Not for me" */
  hidden: BenefitCard[]
}

/** The suggestions that apply to this user, before "Not for me". */
export function suggestedCards(b: Pick<GovtBenefits, 'kisan' | 'apy'>): BenefitCard[] {
  const out: BenefitCard[] = []
  if (b.kisan.status === 'MAY_QUALIFY') out.push('KISAN_MAY_QUALIFY')
  if (b.kisan.status === 'STOPPED') out.push('KISAN_STOPPED')
  if (b.apy.status === 'CAN_JOIN') out.push('APY_CAN_JOIN')
  return out
}

type Db = Pool | PoolClient

/** Counts each [card, event] once more for the user: first_at stays, last_at moves, times goes up. */
export async function recordBenefitEvents(db: Db, userId: string, events: ReadonlyArray<readonly [string, BenefitEvent]>): Promise<void> {
  if (!events.length) return
  await db.query(
    `INSERT INTO accounts.benefit_events (user_id, card, event)
     SELECT $1, c, e FROM unnest($2::text[], $3::text[]) AS x(c, e)
     ON CONFLICT (user_id, card, event)
     DO UPDATE SET last_at = NOW(), times = LEAST(accounts.benefit_events.times, 2147483646) + 1`,
    [userId, events.map(e => e[0]), events.map(e => e[1])],
  )
}

/** Measurement must never break the page: a failed count is logged (no user data) and dropped. */
async function recordQuietly(db: Db, userId: string, events: ReadonlyArray<readonly [string, BenefitEvent]>) {
  try {
    await recordBenefitEvents(db, userId, events)
  } catch (err: any) {
    logger.warn('Benefits: could not count a page view', { code: err?.code ?? null })
  }
}

export async function listHiddenCards(db: Db, userId: string): Promise<Set<string>> {
  const r = await db.query('SELECT card FROM accounts.benefit_dismissals WHERE user_id = $1', [userId])
  return new Set(r.rows.map((x: { card: string }) => x.card))
}

/** GET /api/benefits: the checks, minus hidden suggestions; counts the view and each suggestion shown. */
export async function getBenefitsView(
  pool: Pool, userId: string, today = todayInIndia(), deps: GovtBenefitsDeps = {},
): Promise<BenefitsView> {
  const [b, hiddenIds] = await Promise.all([getGovtBenefits(pool, userId, today, deps), listHiddenCards(pool, userId)])
  const applies = suggestedCards(b)
  const suggestions = applies.filter(c => !hiddenIds.has(c))
  const hidden = applies.filter(c => hiddenIds.has(c))
  await recordQuietly(pool, userId, [[PAGE_CARD, 'viewed'], ...suggestions.map(c => [c, 'shown'] as const)])
  return { ...b, suggestions, hidden }
}

async function inTransaction<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** "Not for me". Pressing it again changes nothing and isn't counted twice. */
export async function hideCard(pool: Pool, userId: string, card: BenefitCard): Promise<void> {
  await inTransaction(pool, async c => {
    const r = await c.query(
      'INSERT INTO accounts.benefit_dismissals (user_id, card) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [userId, card],
    )
    if (r.rowCount) await recordBenefitEvents(c, userId, [[card, 'dismissed']])
  })
}

/** "Show again". */
export async function showCard(pool: Pool, userId: string, card: BenefitCard): Promise<void> {
  await inTransaction(pool, async c => {
    const r = await c.query('DELETE FROM accounts.benefit_dismissals WHERE user_id = $1 AND card = $2', [userId, card])
    if (r.rowCount) await recordBenefitEvents(c, userId, [[card, 'restored']])
  })
}

export interface CardReport {
  card: BenefitCard
  /** Users who saw the suggestion */
  shown: number
  /** Users who opened the official site from it */
  openedLink: number
  /** Users who pressed "Not for me" */
  dismissed: number
  /** Users who pressed "Show again" */
  restored: number
  /** Users it is hidden for right now (not limited to the window) */
  hiddenNow: number
}

export interface BenefitsReport {
  /** Start of the window, or null for all time */
  since: string | null
  /** Users who opened the Govt. Benefits tab */
  pageViewers: number
  cards: CardReport[]
}

/** Users per card and event, with their last time in the window. Counts only: no user ids leave. */
export async function benefitsReport(pool: Pool, since: Date | null = null): Promise<BenefitsReport> {
  const [events, hidden] = await Promise.all([
    pool.query(
      `SELECT card, event, COUNT(*)::int AS users
         FROM accounts.benefit_events
        WHERE $1::timestamptz IS NULL OR last_at >= $1
        GROUP BY card, event`,
      [since],
    ),
    pool.query('SELECT card, COUNT(*)::int AS users FROM accounts.benefit_dismissals GROUP BY card'),
  ])
  const users = (card: string, event: BenefitEvent) =>
    events.rows.find((r: any) => r.card === card && r.event === event)?.users ?? 0
  const hiddenNow = (card: string) => hidden.rows.find((r: any) => r.card === card)?.users ?? 0
  return {
    since: since ? since.toISOString() : null,
    pageViewers: users(PAGE_CARD, 'viewed'),
    cards: BENEFIT_CARDS.map(card => ({
      card,
      shown: users(card, 'shown'),
      openedLink: users(card, 'opened_link'),
      dismissed: users(card, 'dismissed'),
      restored: users(card, 'restored'),
      hiddenNow: hiddenNow(card),
    })),
  }
}
