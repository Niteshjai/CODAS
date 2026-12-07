// Legacy's part of the notification feed: /internal/legacy/users/:id/feed?source=will|recovery|nominee_tasks
// returns feed-ready items built from legacy's own tables (wills, recovery notifications, nominee
// update tasks). `nominee_tasks` also lists the canonical asset ids whose nominee update is still
// moving, so accounts can leave those accounts out of its "no nominee" card without reading the
// tasks table. Guarded by the service-token hook in platform/internalRoutes.ts.
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import {
  FeedItem, fingerprint, formatDate, isMissingRelation, listNames, plural, toWire,
} from '../shared/feedItem'

export const LEGACY_FEED_SOURCES = ['will', 'recovery', 'nominee_tasks'] as const

/** nominee_update_tasks still moving: those accounts are being fixed, so the feed doesn't nag about them. */
const TASK_IN_PROGRESS = ['pending', 'auto_submitted', 'session_opened', 'user_completed', 'form_sent']

const IdParam = z.object({ id: z.string().uuid() })
const FeedQuery = z.object({
  source: z.enum(LEGACY_FEED_SOURCES),
  now: z.string().datetime().optional(),
})

export async function willItems(db: Pool, userId: string, now: Date): Promise<FeedItem[]> {
  const r = await db.query(`SELECT status, updated_at FROM wills WHERE user_id = $1 ORDER BY updated_at DESC`, [userId])
  if (r.rows.some(w => w.status === 'completed' || w.status === 'signed')) return []
  const draft = r.rows.find(w => w.status === 'draft')
  if (draft) {
    return [{
      id: 'action:will:draft',
      kind: 'action',
      severity: 'info',
      title: 'Finish your will',
      body: `Your draft was last edited on ${formatDate(draft.updated_at)}. Complete it so your family knows exactly who receives what.`,
      createdAt: new Date(draft.updated_at),
      actionLabel: 'Continue will',
      actionUrl: '/dashboard?tab=will',
      source: 'will',
    }]
  }
  return [{
    id: 'action:will:none',
    kind: 'action',
    severity: 'info',
    title: "You don't have a will yet",
    body: 'Without a will, your assets are divided under succession law, which can take your family longer to claim.',
    createdAt: now,
    ongoing: true,
    actionLabel: 'Start a will',
    actionUrl: '/dashboard?tab=will',
    source: 'will',
  }]
}

export async function recoveryItems(db: Pool, userId: string): Promise<FeedItem[]> {
  // The same update goes out on several channels; show it once
  const r = await db.query(`
    SELECT * FROM (
      SELECT DISTINCT ON (case_id, title) id, case_id, title, body, sent_at
        FROM recovery_notifications
       WHERE user_id = $1 AND sent_at > NOW() - INTERVAL '30 days' AND title IS NOT NULL
       ORDER BY case_id, title, sent_at DESC
    ) x ORDER BY sent_at DESC LIMIT 10
  `, [userId])
  return r.rows.map((row): FeedItem => ({
    id: `recovery:${row.id}`,
    kind: 'alert',
    severity: 'info',
    title: row.title,
    body: row.body ?? '',
    createdAt: new Date(row.sent_at),
    actionLabel: 'View recovery',
    actionUrl: '/unclaimed',
    source: 'recovery',
    defaultRead: false,
  }))
}

export async function nomineeTaskFacts(db: Pool, userId: string): Promise<{ items: FeedItem[]; inProgressAssetIds: string[] }> {
  const ip = await db.query(
    `SELECT DISTINCT canonical_asset_id FROM nominee_update_tasks
      WHERE user_id = $1 AND status = ANY($2) AND canonical_asset_id IS NOT NULL`,
    [userId, TASK_IN_PROGRESS])
  const inProgressAssetIds: string[] = ip.rows.map((x: any) => String(x.canonical_asset_id))

  // Updates that are waiting on the user (an OTP step, a signed form or a branch visit)
  const t = await db.query(`
    SELECT id, institution_name, update_method, status, updated_at
      FROM nominee_update_tasks
     WHERE user_id = $1
       AND ((update_method = 'guided_otp'    AND status IN ('pending','session_opened'))
         OR (update_method = 'form_email'    AND status = 'form_sent')
         OR (update_method = 'manual_branch' AND status = 'pending'))
  `, [userId])
  const items: FeedItem[] = []
  if (t.rows.length > 0) {
    const latest = t.rows.reduce((m: number, x: any) => Math.max(m, new Date(x.updated_at).getTime()), 0)
    items.push({
      id: `action:nominee-input:${fingerprint(t.rows.map((x: any) => `${x.id}:${x.status}`).sort())}`,
      kind: 'action',
      severity: 'info',
      title: `${plural(t.rows.length, 'nominee update')} need${t.rows.length === 1 ? 's' : ''} a step from you`,
      body: `${listNames(t.rows.map((x: any) => x.institution_name))} — complete the OTP, signed form or branch visit to finish.`,
      createdAt: new Date(latest),
      actionLabel: 'Continue',
      actionUrl: '/nominee',
      source: 'nominees',
    })
  }
  return { items, inProgressAssetIds }
}

export async function registerLegacyFeedRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'legacy', (scope) => {
    scope.get('/users/:id/feed', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = FeedQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const now = q.data.now ? new Date(q.data.now) : new Date()
      try {
        if (q.data.source === 'nominee_tasks') {
          const f = await nomineeTaskFacts(pool, p.data.id)
          return successResponse({ items: toWire(f.items), inProgressAssetIds: f.inProgressAssetIds })
        }
        const items = q.data.source === 'will' ? await willItems(pool, p.data.id, now) : await recoveryItems(pool, p.data.id)
        return successResponse({ items: toWire(items) })
      } catch (err) {
        if (isMissingRelation(err)) return successResponse({ items: [], inProgressAssetIds: [] }) // feature migration not applied
        throw err
      }
    })
  })
}
