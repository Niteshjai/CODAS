import { Queue } from 'bullmq'
import { pool } from '../db/connection'
import { getRedisConnection } from '../workers/redisConnection'
import { onShutdown } from '../utils/lifecycle'
import { logger } from '../utils/logger'

// ═══════════════════════════════════════════════════════════════
// Asset-orchestration agent: backend producer + read model
//
// The agent (assetmap/agent-worker) runs as its own process and consumes the BullMQ queue
// 'asset-orchestration'. The backend only enqueues runs and reads their results. Handoff contract:
//   * one agent_runs row per run; jobId = runId = agent_runs.id; job name 'run'
//   * job data is { runId, userId, triggerType } ONLY — no PII in Redis
//   * at most ONE queued run per user (unique partial index, migration 034): a burst of triggers
//     collapses into the queued run, which reads the latest stored data when it starts
// The queue is created lazily and independently of RUN_BACKGROUND_JOBS: an API-only instance
// must still be able to hand work to the agent.
// ═══════════════════════════════════════════════════════════════

export const AGENT_QUEUE_NAME = 'asset-orchestration'
export const AGENT_JOB_NAME = 'run'

export type AgentTriggerType = 'consent_granted' | 'data_updated' | 'user_refresh' | 'cron_scheduled' | 'manual_admin'

export interface AgentJobData {
  runId: string
  userId: string
  triggerType: AgentTriggerType
}

export interface EnqueueResult {
  runId: string
  deduped: boolean
}

export const AGENT_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 5000 },
  removeOnComplete: true,
  removeOnFail: { age: 7 * 24 * 3600 },
}

// How long a request path waits for Redis before giving up on the hand-off
const ADD_TIMEOUT_MS = 5000

/** The part of a BullMQ Job the producer inspects. */
export interface AgentJobLike {
  getState(): Promise<string>
}

/** The part of a BullMQ Queue the producer uses (tests inject their own). */
export interface AgentQueueLike {
  add(name: string, data: AgentJobData, opts: Record<string, unknown>): Promise<unknown>
  remove?(jobId: string): Promise<unknown>
  getJob?(jobId: string): Promise<AgentJobLike | null | undefined>
}

let queue: Queue | null = null
let injectedQueue: AgentQueueLike | null = null

function getQueue(): AgentQueueLike {
  if (injectedQueue) return injectedQueue
  if (!queue) {
    queue = new Queue(AGENT_QUEUE_NAME, { connection: getRedisConnection(), skipVersionCheck: true } as any)
    // An EventEmitter 'error' with no listener crashes the process (e.g. on a Redis blip)
    queue.on('error', (err) => logger.error('[Agent] Queue error', { error: err.message }))
    const q = queue
    onShutdown('Agent queue', () => q.close())
  }
  return queue as unknown as AgentQueueLike
}

/**
 * Tests only: route enqueues to another queue (or a stub) so test runs never reach the real
 * worker. Pass null to restore the real queue. Returns the previously injected queue.
 */
export function setAgentQueueForTests(q: AgentQueueLike | null): AgentQueueLike | null {
  const previous = injectedQueue
  injectedQueue = q
  return previous
}

/** Rejects after ADD_TIMEOUT_MS so a Redis outage never hangs a request path. */
async function withTimeout<T>(p: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ADD_TIMEOUT_MS)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// BullMQ states in which the job can never run again. 'unknown' = the job vanished between
// getJob and getState, which is handled like a missing job (re-added).
const DEAD_JOB_STATES = new Set(['failed', 'completed'])

/**
 * A run row is 'queued' but a request is about to dedupe into it. Make sure a live BullMQ job
 * backs it, otherwise the user is stuck: every trigger dedupes into the dead row, /status reports
 * inFlight forever and the agent's catch-up skips the user as in flight.
 *   - job missing (backend killed between INSERT and add, Redis data loss, removed): re-add it
 *     with jobId = runId. BullMQ ignores an add for a jobId that already exists, so a concurrent
 *     producer that is still between its INSERT and add is unaffected.
 *   - job 'failed' or 'completed' while the row is still queued (the worker died before it could
 *     record the outcome): a re-add would be a no-op for that jobId, so the row is marked failed
 *     ('Job lost') and the caller inserts a fresh run.
 * Returns 'alive' when the existing run can be reused, 'dead' when it was closed. Redis errors
 * and timeouts return 'alive' (log and keep the old behaviour): never fail a trigger over this.
 */
