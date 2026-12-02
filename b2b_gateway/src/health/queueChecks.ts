import type { Pool } from 'pg'
import type { CheckStatus, HealthCheck } from './checks.js'

// Backlog checks for the fair Postgres job queue (b2b.job_queue, migration 049): pack jobs
// (assessments, estate reports) and webhook deliveries (kind 'webhook_delivery', migration 051).
// job_queue is a registry table (RLS enabled, not forced), so the owner pool can count across
// organisations; only aggregates are read, never ids or payloads.
//
// Thresholds are the design targets in docs/slo.md: a ready job should start within a minute; five
// minutes of waiting is a warning, thirty is a failure. A job RUNNING past the worker's stale
// timeout (15 minutes) means a worker died with it.

export interface QueueThresholds { warnWaitSeconds: number; failWaitSeconds: number; warnDepth: number; staleRunningSeconds: number }

export const QUEUE_THRESHOLDS: QueueThresholds = { warnWaitSeconds: 300, failWaitSeconds: 1800, warnDepth: 5000, staleRunningSeconds: 900 }

export interface QueueStats { ready: number; oldestWaitSeconds: number; running: number; staleRunning: number; failedLastHour: number }

export async function queueStats(pool: Pool, kinds: string[], staleRunningSeconds = QUEUE_THRESHOLDS.staleRunningSeconds): Promise<QueueStats> {
  const r = await pool.query(`
    SELECT count(*) FILTER (WHERE state = 'queued' AND run_after <= NOW())::int AS ready,
           COALESCE(EXTRACT(EPOCH FROM NOW() - min(run_after) FILTER (WHERE state = 'queued' AND run_after <= NOW())), 0)::int AS oldest_wait,
           count(*) FILTER (WHERE state = 'running')::int AS running,
           count(*) FILTER (WHERE state = 'running' AND started_at < NOW() - make_interval(secs => $2))::int AS stale_running,
           count(*) FILTER (WHERE state = 'failed' AND finished_at > NOW() - interval '1 hour')::int AS failed_last_hour
      FROM b2b.job_queue WHERE kind = ANY($1)`, [kinds, staleRunningSeconds])
  const s = r.rows[0]
  return { ready: s.ready, oldestWaitSeconds: s.oldest_wait, running: s.running, staleRunning: s.stale_running, failedLastHour: s.failed_last_hour }
}

export function judgeQueue(s: QueueStats, t: QueueThresholds = QUEUE_THRESHOLDS): { status: CheckStatus; detail: string } {
  const detail = `${s.ready} ready (oldest waiting ${s.oldestWaitSeconds}s), ${s.running} running, ${s.staleRunning} stale, ${s.failedLastHour} failed in the last hour`
  if (s.oldestWaitSeconds >= t.failWaitSeconds) return { status: 'fail', detail }
  if (s.oldestWaitSeconds >= t.warnWaitSeconds || s.ready >= t.warnDepth || s.staleRunning > 0) return { status: 'warn', detail }
  return { status: 'pass', detail }
}

function queueCheck(name: string, description: string, pool: Pool, kinds: string[]): HealthCheck {
  return {
    name,
    // Not critical: a backlog degrades async results, it does not stop the synchronous API
    critical: false,
    description,
    run: async () => judgeQueue(await queueStats(pool, kinds)),
  }
}

export const jobQueueCheck = (pool: Pool) =>
  queueCheck('job_queue', 'Assessment and estate-report jobs start promptly (no long-waiting or stuck jobs)', pool, ['assessment', 'estate_report'])

export const webhookQueueCheck = (pool: Pool) =>
  queueCheck('webhook_queue', 'Webhook deliveries are sent promptly (queue depth and oldest waiting delivery)', pool, ['webhook_delivery'])
