// Notification-feed items and the small helpers every feed source shares. The feed itself is
// assembled by accounts (services/notificationCenter.ts); the other services build their own
// feed-ready items next to their data and return them over /internal/<service>/users/:id/feed
// (see platform/feedClient.ts). Kit-level: imports only node built-ins.
import crypto from 'crypto'

export type NotificationKind = 'alert' | 'action' | 'activity'
export type NotificationSeverity = 'critical' | 'warning' | 'info' | 'success'

/** What a source returns before read/dismiss state is applied. */
export interface FeedItem {
  id:          string
  kind:        NotificationKind
  severity:    NotificationSeverity
  title:       string
  body:        string
  createdAt:   Date
  actionLabel?: string | null
  actionUrl?:   string | null
  source:      string
  /** Read flag owned by the source row itself (user_alerts.is_read, spend_insights.is_read). */
  ownRead?:    boolean
  /** Read state to assume when the user has never touched the item. */
  defaultRead?: boolean
  /** A stored alert type this live item replaces (the live item is the up-to-date version). */
  supersedesAlertType?: string
  /** Stored alerts of a "condition" type: only the newest one per type is kept. */
  alertType?:  string
  /** Activity entries with the same key close together collapse into one. */
  collapseKey?: string
  /** Standing condition without a real event time; createdAt is the evaluation time. */
  ongoing?:    boolean
}

/** A FeedItem as it travels between services (JSON: the date is an ISO string). */
export type FeedItemWire = Omit<FeedItem, 'createdAt'> & { createdAt: string }

export const toWire = (items: FeedItem[]): FeedItemWire[] =>
  items.map(i => ({ ...i, createdAt: i.createdAt.toISOString() }))

export const fromWire = (items: FeedItemWire[]): FeedItem[] =>
  items.map(i => ({ ...i, createdAt: new Date(i.createdAt) }))

/** Short, stable fingerprint of a live condition; changes when the condition changes. */
export function fingerprint(parts: Array<string | number | null | undefined>): string {
  return crypto.createHash('sha1').update(parts.map(p => String(p ?? '')).join('|')).digest('hex').slice(0, 12)
}

/** Only in-app paths are ever sent to the client as action targets. */
export function safeInAppPath(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const u = url.trim()
  if (!u.startsWith('/') || u.startsWith('//') || u.includes('\\') || u.length > 200) return null
  if (/[\s<>"']/.test(u) || /^\/[a-z]+:/i.test(u)) return null
  return u
}

export function formatINR(paise: number | string | null | undefined): string {
  const rupees = Math.round(Number(paise ?? 0) / 100)
  return `₹${rupees.toLocaleString('en-IN')}`
}

export function formatDate(d: Date | string): string {
  return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
}

export function listNames(names: string[], max = 2): string {
  const unique = [...new Set(names.filter(Boolean))]
  if (unique.length <= max) return unique.join(' and ')
  return `${unique.slice(0, max).join(', ')} and ${unique.length - max} more`
}

export function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`
}

/** A whole table is absent (feature migration not applied) — the source has nothing to say. */
export function isMissingRelation(err: unknown): boolean {
  return (err as { code?: string })?.code === '42P01' // undefined_table
}

/** A column is absent — schema drift; the source is broken, not empty, so it is reported as degraded. */
export function isMissingColumn(err: unknown): boolean {
  return (err as { code?: string })?.code === '42703' // undefined_column
}
