// Typed client for the notification feed's data sources in other services: each of spend, legacy,
// commerce, family and identity exposes feed-ready items (or raw audit facts) over
// /internal/<service>/users/:id/... (their feedRoutes.ts). Kit-level: imports only the service
// client and the shared feed types. Calls are idempotent GETs; the feed treats a failed call as
// "that source is degraded" and still returns the others.
import { serviceClient } from './serviceClient'
import { FeedItem, FeedItemWire, fromWire } from '../shared/feedItem'

export interface FeedCallOptions {
  /** The calling service's name (the token's iss). */
  as: string
  now?: Date
  timeoutMs?: number
}

const userPath = (service: string, id: string, leaf: string) =>
  `/internal/${service}/users/${encodeURIComponent(id)}/${leaf}`

async function feed<T extends { items: FeedItemWire[] }>(
  target: string, userId: string, source: string | undefined, opts: FeedCallOptions,
): Promise<T> {
  return serviceClient.call<T>(target, 'GET', userPath(target, userId, 'feed'), {
    as: opts.as, onBehalfOf: userId, timeoutMs: opts.timeoutMs,
    query: { source, now: opts.now?.toISOString() },
  })
}

export type SpendFeedSource = 'insights' | 'budgets' | 'bills'
export type LegacyFeedSource = 'will' | 'recovery'

export async function getSpendFeed(userId: string, source: SpendFeedSource, opts: FeedCallOptions): Promise<FeedItem[]> {
  return fromWire((await feed<{ items: FeedItemWire[] }>('spend', userId, source, opts)).items)
}

export async function getLegacyFeed(userId: string, source: LegacyFeedSource, opts: FeedCallOptions): Promise<FeedItem[]> {
  return fromWire((await feed<{ items: FeedItemWire[] }>('legacy', userId, source, opts)).items)
}

/** Nominee updates waiting on the user, plus the canonical asset ids whose update is still moving. */
export async function getLegacyNomineeTasks(
  userId: string, opts: FeedCallOptions,
): Promise<{ items: FeedItem[]; inProgressAssetIds: string[] }> {
  const r = await feed<{ items: FeedItemWire[]; inProgressAssetIds: string[] }>('legacy', userId, 'nominee_tasks', opts)
  return { items: fromWire(r.items), inProgressAssetIds: r.inProgressAssetIds }
}

export async function getSupportFeed(userId: string, opts: FeedCallOptions): Promise<FeedItem[]> {
  return fromWire((await feed<{ items: FeedItemWire[] }>('commerce', userId, undefined, opts)).items)
}

export async function getFamilyFeed(userId: string, opts: FeedCallOptions): Promise<FeedItem[]> {
  return fromWire((await feed<{ items: FeedItemWire[] }>('family', userId, undefined, opts)).items)
}

export interface AuditActivityEntry {
  id: string
  action: string
  entityType: string | null
  metadata: Record<string, any> | null
  ip: string | null
  userAgent: string | null
  timestamp: string
}

/** Recent audit-log entries (30 days, newest first, at most 80) minus the excluded actions. */
export async function getAuditActivity(userId: string, exclude: string[], opts: FeedCallOptions): Promise<AuditActivityEntry[]> {
  const r = await serviceClient.call<{ entries: AuditActivityEntry[] }>('identity', 'GET', userPath('identity', userId, 'audit-activity'), {
    as: opts.as, onBehalfOf: userId, timeoutMs: opts.timeoutMs, query: { exclude: exclude.join(',') },
  })
  return r.entries
}

// Read/dismiss writes for spend insights (spend owns the rows; accounts keeps notification_state).

/** Marks one insight read on its own row. False when it is not this user's. */
export async function markInsightRead(userId: string, insightId: string, opts: FeedCallOptions): Promise<boolean> {
  try {
    await serviceClient.call('spend', 'POST', userPath('spend', userId, `insights/${encodeURIComponent(insightId)}/read`), {
      as: opts.as, onBehalfOf: userId, timeoutMs: opts.timeoutMs, idempotent: true,
    })
    return true
  } catch (err) {
    if ((err as { status?: number }).status === 404) return false
    throw err
  }
}

/** Dismisses one insight on its own row; false when spend has no dismissed_at column yet. */
export async function dismissInsight(userId: string, insightId: string, opts: FeedCallOptions): Promise<boolean> {
  const r = await serviceClient.call<{ dismissed: boolean }>('spend', 'POST', userPath('spend', userId, `insights/${encodeURIComponent(insightId)}/dismiss`), {
    as: opts.as, onBehalfOf: userId, timeoutMs: opts.timeoutMs, idempotent: true,
  })
  return r.dismissed
}

export async function markInsightsRead(userId: string, ids: string[], opts: FeedCallOptions): Promise<void> {
  await serviceClient.call('spend', 'POST', userPath('spend', userId, 'insights/mark-read'), {
    body: { ids }, as: opts.as, onBehalfOf: userId, timeoutMs: opts.timeoutMs, idempotent: true,
  })
}
