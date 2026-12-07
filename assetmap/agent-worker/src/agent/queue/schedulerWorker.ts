import { Worker } from 'bullmq'
import type { Queryable } from '../../db/types'
import { enqueueAgentRun, getAgentQueue } from './agentQueue'
import { CATCH_UP_JOB_NAME, SCHEDULER_QUEUE_NAME, SWEEP_JOB_NAME } from './agentScheduler'
import { getPool, getRedis } from '../../db/connections'
import { config } from '../../config'
import { writeAuditLog } from '../../services/auditLogger'
import { internalGet } from '../../internal/client'

/** A run still `running` after this long belongs to a dead worker. */
const STALE_RUNNING = '2 hours'
/** A `queued` run older than this is checked against its BullMQ job. */
const OLD_QUEUED = '2 hours'
const SWEEP_QUEUED_LIMIT = 500

/**
 * Repair runs that would otherwise block their user (one queued run per user; the
 * catch-up skips users with a run in flight). Runs at startup, hourly, and before
 * each catch-up:
 *  - `running` for over 2h → failed (the worker died mid-run, or BullMQ failed the
 *    stalled job without calling the processor)
 *  - `queued` for over 2h whose job is gone, failed or completed → failed ('Job lost'):
 *    nothing would ever process it. Queued runs whose job is still waiting/delayed
 *    (a long backlog) are left alone.
 */
export async function sweepStaleRuns(db: Queryable = getPool()): Promise<{ running: number; queued: number }> {
  const stale = await db.query<{ id: string; user_id: string }>(`
    UPDATE agent_runs
       SET status = 'failed', completed_at = NOW(), current_step = NULL,
           error_message = 'Run abandoned (worker stopped mid-run)'
     WHERE status = 'running' AND COALESCE(started_at, queued_at) < NOW() - INTERVAL '${STALE_RUNNING}'
     RETURNING id, user_id
  `)
  for (const row of stale.rows) {
    await writeAuditLog(db, {
      userId: row.user_id, action: 'AGENT_RUN_FAILED', entityType: 'agent_runs', entityId: row.id,
      metadata: { reason: 'stale_sweep' },
    })
  }
  if (stale.rowCount) console.warn(`[Scheduler] Marked ${stale.rowCount} abandoned run(s) failed`)

  const queued = await db.query<{ id: string }>(`
    SELECT id FROM agent_runs
     WHERE status = 'queued' AND queued_at < NOW() - INTERVAL '${OLD_QUEUED}'
     ORDER BY queued_at
     LIMIT ${SWEEP_QUEUED_LIMIT}
  `)
  let lost = 0
  const queue = getAgentQueue()
  for (const { id } of queued.rows) {
    try {
      const job   = await queue.getJob(id)
      const state = job ? await job.getState() : 'missing'
      if (state !== 'missing' && state !== 'failed' && state !== 'completed' && state !== 'unknown') continue
      const res = await db.query<{ id: string; user_id: string }>(`
        UPDATE agent_runs
           SET status = 'failed', completed_at = NOW(), current_step = NULL, error_message = 'Job lost'
         WHERE id = $1 AND status = 'queued'
         RETURNING id, user_id
      `, [id])
      lost += res.rowCount ?? 0
      for (const row of res.rows) {
        await writeAuditLog(db, {
          userId: row.user_id, action: 'AGENT_RUN_FAILED', entityType: 'agent_runs', entityId: row.id,
          metadata: { reason: 'job_lost' },
        })
      }
    } catch (err: any) {
      console.error(`[Scheduler] Could not check queued run ${id}: ${err.message}`)
    }
  }
  if (lost) console.warn(`[Scheduler] Marked ${lost} queued run(s) without a live job failed`)
  return { running: stale.rowCount ?? 0, queued: lost }
}

/**
 * Users the daily catch-up should refresh: they have source data the agent reads
 * (AA snapshots of an ACTIVE consent, active land records, or unclaimed findings),
 * no run in flight, and either no successful run in the last 7 days or source
 * data newer than their last finished run. Also users whose AA consents are all
 * revoked/expired but who still have active setu_aa assets: their run is a
 * successful empty AA load that deactivates those assets. No PII is selected.
 */