async function ensureQueuedRunHasJob(
  q: AgentQueueLike,
  run: { id: string; userId: string; triggerType: AgentTriggerType }
): Promise<'alive' | 'dead'> {
  if (!q.getJob) return 'alive'
  try {
    const job = await withTimeout(Promise.resolve(q.getJob(run.id)), 'Queue getJob')
    const state = job ? await withTimeout(job.getState(), 'Job getState') : 'missing'
    if (state === 'missing' || state === 'unknown') {
      await addWithTimeout(q, { runId: run.id, userId: run.userId, triggerType: run.triggerType })
      logger.warn('[Agent] Re-queued a run that had no job', { runId: run.id, userId: run.userId })
      return 'alive'
    }
    if (DEAD_JOB_STATES.has(state)) {
      await pool.query(
        `UPDATE agent_runs
            SET status = 'failed', error_message = 'Job lost', completed_at = NOW()
          WHERE id = $1 AND status = 'queued'`,
        [run.id]
      )
      logger.warn('[Agent] Closed a queued run whose job had ended', { runId: run.id, userId: run.userId, jobState: state })
      return 'dead'
    }
    return 'alive'
  } catch (err) {
    logger.error('[Agent] Could not check the job of a queued run', { runId: run.id, error: (err as Error).message })
    return 'alive'
  }
}

async function addWithTimeout(q: AgentQueueLike, data: AgentJobData): Promise<void> {
  const add = q.add(AGENT_JOB_NAME, data, { ...AGENT_JOB_OPTIONS, jobId: data.runId })
  try {
    await withTimeout(add, 'Queue add')
  } catch (err) {
    // If the add lands after we gave up, the run is already marked failed: take the job back out
    // so the worker never processes a run the API reported as failed.
    add.then(() => q.remove?.(data.runId)).catch(() => {})
    throw err
  }
}

/**
 * Queue an agent run for a user. Returns the queued run (deduped when one was already waiting),
 * or null when the hand-off failed. Never throws: triggers sit on data paths (AA refresh, land
 * fetch, unclaimed search) that must not fail because the agent is unavailable.
 * `metadata` is stored in agent_runs.trigger_metadata and must not contain PII.
 */
export async function enqueueAgentRun(
  userId: string,
  triggerType: AgentTriggerType,
  metadata: Record<string, unknown> = {}
): Promise<EnqueueResult | null> {
  let runId: string | null = null
  try {
    // A queued run can start (leave 'queued') between our INSERT and SELECT, or be closed as
    // 'Job lost' below: then the next pass inserts a fresh run.
    for (let attempt = 0; attempt < 3 && !runId; attempt++) {
      const inserted = await pool.query(
        `INSERT INTO agent_runs (user_id, trigger_type, trigger_metadata)
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (user_id) WHERE status = 'queued' DO NOTHING
         RETURNING id`,
        [userId, triggerType, JSON.stringify(metadata ?? {})]
      )
      if (inserted.rows[0]) {
        runId = inserted.rows[0].id as string
        break
      }
      const existing = await pool.query(
        `SELECT id, trigger_type FROM agent_runs WHERE user_id = $1 AND status = 'queued' LIMIT 1`,
        [userId]
      )
      const row = existing.rows[0]
      if (row) {
        const existingRun = { id: row.id as string, userId, triggerType: row.trigger_type as AgentTriggerType }
        if ((await ensureQueuedRunHasJob(getQueue(), existingRun)) === 'alive') {
          return { runId: existingRun.id, deduped: true }
        }
      }
    }
    if (!runId) {
      logger.warn('[Agent] Could not create a run', { userId, triggerType })
      return null
    }
  } catch (err) {
    logger.error('[Agent] Run insert failed', { userId, triggerType, error: (err as Error).message })
    return null
  }

  try {
    await addWithTimeout(getQueue(), { runId, userId, triggerType })
    logger.info('[Agent] Run queued', { runId, userId, triggerType })
    return { runId, deduped: false }
  } catch (err) {
    logger.error('[Agent] Enqueue failed', { runId, userId, triggerType, error: (err as Error).message })
    await pool.query(
      `UPDATE agent_runs
          SET status = 'failed', error_message = 'Enqueue failed', completed_at = NOW()
        WHERE id = $1 AND status = 'queued'`,
      [runId]
    ).catch((e) => logger.error('[Agent] Could not mark run failed', { runId, error: (e as Error).message }))
    return null
  }
}

// ─────────────────────────────────────────────
// Read model for /api/agent
// ─────────────────────────────────────────────

export interface AgentRunView {
  id: string
  status: string
  triggerType: string
  currentStep: string | null
  queuedAt: string | null
  startedAt: string | null
  completedAt: string | null
  durationMs: number | null
  recordsCreated: number
  recordsUpdated: number
  recordsDeduplicated: number
  anomaliesDetected: number
  sourcesFetched: string[]
  stepsFailed: string[]
  aiUsed: boolean
}

