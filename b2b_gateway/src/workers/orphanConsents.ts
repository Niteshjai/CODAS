import type pg from 'pg'
import type { ConsumerLog } from './userErasure.js'

// Reconciliation for the erasure consumer: deletes b2b_user_consents rows whose user no longer
// exists. Needed because the gateway may be down or not deployed yet when identity publishes the
// erasure event, and Redis streams are trimmed. Existence comes from identity's internal API
// (never from its table). A failed or malformed answer aborts the sweep without deleting anything.

export interface SweepResult { checked: number; deleted: number }

export async function sweepOrphanConsents(opts: {
  pool: Pick<pg.Pool, 'query'>
  existingUsers: (ids: string[]) => Promise<string[]>
  batch?: number
}): Promise<SweepResult> {
  const batch = Math.min(Math.max(opts.batch ?? 200, 1), 500)
  let after: string | null = null
  let checked = 0
  let deleted = 0
  for (;;) {
    const page: { rows: Array<{ user_id: string }> } = await opts.pool.query(
      'SELECT DISTINCT user_id FROM b2b_user_consents WHERE ($1::uuid IS NULL OR user_id > $1::uuid) ORDER BY user_id LIMIT $2', [after, batch])
    const ids = page.rows.map(r => r.user_id)
    if (!ids.length) break
    checked += ids.length
    const existing = new Set((await opts.existingUsers(ids)).map(s => s.toLowerCase()))
    const gone = ids.filter(id => !existing.has(id.toLowerCase()))
    if (gone.length) {
      const r = await opts.pool.query('DELETE FROM b2b_user_consents WHERE user_id = ANY($1::uuid[])', [gone])
      deleted += r.rowCount ?? 0
    }
    after = ids[ids.length - 1]
    if (ids.length < batch) break
  }
  return { checked, deleted }
}

export function startOrphanConsentSweep(opts: {
  pool: Pick<pg.Pool, 'query'>
  existingUsers: (ids: string[]) => Promise<string[]>
  configured: () => boolean
  intervalMs: number
  log: ConsumerLog
}): { close: () => Promise<void> } {
  let stopped = false
  let running: Promise<void> = Promise.resolve()
  let warned = false
  const tick = async () => {
    if (stopped) return
    if (!opts.configured()) {
      if (!warned) {
        warned = true
        opts.log.warn({}, '[orphan-consents] Backend internal API not configured (INTERNAL_SERVICE_SECRET, BACKEND_INTERNAL_URL or SERVICE_URL_IDENTITY): sweep skipped')
      }
      return
    }
    try {
      const r = await sweepOrphanConsents({ pool: opts.pool, existingUsers: opts.existingUsers })
      if (r.deleted > 0) opts.log.info(`[orphan-consents] Deleted ${r.deleted} consent row(s) of users that no longer exist (checked ${r.checked})`)
    } catch (err) {
      opts.log.warn({ error: (err instanceof Error ? err.message : String(err)).slice(0, 200) }, '[orphan-consents] Sweep failed, will retry next interval')
    }
  }
  running = tick()
  const timer = setInterval(() => { running = running.then(tick) }, opts.intervalMs)
  timer.unref()
  return { close: async () => { stopped = true; clearInterval(timer); await running.catch(() => undefined) } }
}