const CATCH_UP_SQL = `
  WITH legacy_unclaimed AS (
    -- (user, newest finding time) pairs fetched from legacy's internal API: $2 user ids, $3 times
    SELECT t.user_id, t.newest_at FROM unnest($2::uuid[], $3::timestamptz[]) AS t(user_id, newest_at)
  ), src AS (
    SELECT u.id AS user_id,
      GREATEST(
        (SELECT MAX(s.fetched_at) FROM asset_snapshots_aa s
           JOIN consents c ON c.id = s.consent_id
          WHERE s.user_id = u.id AND c.status = 'ACTIVE'),
        (SELECT MAX(lr.updated_at) FROM land_records lr
          WHERE lr.user_id = u.id AND lr.is_active IS NOT FALSE),
        (SELECT MAX(f.newest_at) FROM legacy_unclaimed f
          WHERE f.user_id = u.id)
      ) AS newest_source_at,
      (EXISTS (SELECT 1 FROM canonical_assets ca
                WHERE ca.user_id = u.id AND ca.primary_source = 'setu_aa' AND ca.is_active IS NOT FALSE)
       AND NOT EXISTS (SELECT 1 FROM consents c WHERE c.user_id = u.id AND c.status = 'ACTIVE')
      ) AS aa_orphaned
    -- Candidates come from the accounts-owned tables the agent reads, not from the users table
    -- (identity's): a user with none of these has nothing to refresh.
    FROM (
      SELECT user_id AS id FROM asset_snapshots_aa
      UNION SELECT user_id FROM land_records
      UNION SELECT user_id FROM legacy_unclaimed
      UNION SELECT user_id FROM canonical_assets
    ) u
  ), runs AS (
    SELECT r.user_id,
      MAX(r.completed_at) FILTER (WHERE r.status IN ('completed', 'partial'))           AS last_ok_at,
      MAX(r.completed_at) FILTER (WHERE r.status IN ('completed', 'partial', 'failed')) AS last_finished_at,
      BOOL_OR(r.status IN ('queued', 'running'))                                         AS in_flight
    FROM agent_runs r
    GROUP BY r.user_id
  )
  SELECT src.user_id
  FROM src
  LEFT JOIN runs ON runs.user_id = src.user_id
  WHERE (src.newest_source_at IS NOT NULL OR src.aa_orphaned)
    AND COALESCE(runs.in_flight, false) = false
    AND (
      src.aa_orphaned
      OR runs.last_ok_at IS NULL
      OR runs.last_ok_at < NOW() - INTERVAL '7 days'
      OR runs.last_finished_at IS NULL
      OR src.newest_source_at > runs.last_finished_at
    )
  ORDER BY src.newest_source_at DESC NULLS LAST
  LIMIT $1
`

/**
 * Users with unclaimed-asset findings and their newest finding time, from legacy's internal API
 * (keyset-paged). Unreachable or unconfigured: the catch-up carries on without this signal (the
 * backend still enqueues a run whenever it stores findings), and says so.
 */
export async function loadUnclaimedActivity(): Promise<Array<{ userId: string; newestAt: string }>> {
  const out: Array<{ userId: string; newestAt: string }> = []
  try {
    let after: string | undefined
    do {
      const page = await internalGet<{ users: Array<{ userId: string; newestAt: string }>; next: string | null }>(
        'legacy', 'unclaimed-assets/activity', { query: { after, limit: 2000 } })
      out.push(...page.users)
      after = page.next ?? undefined
    } while (after)
  } catch (err: any) {
    console.warn(`[Scheduler] Unclaimed-asset activity unavailable (${err?.message ?? 'error'}); catch-up continues without it`)
    return []
  }
  return out
}

export async function runCatchUp(db: Queryable = getPool()): Promise<{ selected: number; enqueued: number; deduped: number }> {
  // Runs left 'running' by a crashed worker (or 'queued' without a job) would block their users
  await sweepStaleRuns(db)

  const cap = config.catchUpCap()
  const unclaimed = await loadUnclaimedActivity()
  const res = await db.query<{ user_id: string }>(CATCH_UP_SQL, [cap, unclaimed.map(u => u.userId), unclaimed.map(u => u.newestAt)])
  if (res.rows.length >= cap) {
    console.warn(`[Scheduler] Catch-up hit its cap of ${cap} users; the rest are picked up on the next tick`)
  }

  let enqueued = 0
  let deduped  = 0
  for (const { user_id } of res.rows) {
    // One bad user must not stop the rest of the batch
    try {
      const r = await enqueueAgentRun(db, {
        userId:          user_id,
        triggerType:     'cron_scheduled',
        triggerMetadata: { reason: 'catch_up' },
      })
      if (r.deduped) deduped++
      else enqueued++
    } catch (err: any) {
      console.error(`[Scheduler] Failed to enqueue run for user ${user_id}: ${err.message}`)
    }
  }

  console.log(`[Scheduler] Catch-up: ${res.rows.length} user(s) selected, ${enqueued} enqueued, ${deduped} already queued`)
  return { selected: res.rows.length, enqueued, deduped }
}

export function startSchedulerWorker(): Worker {
  const worker = new Worker(
    SCHEDULER_QUEUE_NAME,
    async (job) => {
      if (job.name === CATCH_UP_JOB_NAME) return runCatchUp()
      if (job.name === SWEEP_JOB_NAME)    return sweepStaleRuns()
      // Leftovers from the removed 02:00 / 6-hourly / weekly schedules
      console.warn(`[Scheduler] Ignoring obsolete job ${job.name}`)
    },
    { connection: getRedis() },
  )

  worker.on('failed', (job, err) => {
    console.error(`[Scheduler] Job ${job?.name} failed: ${err.message}`)
  })

  worker.on('error', err => {
    console.error('[Scheduler] Worker error:', err.message)
  })

  return worker
}