export interface AgentStatus {
  latestRun: AgentRunView | null
  inFlight: boolean
  canonicalAssetCount: number
  openAnomalies: number
  lastSuccessfulAt: string | null
}

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null)

export async function getAgentStatus(userId: string): Promise<AgentStatus> {
  const [latest, counts] = await Promise.all([
    pool.query(
      `SELECT id, status, trigger_type, current_step, queued_at, started_at, completed_at, duration_ms,
              records_created, records_updated, records_deduplicated, anomalies_detected,
              sources_fetched, steps_failed, ai_calls_made
         FROM agent_runs
        WHERE user_id = $1
        -- A running run wins over a newer queued one (e.g. Rescan pressed mid-run), so its
        -- progress stays visible.
        ORDER BY (status = 'running') DESC, created_at DESC
        LIMIT 1`,
      [userId]
    ),
    pool.query(
      `SELECT
         EXISTS (SELECT 1 FROM agent_runs WHERE user_id = $1 AND status IN ('queued', 'running')) AS in_flight,
         (SELECT COUNT(*) FROM canonical_assets
           WHERE user_id = $1 AND is_active = true AND is_duplicate IS NOT TRUE)::int AS canonical_count,
         (SELECT COUNT(*) FROM asset_anomalies WHERE user_id = $1 AND is_resolved IS NOT TRUE)::int AS open_anomalies,
         (SELECT MAX(completed_at) FROM agent_runs
           WHERE user_id = $1 AND status IN ('completed', 'partial')) AS last_successful_at`,
      [userId]
    ),
  ])

  const r = latest.rows[0]
  const c = counts.rows[0]
  return {
    latestRun: r
      ? {
          id: r.id,
          status: r.status,
          triggerType: r.trigger_type,
          currentStep: r.current_step ?? null,
          queuedAt: iso(r.queued_at),
          startedAt: iso(r.started_at),
          completedAt: iso(r.completed_at),
          durationMs: r.duration_ms ?? null,
          recordsCreated: r.records_created ?? 0,
          recordsUpdated: r.records_updated ?? 0,
          recordsDeduplicated: r.records_deduplicated ?? 0,
          anomaliesDetected: r.anomalies_detected ?? 0,
          sourcesFetched: r.sources_fetched ?? [],
          stepsFailed: r.steps_failed ?? [],
          aiUsed: (r.ai_calls_made ?? 0) > 0,
        }
      : null,
    inFlight: Boolean(c?.in_flight),
    canonicalAssetCount: c?.canonical_count ?? 0,
    openAnomalies: c?.open_anomalies ?? 0,
    lastSuccessfulAt: iso(c?.last_successful_at),
  }
}

export interface AnomalyView {
  id: string
  type: string | null
  severity: string | null
  description: string | null
  aiExplanation: string | null
  institution: string | null
  assetClass: string | null
  firstSeenAt: string | null
  lastSeenAt: string | null
  occurrences: number
}

/** Open anomalies for a user, newest first (max 50). Reads plaintext columns only. */
export async function listOpenAnomalies(userId: string): Promise<AnomalyView[]> {
  const res = await pool.query(
    `SELECT a.id, a.anomaly_type, a.severity, a.description, a.ai_explanation,
            a.created_at, a.last_seen_at, a.occurrences,
            c.institution_name, c.asset_class
       FROM asset_anomalies a
       LEFT JOIN canonical_assets c ON c.id = a.canonical_id AND c.user_id = a.user_id
      WHERE a.user_id = $1 AND a.is_resolved IS NOT TRUE
      ORDER BY a.last_seen_at DESC, a.created_at DESC
      LIMIT 50`,
    [userId]
  )
  return res.rows.map((r) => ({
    id: r.id,
    type: r.anomaly_type ?? null,
    severity: r.severity ?? null,
    description: r.description ?? null,
    aiExplanation: r.ai_explanation ?? null,
    institution: r.institution_name ?? null,
    assetClass: r.asset_class ?? null,
    firstSeenAt: iso(r.created_at),
    lastSeenAt: iso(r.last_seen_at),
    occurrences: r.occurrences ?? 1,
  }))
}

/** Mark an anomaly resolved. Returns false when it doesn't exist or belongs to someone else. */
export async function resolveAnomaly(userId: string, anomalyId: string): Promise<boolean> {
  const res = await pool.query(
    `UPDATE asset_anomalies
        SET is_resolved = true, resolved_at = COALESCE(resolved_at, NOW())
      WHERE id = $1 AND user_id = $2
      RETURNING id`,
    [anomalyId, userId]
  )
  return (res.rowCount ?? 0) > 0
}
